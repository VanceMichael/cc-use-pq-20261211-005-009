import type { LotFacts } from './lots.js';
import { missingRanges, sealDigest } from './policy.js';
import {
  candidateKey,
  sameMeasurement,
  type CandidateSlot,
  type RetestRecord,
} from './retests.js';

export type CandidateState = 'match' | 'possible' | 'satisfied' | 'excluded';

export type CandidateOutcome = {
  candidate: CandidateSlot;
  state: CandidateState;
  reason?: string;
  needs: string[];
};

export type RetestAssessment = {
  outcome: 'adopt' | 'pending' | 'valid' | 'undetermined';
  target: CandidateSlot | null;
  candidates: CandidateOutcome[];
  needs: string[];
  reason: string | null;
};

export type FactsLookup = (candidate: CandidateSlot) => LotFacts | undefined;

export type AssessmentPeer = { index: number; record: RetestRecord };

export type WaveAssessment = {
  assessments: Map<number, RetestAssessment>;
  adoptions: { index: number; target: CandidateSlot }[];
};

/** 加固上限：缺槽、同值分组、搜索结点都保持有界，保证收件后一秒内可答复。 */
const MAX_SOLVE_HOLES = 16;
const MAX_GROUP_CANDIDATES = 8;
const MAX_SOLVE_NODES = 2_000;
const MAX_SOLUTIONS = 2;

type BaseCandidate = {
  candidate: CandidateSlot;
  kind: 'hole' | 'satisfied' | 'excluded';
  reason?: string;
  needs: string[];
};

function slotNeeds(sequences: readonly number[]): string[] {
  return missingRanges(sequences).map(range =>
    range.first === range.last ? `slot ${range.first}` : `slots ${range.first}-${range.last}`);
}

function baseCandidate(candidate: CandidateSlot, record: RetestRecord, facts: LotFacts | undefined):
BaseCandidate {
  if (facts === undefined || facts.open === null) {
    return { candidate, kind: 'hole', needs: ['open record'] };
  }
  if (facts.openCount > 1) {
    return { candidate, kind: 'hole', needs: ['a single open record'] };
  }
  if (candidate.seq > facts.open.expected) {
    return { candidate, kind: 'excluded', reason: 'beyond-open', needs: [] };
  }
  if (facts.conflictSlots.includes(candidate.seq)) {
    return { candidate, kind: 'excluded', reason: 'slot-conflict', needs: [] };
  }
  const existing = facts.samples.get(candidate.seq);
  if (existing) {
    return sameMeasurement(existing, record)
      ? { candidate, kind: 'satisfied', needs: [] }
      : { candidate, kind: 'excluded', reason: 'slot-occupied', needs: [] };
  }
  if (!facts.structuralOk) {
    return {
      candidate,
      kind: 'hole',
      needs: ['consistent lot structure', ...slotNeeds(facts.missing.filter(seq => seq !== candidate.seq))],
    };
  }
  const others = facts.missing.filter(seq => seq !== candidate.seq);
  return {
    candidate,
    kind: 'hole',
    needs: [
      ...(facts.seal === null ? ['seal record'] : []),
      ...slotNeeds(others),
    ],
  };
}

function measurementKey(record: { massMg: number; sugarMilli: number; color: number }): string {
  return `${record.massMg}:${record.sugarMilli}:${record.color}`;
}

/**
 * 在某个批次的缺槽上枚举“同值分组 → 槽位”的补齐方式。
 * 复测值相同的记录可以互换，因此只按取值分组搜索，避免组合爆炸。
 */
function solveLot(facts: LotFacts, peers: readonly AssessmentPeer[]): {
  /** 每个分组落到哪一个槽位；null 表示没有或不止一种补齐方式。 */
  target: Map<number, number> | null;
  truncated: boolean;
  alternatives: boolean;
} {
  const open = facts.open;
  const empty = { target: null, truncated: false, alternatives: false };
  if (open === null || !facts.structuralOk || facts.seal === null) {
    return empty;
  }
  const holes = [...facts.missing].sort((a, b) => a - b);
  if (holes.length === 0 || holes.length > MAX_SOLVE_HOLES) {
    return { ...empty, truncated: holes.length > MAX_SOLVE_HOLES };
  }
  // 每个缺槽可用的“值分组”。
  const groups = new Map<string, string[]>();
  const values = new Map<string, { massMg: number; sugarMilli: number; color: number }>();
  for (const seq of holes) {
    const members = new Set<string>();
    for (const peer of peers) {
      if (peer.record.candidates.some(candidate =>
        candidate.station === facts.identity.station && candidate.lot === facts.identity.lot &&
        candidate.seq === seq)) {
        const key = measurementKey(peer.record);
        members.add(key);
        values.set(key, peer.record);
      }
    }
    const list = [...members].sort();
    if (list.length === 0) {
      return { ...empty };
    }
    groups.set(`slot:${seq}`, list);
  }
  const slotOf = (seq: number) => groups.get(`slot:${seq}`) ?? [];
  const byValue = new Map<string, number[]>();
  for (const seq of holes) {
    for (const value of slotOf(seq)) {
      const list = byValue.get(value) ?? [];
      if (!list.includes(seq)) {
        list.push(seq);
      }
      byValue.set(value, list);
    }
  }
  for (const [, list] of byValue) {
    if (list.length > MAX_GROUP_CANDIDATES) {
      return { ...empty, truncated: true };
    }
  }

  const assignment = new Map<number, string>();
  let nodes = 0;
  let truncated = false;
  let solutions = 0;
  let first: Map<number, string> | null = null;

  const verify = (): boolean => {
    const samples = new Map(facts.samples);
    for (const [seq, key] of assignment) {
      const value = values.get(key);
      if (!value) {
        return false;
      }
      samples.set(seq, {
        station: facts.identity.station,
        lot: facts.identity.lot,
        kind: 'sample',
        seq,
        massMg: value.massMg,
        sugarMilli: value.sugarMilli,
        color: value.color,
      });
    }
    const ordered = [];
    for (let seq = 1; seq <= open.expected; seq++) {
      const sample = samples.get(seq);
      if (!sample) {
        return false;
      }
      ordered.push(sample);
    }
    return sealDigest(open, ordered) === facts.seal!.digest;
  };

  const walk = (position: number): void => {
    if (solutions >= MAX_SOLUTIONS || truncated) {
      return;
    }
    if (nodes++ >= MAX_SOLVE_NODES) {
      truncated = true;
      return;
    }
    if (position === holes.length) {
      if (verify()) {
        solutions++;
        if (first === null) {
          first = new Map(assignment);
        }
      }
      return;
    }
    const seq = holes[position]!;
    for (const value of slotOf(seq)) {
      const group = byValue.get(value) ?? [];
      // 同值记录的数量必须覆盖分配到该值的槽位数量。
      const sharing = [...assignment.values()].filter(item => item === value).length;
      if (sharing >= group.length) {
        continue;
      }
      assignment.set(seq, value);
      walk(position + 1);
      assignment.delete(seq);
      if (solutions >= MAX_SOLUTIONS || truncated) {
        return;
      }
    }
  };
  walk(0);
  if (solutions !== 1 || first === null || truncated) {
    return { target: null, truncated, alternatives: solutions > 1 };
  }
  // 把唯一解映射回具体记录：同值记录按出现次序分给同值槽位，
  // 且只从候选范围覆盖该槽位的记录里取。
  const solution: Map<number, string> = first;
  const target = new Map<number, number>();
  const used = new Set<number>();
  for (const seq of holes) {
    const value = solution.get(seq);
    if (value === undefined) {
      return { target: null, truncated: false, alternatives: false };
    }
    const peer = peers.find(item => !used.has(item.index) && measurementKey(item.record) === value &&
      item.record.candidates.some(candidate =>
        candidate.station === facts.identity.station && candidate.lot === facts.identity.lot &&
        candidate.seq === seq));
    if (!peer) {
      return { target: null, truncated: false, alternatives: false };
    }
    used.add(peer.index);
    target.set(peer.index, seq);
  }
  return { target, truncated: false, alternatives: false };
}

function uniqueNeeds(candidates: readonly BaseCandidate[]): string[] {
  const seen = new Set<string>();
  const needs: string[] = [];
  for (const candidate of candidates) {
    for (const need of candidate.needs) {
      if (!seen.has(need)) {
        seen.add(need);
        needs.push(need);
      }
    }
  }
  return needs;
}

/**
 * 只用已验证的封签和同一轮复测工位给出的测量判断归属。
 * 损坏帧的字节从不参与推断。
 */
export function assessWave(peers: readonly AssessmentPeer[], lookup: FactsLookup): WaveAssessment {
  const bases = new Map<number, BaseCandidate[]>();
  const lots = new Map<string, CandidateSlot>();
  const solvable: AssessmentPeer[] = [];
  for (const peer of peers) {
    const list = peer.record.candidates.map(candidate =>
      baseCandidate(candidate, peer.record, lookup(candidate)));
    // 已在原始测量里得到确认的复测不能再次补缺。
    bases.set(peer.index, list);
    if (list.some(entry => entry.kind === 'satisfied')) {
      continue;
    }
    if (list.some(entry => entry.kind === 'hole')) {
      solvable.push(peer);
    }
    for (const entry of list) {
      if (entry.kind === 'hole') {
        lots.set(candidateKey(entry.candidate), entry.candidate);
      }
    }
  }

  const solves = new Map<string, ReturnType<typeof solveLot>>();
  for (const [key, candidate] of lots) {
    const facts = lookup(candidate);
    if (!facts) {
      continue;
    }
    solves.set(key, solveLot(facts, solvable));
  }

  // 一条复测出现在多个“能由封签闭合”的批次解法里时，归属仍然共享。
  const participation = new Map<number, Set<string>>();
  for (const [key, solve] of solves) {
    if (solve.target === null) {
      continue;
    }
    for (const index of solve.target.keys()) {
      let set = participation.get(index);
      if (!set) {
        set = new Set();
        participation.set(index, set);
      }
      set.add(key);
    }
  }

  const uniqueTarget = new Map<number, CandidateSlot>();
  const blocked = new Set<string>();
  for (const [key, solve] of solves) {
    if (solve.target === null) {
      if (solve.truncated || solve.alternatives) {
        blocked.add(key);
      }
      continue;
    }
    for (const [index, seq] of solve.target) {
      const involved = participation.get(index);
      if (involved && involved.size > 1) {
        blocked.add(key);
        break;
      }
      const candidate = lots.get(key)!;
      const target: CandidateSlot = { station: candidate.station, lot: candidate.lot, seq };
      const existing = uniqueTarget.get(index);
      if (existing && (existing.station !== target.station || existing.lot !== target.lot ||
          existing.seq !== target.seq)) {
        blocked.add(key);
        break;
      }
      uniqueTarget.set(index, target);
    }
  }

  const assessments = new Map<number, RetestAssessment>();
  const adoptions: { index: number; target: CandidateSlot }[] = [];
  for (const peer of peers) {
    const list = bases.get(peer.index)!;
    const target = uniqueTarget.get(peer.index);
    const targetKey = target ? candidateKey(target) : null;
    const involvedBlocked = [...(participation.get(peer.index) ?? [])].filter(key => blocked.has(key));
    const candidates: CandidateOutcome[] = list.map(entry => {
      if (entry.kind === 'satisfied') {
        return { candidate: entry.candidate, state: 'satisfied', needs: [] };
      }
      if (entry.kind === 'excluded') {
        return {
          candidate: entry.candidate,
          state: 'excluded',
          ...(entry.reason === undefined ? {} : { reason: entry.reason }),
          needs: [],
        };
      }
      const key = candidateKey(entry.candidate);
      if (targetKey === key && target) {
        return { candidate: entry.candidate, state: 'match', needs: [] };
      }
      const solve = solves.get(key);
      if (solve && solve.target !== null) {
        if (blocked.has(key) || involvedBlocked.length > 0) {
          return {
            candidate: entry.candidate,
            state: 'possible',
            reason: 'evidence-shared',
            needs: ['a distinguishing credential'],
          };
        }
        return {
          candidate: entry.candidate,
          state: 'excluded',
          reason: 'seal-preferred-other-evidence',
          needs: [],
        };
      }
      return { candidate: entry.candidate, state: 'possible', needs: entry.needs };
    });

    const possible = candidates.filter(candidate => candidate.state === 'possible');
    const satisfied = candidates.filter(candidate => candidate.state === 'satisfied');
    if (!target && satisfied.length > 0) {
      assessments.set(peer.index, {
        outcome: 'undetermined', target: null, candidates, needs: [],
        reason: 'already-recorded',
      });
      continue;
    }
    if (target) {
      if (involvedBlocked.length > 0) {
        assessments.set(peer.index, {
          outcome: 'pending', target: null, candidates,
          needs: ['a distinguishing credential'], reason: 'evidence-shared',
        });
        continue;
      }
      adoptions.push({ index: peer.index, target });
      assessments.set(peer.index, {
        outcome: 'adopt', target, candidates, needs: [], reason: null,
      });
      continue;
    }
    const ambiguous = involvedBlocked.length > 0 ||
      candidates.some(candidate => candidate.state === 'possible' && candidate.reason === 'evidence-shared');
    if (possible.length > 1) {
      assessments.set(peer.index, {
        outcome: 'pending', target: null, candidates,
        needs: ambiguous ? ['a distinguishing credential'] : uniqueNeeds(list),
        reason: ambiguous ? 'evidence-shared' : 'multiple-candidates',
      });
      continue;
    }
    if (possible.length === 1) {
      const candidate = possible[0]!;
      const solve = solves.get(candidateKey(candidate.candidate));
      if (solve && (solve.truncated || solve.alternatives)) {
        assessments.set(peer.index, {
          outcome: 'pending', target: null, candidates,
          needs: ['a distinguishing credential'], reason: 'ambiguous-seal',
        });
      } else if (ambiguous) {
        assessments.set(peer.index, {
          outcome: 'pending', target: null, candidates,
          needs: ['a distinguishing credential'], reason: 'evidence-shared',
        });
      } else {
        assessments.set(peer.index, {
          outcome: 'valid', target: null, candidates, needs: uniqueNeeds(list), reason: null,
        });
      }
      continue;
    }
    assessments.set(peer.index, {
      outcome: 'undetermined', target: null, candidates, needs: [],
      reason: satisfied.length > 0 ? 'already-recorded' : 'no-candidate',
    });
  }

  return { assessments, adoptions };
}

/** 供已采用的记录展示候选范围；不参与自动判定。 */
export function describeCandidates(record: RetestRecord, target: CandidateSlot | null,
  lookup: FactsLookup): CandidateOutcome[] {
  return record.candidates.map(candidate => {
    const base = baseCandidate(candidate, record, lookup(candidate));
    if (target && candidateKey(target) === candidateKey(candidate)) {
      return { candidate, state: 'match', needs: [] };
    }
    if (base.kind === 'satisfied') {
      return { candidate, state: 'satisfied', needs: [] };
    }
    if (base.kind === 'excluded') {
      return {
        candidate,
        state: 'excluded',
        ...(base.reason === undefined ? {} : { reason: base.reason }),
        needs: [],
      };
    }
    return { candidate, state: 'possible', needs: base.needs };
  });
}
