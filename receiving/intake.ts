import {
  DepotError,
  MAX_DEPOT_BYTES,
  MAX_RECEIPTS,
  MAX_UPLOAD_BYTES,
  ReceiptDepot,
  receiptId,
  type StoredReceipt,
} from '../depot/receipts.js';
import {
  Lots,
  type Evidence,
  type IntakeDecision,
  type LotFacts,
  type LotStatus,
  type LotView,
  type SlotView,
} from '../grading/lots.js';
import {
  assessWave,
  describeCandidates,
  type CandidateState,
  type RetestAssessment,
  type WaveAssessment,
} from '../grading/supplement.js';
import {
  candidateKey,
  entryId,
  MAX_RETEST_BYTES,
  readResolve,
  readRetestWave,
  RetestError,
  sampleRecord,
  sameSlot,
  type CandidateSlot,
  type RetestJournalEntry,
  type RetestRecord,
  type RetestResolution,
} from '../grading/retests.js';
import { TapeDecoder, type FrameOutcome, type Span } from '../wire/framing.js';
import { assertIdentity, isDigest, lotKey, type LotIdentity, type Version } from '../wire/record.js';
import { buildExport, type VerifiedExport } from './outbound.js';
import { RetestStore } from './retest-store.js';

export const MAX_OUTCOMES = 4096;
export const MAX_EVIDENCE_SPAN = 4096;
const PARSE_CHUNK = 8192;

export class IntakeError extends Error {
  constructor(readonly code: string, readonly status: number, readonly details?: unknown) {
    super(code);
  }
}

export type FrameReceipt = Span & (
  | { status: 'invalid'; code: string }
  | { status: IntakeDecision; version: Version; station: string; lot: string; seq: number }
);

export type Receipt = {
  id: string;
  ordinal: number;
  bytes: number;
  counts: Record<FrameReceipt['status'], number>;
  frames: FrameReceipt[];
  lots: string[];
};

export type UploadResult = { receipt: Receipt; replay: boolean };
export type LotPage = { items: LotView[]; next: string | null };

/** valid: 只是有效复测；adopted: 已足以交给一个确定槽位；pending: 仍待核；undetermined: 候选范围无法判定。 */
export type RetestStatus = 'valid' | 'adopted' | 'pending' | 'undetermined';

export type CandidateReport = CandidateSlot & {
  state: CandidateState;
  lotStatus: LotStatus | null;
  needs: string[];
  reason: string | null;
};

export type RetestRecordView = {
  wave: string;
  index: number;
  origin: { receipt: string; start: number; end: number };
  measurement: { massMg: number; sugarMilli: number; color: number };
  candidates: CandidateReport[];
  status: RetestStatus;
  /** 该条复测是否能支撑一个确定槽位的出带。 */
  definite: boolean;
  target: CandidateSlot | null;
  attribution: 'seal' | 'credential' | null;
  /** 目标槽位后来收到原始合规测量，补证不再起决定作用。 */
  superseded: boolean;
  needs: string[];
  reason: string | null;
};

export type WaveView = {
  id: string;
  ordinal: number;
  records: RetestRecordView[];
  counts: Record<RetestStatus, number>;
  lots: string[];
};

export type WaveResult = { wave: WaveView; replay: boolean };
export type WaveListItem = {
  id: string;
  ordinal: number;
  records: number;
  counts: Record<RetestStatus, number>;
};

type Adoption = { target: CandidateSlot; attribution: 'seal' | 'credential' };
type WaveRecordState = { record: RetestRecord; adoption: Adoption | null };
type Wave = { id: string; ordinal: number; records: WaveRecordState[] };

function claimKey(wave: Wave, index: number): string {
  return `${wave.id}:${index}`;
}

function originKey(record: RetestRecord): string {
  return `${record.receipt}:${record.start}:${record.end}`;
}

function decode(tape: Buffer): FrameOutcome[] {
  const scanner = new TapeDecoder();
  const outcomes: FrameOutcome[] = [];
  function add(outcome: FrameOutcome): void {
    if (outcomes.length === MAX_OUTCOMES) {
      throw new IntakeError('frame-budget', 413, { maximum: MAX_OUTCOMES });
    }
    outcomes.push(outcome);
  }
  for (let offset = 0; offset < tape.length; offset += PARSE_CHUNK) {
    for (const frame of scanner.write(tape.subarray(offset, offset + PARSE_CHUNK))) {
      add(frame);
    }
  }
  const final = scanner.finish();
  if (final) {
    add(final);
  }
  return outcomes;
}

function uploadLength(tape: Buffer): void {
  if (tape.length === 0) {
    throw new IntakeError('empty-upload', 400);
  }
  if (tape.length > MAX_UPLOAD_BYTES) {
    throw new IntakeError('byte-budget', 413, { maximum: MAX_UPLOAD_BYTES });
  }
}

function parseJson(body: Buffer): unknown {
  if (body.length === 0 || body.length > MAX_RETEST_BYTES) {
    throw new IntakeError('retest-budget', 413, { maximum: MAX_RETEST_BYTES });
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    throw new IntakeError('invalid-json', 400);
  }
}

export class Intake {
  readonly #lots = new Lots();
  readonly #receipts = new Map<string, Receipt>();
  readonly #waves = new Map<string, Wave>();
  /** 已被采用的复测证据：同一批证据不能第二次交给另一批。 */
  readonly #claims = new Map<string, CandidateSlot>();
  /** 同一段损坏原字节只能支撑一个槽位。 */
  readonly #origins = new Map<string, { wave: string; index: number; target: CandidateSlot }>();
  readonly #retests: RetestStore;
  /** 批次事实或采用结果变化时递增，用来复用上一次的复测判定。 */
  #revision = 0;
  readonly #viewCache = new WeakMap<Wave, { revision: number; view: WaveView }>();
  #ordinal = 0;
  #storedBytes = 0;
  #queue: Promise<unknown> = Promise.resolve();

  private constructor(readonly depot: ReceiptDepot, retests: RetestStore) {
    this.#retests = retests;
  }

  static async open(directory: string): Promise<Intake> {
    const depot = await ReceiptDepot.open(directory);
    const retests = await RetestStore.open(directory);
    const intake = new Intake(depot, retests);
    intake.#replayJournal();
    await intake.#refresh();
    intake.#applyAdoptions();
    // 启动后可能有收件补齐了此前无法判定的复测，结算一次并持久化采用决定。
    await intake.#settleNow();
    return intake;
  }

  #serial<T>(operation: () => Promise<T> | T): Promise<T> {
    const work = this.#queue.then(operation);
    this.#queue = work.catch(() => undefined);
    return work;
  }

  #replayJournal(): void {
    for (const stored of this.#retests.entries) {
      const entry = stored.entry;
      if (entry.kind === 'wave') {
        if (this.#waves.has(stored.id)) {
          throw new DepotError('corrupt-depot', '复测日志含重复波次');
        }
        this.#waves.set(stored.id, {
          id: stored.id,
          ordinal: stored.ordinal,
          records: entry.records.map(record => ({ record, adoption: null })),
        });
        continue;
      }
      const wave = this.#waves.get(entry.wave);
      if (!wave) {
        throw new DepotError('corrupt-depot', '复测决定缺少对应波次');
      }
      if (entry.kind === 'adopt') {
        this.#recordAdoption(wave, entry.record,
          { station: entry.station, lot: entry.lot, seq: entry.seq }, 'seal');
      } else {
        for (const assignment of entry.assignments) {
          this.#recordAdoption(wave, assignment.record,
            { station: assignment.station, lot: assignment.lot, seq: assignment.seq }, 'credential');
        }
      }
    }
  }

  #recordAdoption(wave: Wave, index: number, target: CandidateSlot,
    attribution: 'seal' | 'credential'): void {
    const state = wave.records[index];
    if (!state || !state.record.candidates.some(candidate => sameSlot(candidate, target))) {
      throw new DepotError('corrupt-depot', '复测决定超出候选范围');
    }
    if (state.adoption) {
      if (sameSlot(state.adoption.target, target)) {
        return;
      }
      throw new DepotError('corrupt-depot', '复测记录被重复采用');
    }
    const origin = originKey(state.record);
    const claimedOrigin = this.#origins.get(origin);
    if (claimedOrigin && (claimedOrigin.wave !== wave.id || claimedOrigin.index !== index)) {
      throw new DepotError('corrupt-depot', '同一段损坏原字节被两个槽位采用');
    }
    state.adoption = { target: { ...target }, attribution };
    this.#claims.set(claimKey(wave, index), { ...target });
    this.#origins.set(origin, { wave: wave.id, index, target: { ...target } });
    this.#revision++;
  }

  /** 日志回放完成后，按波次次序把采用证据并入批次。 */
  #applyAdoptions(): void {
    for (const wave of this.#waves.values()) {
      for (const state of wave.records.values()) {
        if (state.adoption) {
          this.#applyAdoption(wave.id, state);
        }
      }
    }
  }

  #adopt(wave: Wave, index: number, target: CandidateSlot,
    attribution: 'seal' | 'credential'): void {
    this.#recordAdoption(wave, index, target, attribution);
    this.#applyAdoption(wave.id, wave.records[index]!);
  }

  #applyAdoption(waveId: string, state: WaveRecordState): void {
    const adoption = state.adoption;
    if (!adoption) {
      return;
    }
    const { target } = adoption;
    // 防御：采用记录必须仍指向该波次自己的候选范围。
    const wave = this.#waves.get(waveId);
    const index = wave?.records.indexOf(state) ?? -1;
    if (!wave || index < 0 || !state.record.candidates.some(candidate => sameSlot(candidate, target))) {
      throw new DepotError('corrupt-depot', '复测采用超出候选范围');
    }
    const claimed = this.#claims.get(claimKey(wave, index));
    if (claimed && !sameSlot(claimed, target)) {
      throw new DepotError('corrupt-depot', '复测记录被重复采用');
    }
    this.#claims.set(claimKey(wave, index), { ...target });
    const evidence: Evidence = {
      receipt: state.record.receipt,
      start: state.record.start,
      end: state.record.end,
      version: 2,
      origin: 'retest',
      retest: waveId,
    };
    this.#lots.add(sampleRecord(target, target.seq, state.record), evidence);
    this.#revision++;
  }

  #facts(candidate: CandidateSlot): LotFacts | undefined {
    return this.#lots.facts(candidate);
  }

  #assess(wave: Wave): WaveAssessment {
    return assessWave(
      wave.records
        .map((state, index) => ({ index, record: state.record, adoption: state.adoption }))
        .filter(peer => peer.adoption === null && !this.#origins.has(originKey(peer.record)))
        .map(({ index, record }) => ({ index, record })),
      candidate => this.#facts(candidate),
    );
  }

  /**
   * 只有当同一轮候选范围经已核验封签只剩一种补齐方式时，
   * 才把这些复测证据交给对应批次。损坏帧的字节从不参与推断。
   */
  async #settleNow(): Promise<void> {
    for (let round = 0; round < 4096; round++) {
      const batch: { wave: Wave; index: number; target: CandidateSlot }[] = [];
      for (const wave of this.#waves.values()) {
        const { adoptions } = this.#assess(wave);
        for (const { index, target } of adoptions) {
          const state = wave.records[index];
          if (!state || state.adoption || this.#claims.has(claimKey(wave, index)) ||
              this.#origins.has(originKey(state.record))) {
            continue;
          }
          batch.push({ wave, index, target });
        }
      }
      if (batch.length === 0) {
        return;
      }
      let applied = 0;
      for (const { wave, index, target } of batch) {
        if (this.#origins.has(originKey(wave.records[index]!.record))) {
          // 同一轮里另一条记录已先用了这段损坏原字节，这里不能重复使用。
          continue;
        }
        await this.#retests.append({
          kind: 'adopt', wave: wave.id, record: index,
          station: target.station, lot: target.lot, seq: target.seq,
        });
        this.#adopt(wave, index, target, 'seal');
        applied++;
      }
      if (applied === 0) {
        return;
      }
    }
    throw new IntakeError('settle-loop', 503);
  }

  async #refresh(): Promise<void> {
    const count = await this.depot.count();
    if (count < this.#ordinal) {
      throw new DepotError('corrupt-depot', '已确认的收件从仓中消失');
    }
    if (count === this.#ordinal) {
      return;
    }
    await this.depot.confirmVisible();
    for (let ordinal = this.#ordinal + 1; ordinal <= count; ordinal++) {
      const stored = await this.depot.read(ordinal);
      if (this.#receipts.has(stored.id) || this.#storedBytes + stored.tape.length > MAX_DEPOT_BYTES) {
        throw new DepotError('corrupt-depot', '收件重复或超出仓容量');
      }
      let outcomes: FrameOutcome[];
      try {
        outcomes = decode(stored.tape);
      } catch (error) {
        if (error instanceof IntakeError) {
          throw new DepotError('corrupt-depot', '仓中收件超出帧数预算');
        }
        throw error;
      }
      this.#apply(stored, outcomes);
    }
  }

  #apply(stored: StoredReceipt, outcomes: FrameOutcome[]): Receipt {
    const counts = { recorded: 0, duplicate: 0, conflict: 0, invalid: 0 };
    const affected = new Set<string>();
    const frames = outcomes.map((frame): FrameReceipt => {
      const { start, end } = frame;
      if (frame.status === 'invalid') {
        counts.invalid++;
        return { status: 'invalid', code: frame.code, start, end };
      }
      const { station, lot, seq } = frame.record;
      const status = this.#lots.add(frame.record, { start, end, receipt: stored.id, version: frame.version });
      affected.add(lotKey(frame.record));
      counts[status]++;
      return { status, start, end, version: frame.version, station, lot, seq };
    });
    const receipt = { id: stored.id, ordinal: stored.ordinal, bytes: stored.tape.length,
      counts, frames, lots: [...affected].sort() };
    this.#receipts.set(receipt.id, receipt);
    this.#storedBytes += receipt.bytes;
    this.#ordinal = receipt.ordinal;
    this.#revision++;
    return receipt;
  }

  #originError(record: RetestRecord, index: number, code: string): never {
    throw new IntakeError(code, 422, {
      record: index, receipt: record.receipt, start: record.start, end: record.end,
    });
  }

  #validateOrigin(record: RetestRecord, index: number): void {
    const receipt = isDigest(record.receipt) ? this.#receipts.get(record.receipt) : undefined;
    if (!receipt || record.end > receipt.bytes) {
      this.#originError(record, index, 'unknown-origin');
      return;
    }
    const frame = receipt.frames.find(item => item.start === record.start && item.end === record.end);
    if (!frame) {
      this.#originError(record, index, 'unknown-origin');
      return;
    }
    if (frame.status !== 'invalid') {
      // 有效帧本身可核验，不能借复测把同一证据再用一次。
      this.#originError(record, index, 'origin-not-damaged');
    }
  }

  async submit(bytes: Buffer): Promise<UploadResult> {
    uploadLength(bytes);
    const tape = Buffer.from(bytes);
    const id = receiptId(tape);
    return this.#serial(async () => {
      await this.#refresh();
      const prior = this.#receipts.get(id);
      if (prior) {
        return { replay: true, receipt: structuredClone(prior) };
      }
      const outcomes = decode(tape);
      for (let attempt = 0; attempt <= MAX_RECEIPTS; attempt++) {
        if (this.#ordinal >= MAX_RECEIPTS || this.#storedBytes + tape.length > MAX_DEPOT_BYTES) {
          throw new IntakeError('depot-capacity', 507);
        }
        const stored = await this.depot.append(this.#ordinal + 1, tape);
        if (stored) {
          const receipt = this.#apply(stored, outcomes);
          await this.#settleNow();
          return { replay: false, receipt: structuredClone(receipt) };
        }
        await this.#refresh();
        const competing = this.#receipts.get(id);
        if (competing) {
          return { replay: true, receipt: structuredClone(competing) };
        }
      }
      throw new IntakeError('depot-busy', 503);
    });
  }

  async submitWave(body: Buffer): Promise<WaveResult> {
    const value = parseJson(body);
    let records: RetestRecord[];
    try {
      records = readRetestWave(value);
    } catch (error) {
      if (error instanceof RetestError) {
        throw new IntakeError(error.code, 400, { field: error.field });
      }
      throw error;
    }
    const entry: RetestJournalEntry = { kind: 'wave', records };
    const digest = entryId(entry);
    return this.#serial(async () => {
      await this.#refresh();
      const existing = this.#retests.find(digest);
      if (existing) {
        // 完全相同的波次重试返回原结果，而不是把它当成二次补缺。
        return { replay: true, wave: this.#waveView(this.#waves.get(existing.id)!) };
      }
      const seen = new Set<string>();
      for (const [index, record] of records.entries()) {
        this.#validateOrigin(record, index);
        const key = originKey(record);
        if (seen.has(key)) {
          this.#originError(record, index, 'duplicate-origin');
        }
        seen.add(key);
        const claimed = this.#origins.get(key);
        if (claimed) {
          // 同一段损坏原字节已经补给过某个槽位，不能再拿来补另一批。
          throw new IntakeError('evidence-used', 409, {
            record: index,
            receipt: record.receipt,
            start: record.start,
            end: record.end,
            target: claimed.target,
          });
        }
      }
      const { stored } = await this.#retests.append(entry);
      const wave: Wave = {
        id: stored.id,
        ordinal: stored.ordinal,
        records: records.map(record => ({ record, adoption: null })),
      };
      this.#waves.set(stored.id, wave);
      await this.#settleNow();
      return { replay: false, wave: this.#waveView(wave) };
    });
  }

  #wave(id: string): Wave {
    const wave = this.#waves.get(id);
    if (!wave) {
      throw new IntakeError('retest-not-found', 404);
    }
    return wave;
  }

  #superseded(state: WaveRecordState): boolean {
    const adoption = state.adoption;
    if (!adoption) {
      return false;
    }
    const slot = this.#lots.slot(adoption.target, adoption.target.seq, 0, 1000);
    return slot?.observations.some(observation =>
      observation.evidence.origin !== 'retest') ?? false;
  }

  #waveView(wave: Wave): WaveView {
    const cached = this.#viewCache.get(wave);
    if (cached && cached.revision === this.#revision) {
      return structuredClone(cached.view);
    }
    const view = this.#buildWaveView(wave);
    this.#viewCache.set(wave, { revision: this.#revision, view: structuredClone(view) });
    return view;
  }

  #buildWaveView(wave: Wave): WaveView {
    const counts: Record<RetestStatus, number> = {
      valid: 0, adopted: 0, pending: 0, undetermined: 0,
    };
    const lots = new Set<string>();
    const { assessments } = this.#assess(wave);
    const records = wave.records.map((state, index): RetestRecordView => {
      const { record, adoption } = state;
      for (const candidate of record.candidates) {
        lots.add(candidateKey(candidate));
      }
      const superseded = this.#superseded(state);
      const usedBy = this.#origins.get(originKey(record));
      const usedElsewhere = usedBy !== undefined &&
        (usedBy.wave !== wave.id || usedBy.index !== index);
      const assessment: RetestAssessment = assessments.get(index) ?? {
        outcome: 'undetermined',
        target: null,
        candidates: [],
        needs: [],
        reason: 'no-candidate',
      };
      const candidates: CandidateReport[] = describeCandidates(
        record, adoption?.target ?? assessment.target, candidate => this.#facts(candidate),
      ).map(candidate => ({
        ...candidate.candidate,
        state: candidate.state,
        lotStatus: this.#lots.review(candidate.candidate)?.view.status ?? null,
        reason: candidate.reason ?? null,
        needs: candidate.needs,
      }));
      let status: RetestStatus;
      let target: CandidateSlot | null;
      let attribution: 'seal' | 'credential' | null;
      let needs: string[];
      let reason: string | null;
      if (adoption) {
        status = 'adopted';
        target = { ...adoption.target };
        attribution = adoption.attribution;
        needs = [];
        reason = null;
      } else if (usedElsewhere) {
        // 同一段损坏原字节已经补给另一个槽位，这条不能再次补缺。
        status = 'valid';
        target = null;
        attribution = null;
        needs = ['an independent measurement for the other slot'];
        reason = 'evidence-used-elsewhere';
      } else if (assessment.outcome === 'pending') {
        // 多个候选仍不能排除：保留待核并说明还缺什么。
        status = 'pending';
        target = null;
        attribution = null;
        needs = assessment.needs;
        reason = assessment.reason;
      } else if (assessment.outcome === 'valid') {
        // 只有一个候选且封签尚不能闭合：测量有效，但还不足以确定槽位。
        status = 'valid';
        target = null;
        attribution = null;
        needs = assessment.needs;
        reason = assessment.reason;
      } else if (assessment.outcome === 'adopt') {
        // 结算尚未落盘成功时保持待核，不提前放行。
        status = 'pending';
        target = null;
        attribution = null;
        needs = [];
        reason = 'awaiting-adoption';
      } else {
        status = 'undetermined';
        target = null;
        attribution = null;
        needs = assessment.needs;
        reason = assessment.reason;
      }
      counts[status]++;
      return {
        wave: wave.id,
        index,
        origin: { receipt: record.receipt, start: record.start, end: record.end },
        measurement: { massMg: record.massMg, sugarMilli: record.sugarMilli, color: record.color },
        candidates,
        status,
        definite: status === 'adopted',
        target,
        attribution,
        superseded,
        needs,
        reason,
      };
    });
    return { id: wave.id, ordinal: wave.ordinal, records, counts, lots: [...lots].sort() };
  }

  async wave(id: string): Promise<WaveView> {
    return this.#withCurrent(() => {
      if (!isDigest(id)) {
        throw new IntakeError('retest-not-found', 404);
      }
      return this.#waveView(this.#wave(id));
    });
  }

  async waves(): Promise<WaveListItem[]> {
    return this.#withCurrent(() => [...this.#waves.values()]
      .sort((a, b) => a.ordinal - b.ordinal)
      .map(wave => {
        const view = this.#waveView(wave);
        return { id: wave.id, ordinal: wave.ordinal, records: view.records.length, counts: view.counts };
      }));
  }

  async resolve(waveId: string, body: Buffer): Promise<WaveView> {
    const value = parseJson(body);
    let assignments: RetestResolution[];
    try {
      assignments = readResolve(value);
    } catch (error) {
      if (error instanceof RetestError) {
        throw new IntakeError(error.code, 400, { field: error.field });
      }
      throw error;
    }
    return this.#withCurrent(async () => {
      if (!isDigest(waveId)) {
        throw new IntakeError('retest-not-found', 404);
      }
      const wave = this.#wave(waveId);
      const requested = new Map<string, string>();
      for (const assignment of assignments) {
        const state = wave.records[assignment.record];
        if (!state) {
          throw new IntakeError('retest-record', 422, { record: assignment.record });
        }
        const target: CandidateSlot = {
          station: assignment.station, lot: assignment.lot, seq: assignment.seq,
        };
        if (!state.record.candidates.some(candidate => sameSlot(candidate, target))) {
          throw new IntakeError('candidate-not-allowed', 422,
            { record: assignment.record, station: target.station, lot: target.lot, seq: target.seq });
        }
        if (state.adoption) {
          if (sameSlot(state.adoption.target, target)) {
            continue;
          }
          throw new IntakeError('already-adopted', 409,
            { record: assignment.record, target: state.adoption.target });
        }
        const facts = this.#facts(target);
        if (!facts || !facts.open) {
          throw new IntakeError('lot-not-found', 404,
            { record: assignment.record, station: target.station, lot: target.lot });
        }
        if (target.seq > facts.open.expected || facts.conflictSlots.includes(target.seq)) {
          throw new IntakeError('slot-not-available', 409,
            { record: assignment.record, station: target.station, lot: target.lot, seq: target.seq });
        }
        if (this.#claims.has(claimKey(wave, assignment.record))) {
          throw new IntakeError('already-adopted', 409, { record: assignment.record });
        }
        const claimedOrigin = this.#origins.get(originKey(state.record));
        if (claimedOrigin && claimedOrigin.wave !== wave.id) {
          throw new IntakeError('evidence-used', 409,
            { record: assignment.record, target: claimedOrigin.target });
        }
        // 一个槽位只能有一份测量。已有任何证据（含别的补证）时不能再把这条放进去。
        const occupied = this.#lots.slot(target, target.seq, 0, 1);
        if (occupied !== undefined) {
          throw new IntakeError('slot-occupied', 409,
            { record: assignment.record, station: target.station, lot: target.lot, seq: target.seq });
        }
        const key = candidateKey(target);
        const prior = requested.get(key);
        if (prior !== undefined) {
          throw new IntakeError('duplicate-assignment', 409, { record: assignment.record, target });
        }
        requested.set(key, `${wave.id}:${assignment.record}`);
      }
      // 归属凭据必须足够具体：它补齐这条复测的槽位，不代替其余缺口。
      const entry: RetestJournalEntry = { kind: 'resolve', wave: wave.id, assignments };
      await this.#retests.append(entry);
      for (const assignment of assignments) {
        if (wave.records[assignment.record]!.adoption) {
          continue;
        }
        this.#adopt(wave, assignment.record, {
          station: assignment.station, lot: assignment.lot, seq: assignment.seq,
        }, 'credential');
      }
      await this.#settleNow();
      return this.#waveView(wave);
    });
  }

  async receiptRetests(id: string): Promise<RetestRecordView[]> {
    return this.#withCurrent(() => {
      const receipt = this.#lookupReceipt(id);
      const report: RetestRecordView[] = [];
      for (const wave of this.#waves.values()) {
        for (const record of this.#waveView(wave).records) {
          if (record.origin.receipt === receipt.id) {
            report.push(record);
          }
        }
      }
      return report;
    });
  }

  async lotRetests(identity: LotIdentity): Promise<RetestRecordView[]> {
    assertIdentity(identity);
    return this.#withCurrent(() => {
      const report: RetestRecordView[] = [];
      for (const wave of this.#waves.values()) {
        for (const record of this.#waveView(wave).records) {
          const involved = record.candidates.some(candidate =>
            candidate.station === identity.station && candidate.lot === identity.lot) ||
            (record.target?.station === identity.station && record.target.lot === identity.lot);
          if (involved) {
            report.push(record);
          }
        }
      }
      return report;
    });
  }

  async #withCurrent<T>(operation: () => Promise<T> | T): Promise<T> {
    return this.#serial(async () => {
      await this.#refresh();
      return operation();
    });
  }

  #lookupReceipt(id: string): Receipt {
    const receipt = isDigest(id) ? this.#receipts.get(id) : undefined;
    if (!receipt) {
      throw new IntakeError('receipt-not-found', 404);
    }
    return receipt;
  }

  async receipt(id: string): Promise<Receipt> {
    return this.#withCurrent(() => structuredClone(this.#lookupReceipt(id)));
  }

  async evidence(id: string, start: number, end: number): Promise<Buffer> {
    return this.#withCurrent(async () => {
      const receipt = this.#lookupReceipt(id);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 ||
          end <= start || end > receipt.bytes || end - start > MAX_EVIDENCE_SPAN) {
        throw new IntakeError('evidence-range', 416, { bytes: receipt.bytes, maximum: MAX_EVIDENCE_SPAN });
      }
      const stored = await this.depot.read(receipt.ordinal);
      if (stored.id !== receipt.id) {
        throw new DepotError('corrupt-depot', '原始收件与已登记摘要不一致');
      }
      // 按起点含、终点不含返回原样字节；不支持负索引。
      return stored.tape.subarray(start, end);
    });
  }

  async lot(identity: LotIdentity): Promise<LotView> {
    assertIdentity(identity);
    return this.#withCurrent(() => {
      const review = this.#lots.review(identity);
      if (!review) {
        throw new IntakeError('lot-not-found', 404);
      }
      return review.view;
    });
  }

  async slot(identity: LotIdentity, seq: number, offset = 0, limit = 20): Promise<SlotView> {
    assertIdentity(identity);
    return this.#withCurrent(() => {
      const slot = this.#lots.slot(identity, seq, offset, limit);
      if (!slot) {
        throw new IntakeError('slot-not-found', 404);
      }
      return slot;
    });
  }

  async list(station: string | undefined, after: string | undefined, limit: number): Promise<LotPage> {
    return this.#withCurrent(() => {
      const keys = this.#lots.keys(station, after, limit + 1);
      const items = keys.slice(0, limit).map(identity => this.#lots.review(identity)!.view);
      const tail = items.at(-1);
      return { items, next: keys.length > limit && tail ? lotKey(tail) : null };
    });
  }

  async outbound(identity: LotIdentity, version: Version): Promise<VerifiedExport> {
    assertIdentity(identity);
    return this.#withCurrent(() => {
      const review = this.#lots.review(identity);
      if (!review) {
        throw new IntakeError('lot-not-found', 404);
      }
      if (!review.verified) {
        throw new IntakeError('lot-not-verified', 409, review.view);
      }
      const result = buildExport(review.verified, version);
      if (!result.ok) {
        throw new IntakeError('precision-loss', 422, { sequences: result.sequences });
      }
      return result.export;
    });
  }
}
