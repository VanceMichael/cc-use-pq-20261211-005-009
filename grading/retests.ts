import { createHash } from 'node:crypto';
import {
  isDigest,
  isIdentifier,
  MAX_COLOR,
  MAX_MASS,
  MAX_SAMPLES,
  MAX_SUGAR,
  type LotIdentity,
  type SampleRecord,
} from '../wire/record.js';

export const MAX_RETEST_RECORDS = 256;
export const MAX_RETEST_CANDIDATES = 16;
export const MAX_RETEST_BYTES = 512 * 1024;
export const MAX_CREDENTIAL_BYTES = 512;

export type CandidateSlot = LotIdentity & { seq: number };

export type RetestRecord = {
  /** 原始损坏收件。 */
  receipt: string;
  /** 损坏帧在原始收件中的起点（含）。 */
  start: number;
  /** 损坏帧在原始收件中的终点（不含）。 */
  end: number;
  massMg: number;
  sugarMilli: number;
  color: number;
  /** 现场核准的候选槽位，保持提交次序。 */
  candidates: CandidateSlot[];
};

export type RetestResolution = {
  record: number;
  station: string;
  lot: string;
  seq: number;
  credential: string;
};

export type RetestDecision =
  | { kind: 'adopt'; wave: string; record: number; station: string; lot: string; seq: number }
  | { kind: 'resolve'; wave: string; assignments: RetestResolution[] };

export type RetestJournalEntry =
  | { kind: 'wave'; records: RetestRecord[] }
  | RetestDecision;

export class RetestError extends Error {
  constructor(readonly code: string, readonly field?: string) {
    super(field === undefined ? code : `${field}:${code}`);
  }
}

type Unknown = Record<string, unknown>;

function object(value: unknown, field: string, fields: readonly string[]): Unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RetestError('object', field);
  }
  const data = value as Unknown;
  const unexpected = Object.keys(data).find(key => !fields.includes(key));
  if (unexpected !== undefined) {
    throw new RetestError('unknown-field', field);
  }
  return data;
}

function integer(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RetestError('integer', field);
  }
  return value;
}

function identifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || !isIdentifier(value)) {
    throw new RetestError('identifier', field);
  }
  return value;
}

function digest(value: unknown, field: string): string {
  if (typeof value !== 'string' || !isDigest(value)) {
    throw new RetestError('digest', field);
  }
  return value;
}

function credential(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 ||
      Buffer.byteLength(value, 'utf8') > MAX_CREDENTIAL_BYTES) {
    throw new RetestError('credential', field);
  }
  return value;
}

function candidate(value: unknown, field: string): CandidateSlot {
  const data = object(value, field, ['station', 'lot', 'seq']);
  return {
    station: identifier(data.station, `${field}.station`),
    lot: identifier(data.lot, `${field}.lot`),
    seq: integer(data.seq, `${field}.seq`, 1, MAX_SAMPLES),
  };
}

function candidateList(value: unknown, field: string): CandidateSlot[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_RETEST_CANDIDATES) {
    throw new RetestError('candidate-count', field);
  }
  const candidates = value.map((entry, index) => candidate(entry, `${field}[${index}]`));
  const seen = new Set<string>();
  for (const entry of candidates) {
    const key = candidateKey(entry);
    if (seen.has(key)) {
      throw new RetestError('duplicate-candidate', field);
    }
    seen.add(key);
  }
  return candidates;
}

function measurement(data: Unknown, field: string): { massMg: number; sugarMilli: number; color: number } {
  return {
    massMg: integer(data.massMg, `${field}.massMg`, 1, MAX_MASS),
    sugarMilli: integer(data.sugarMilli, `${field}.sugarMilli`, 0, MAX_SUGAR),
    color: integer(data.color, `${field}.color`, 0, MAX_COLOR),
  };
}

function record(value: unknown, index: number, defaultReceipt: string | undefined): RetestRecord {
  const field = `records[${index}]`;
  const data = object(value, field, [
    'origin', 'receipt', 'start', 'end',
    'measurement', 'massMg', 'sugarMilli', 'color',
    'candidates', 'candidate',
  ]);
  let receipt = defaultReceipt;
  let start: number | undefined;
  let end: number | undefined;
  if (data.origin !== undefined) {
    const origin = object(data.origin, `${field}.origin`, ['receipt', 'start', 'end']);
    receipt = digest(origin.receipt, `${field}.origin.receipt`);
    start = integer(origin.start, `${field}.origin.start`, 0, Number.MAX_SAFE_INTEGER);
    end = integer(origin.end, `${field}.origin.end`, 0, Number.MAX_SAFE_INTEGER);
  }
  if (data.receipt !== undefined) {
    receipt = digest(data.receipt, `${field}.receipt`);
  }
  if (data.start !== undefined) {
    start = integer(data.start, `${field}.start`, 0, Number.MAX_SAFE_INTEGER);
  }
  if (data.end !== undefined) {
    end = integer(data.end, `${field}.end`, 0, Number.MAX_SAFE_INTEGER);
  }
  if (receipt === undefined || start === undefined || end === undefined || end <= start) {
    throw new RetestError('origin', field);
  }
  let values: { massMg: number; sugarMilli: number; color: number };
  if (data.measurement !== undefined) {
    if (data.massMg !== undefined || data.sugarMilli !== undefined || data.color !== undefined) {
      throw new RetestError('measurement', field);
    }
    values = measurement(object(data.measurement, `${field}.measurement`,
      ['massMg', 'sugarMilli', 'color']), `${field}.measurement`);
  } else {
    values = measurement(data, field);
  }
  if (data.candidates !== undefined && data.candidate !== undefined) {
    throw new RetestError('candidates', field);
  }
  const raw = data.candidates ?? data.candidate;
  if (raw === undefined) {
    throw new RetestError('candidate-count', `${field}.candidates`);
  }
  return {
    receipt,
    start,
    end,
    ...values,
    candidates: candidateList(raw, `${field}.candidates`),
  };
}

/** 把一次复测提交规范化为有序记录。只接受结构化的候选范围，不解析损坏帧。 */
export function readRetestWave(value: unknown): RetestRecord[] {
  if (Array.isArray(value)) {
    if (value.length === 0 || value.length > MAX_RETEST_RECORDS) {
      throw new RetestError('record-count', 'records');
    }
    return value.map((entry, index) => record(entry, index, undefined));
  }
  const data = object(value, 'wave', ['kind', 'records', 'retests', 'receipt']);
  if (data.records !== undefined && data.retests !== undefined) {
    throw new RetestError('records', 'wave');
  }
  const records = data.records ?? data.retests;
  if (!Array.isArray(records) || records.length === 0 || records.length > MAX_RETEST_RECORDS) {
    throw new RetestError('record-count', 'records');
  }
  const receipt = data.receipt === undefined ? undefined : digest(data.receipt, 'wave.receipt');
  return records.map((entry, index) => record(entry, index, receipt));
}

export function readResolve(value: unknown): RetestResolution[] {
  if (Array.isArray(value)) {
    if (value.length === 0 || value.length > MAX_RETEST_RECORDS) {
      throw new RetestError('assignment-count', 'assignments');
    }
    return value.map((entry, index) => resolution(entry, index));
  }
  const data = object(value, 'resolve', ['assignments', 'assignment']);
  const raw = data.assignments ?? data.assignment;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_RETEST_RECORDS) {
    throw new RetestError('assignment-count', 'assignments');
  }
  return raw.map((entry, index) => resolution(entry, index));
}

function resolution(value: unknown, index: number): RetestResolution {
  const field = `assignments[${index}]`;
  const data = object(value, field, ['record', 'station', 'lot', 'seq', 'credential']);
  return {
    record: integer(data.record, `${field}.record`, 0, MAX_RETEST_RECORDS - 1),
    station: identifier(data.station, `${field}.station`),
    lot: identifier(data.lot, `${field}.lot`),
    seq: integer(data.seq, `${field}.seq`, 1, MAX_SAMPLES),
    credential: credential(data.credential, `${field}.credential`),
  };
}

export function readAdopt(value: unknown): Extract<RetestDecision, { kind: 'adopt' }> {
  const data = object(value, 'adopt', ['kind', 'wave', 'record', 'station', 'lot', 'seq']);
  return {
    kind: 'adopt',
    wave: digest(data.wave, 'adopt.wave'),
    record: integer(data.record, 'adopt.record', 0, MAX_RETEST_RECORDS - 1),
    station: identifier(data.station, 'adopt.station'),
    lot: identifier(data.lot, 'adopt.lot'),
    seq: integer(data.seq, 'adopt.seq', 1, MAX_SAMPLES),
  };
}

export function canonicalEntry(entry: RetestJournalEntry): string {
  if (entry.kind === 'wave') {
    return JSON.stringify({
      kind: 'wave',
      records: entry.records.map(item => ({
        receipt: item.receipt,
        start: item.start,
        end: item.end,
        massMg: item.massMg,
        sugarMilli: item.sugarMilli,
        color: item.color,
        candidates: item.candidates.map(slot => ({
          station: slot.station, lot: slot.lot, seq: slot.seq,
        })),
      })),
    });
  }
  if (entry.kind === 'adopt') {
    return JSON.stringify({
      kind: 'adopt',
      wave: entry.wave,
      record: entry.record,
      station: entry.station,
      lot: entry.lot,
      seq: entry.seq,
    });
  }
  return JSON.stringify({
    kind: 'resolve',
    wave: entry.wave,
    assignments: entry.assignments.map(item => ({
      record: item.record,
      station: item.station,
      lot: item.lot,
      seq: item.seq,
      credential: item.credential,
    })),
  });
}

export function entryId(entry: RetestJournalEntry): string {
  return createHash('sha256').update(canonicalEntry(entry), 'utf8').digest('hex');
}

export function parseJournal(bytes: Buffer): RetestJournalEntry {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new RetestError('journal-json');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RetestError('journal-object');
  }
  const data = value as Unknown;
  if (data.kind === 'wave') {
    return { kind: 'wave', records: readRetestWave(data) };
  }
  if (data.kind === 'adopt') {
    return readAdopt(data);
  }
  if (data.kind === 'resolve') {
    const wave = digest(data.wave, 'resolve.wave');
    return { kind: 'resolve', wave, assignments: readResolve(data) };
  }
  throw new RetestError('journal-kind');
}

export function sampleRecord(identity: LotIdentity, seq: number,
  values: { massMg: number; sugarMilli: number; color: number }): SampleRecord {
  return {
    station: identity.station,
    lot: identity.lot,
    kind: 'sample',
    seq,
    massMg: values.massMg,
    sugarMilli: values.sugarMilli,
    color: values.color,
  };
}

export function sameMeasurement(record: { massMg: number; sugarMilli: number; color: number },
  values: { massMg: number; sugarMilli: number; color: number }): boolean {
  return record.massMg === values.massMg && record.sugarMilli === values.sugarMilli &&
    record.color === values.color;
}

export function candidateKey(slot: { station: string; lot: string; seq: number }): string {
  return `${slot.station}/${slot.lot}:${slot.seq}`;
}

export function sameSlot(a: { station: string; lot: string; seq: number },
  b: { station: string; lot: string; seq: number }): boolean {
  return a.station === b.station && a.lot === b.lot && a.seq === b.seq;
}
