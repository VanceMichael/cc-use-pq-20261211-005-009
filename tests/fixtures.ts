import { sealDigest } from '../grading/policy.js';
import { encodeFrame, TapeDecoder, type FrameOutcome } from '../wire/framing.js';
import type { OpenRecord, SampleRecord, SealRecord, TapeRecord, Version } from '../wire/record.js';

export function makeLot(lot = 'CITRUS-06', station = 'LINE-02', precise = false) {
  const open: OpenRecord = { station, lot, kind: 'open', seq: 0, plan: 'fresh', expected: 3 };
  const sample = (seq: number, massMg: number, sugarMilli: number, color: number): SampleRecord => (
    { station, lot, kind: 'sample', seq, massMg, sugarMilli, color }
  );
  const samples = [
    sample(1, precise ? 90_007 : 90_000, 12_000, 3),
    sample(2, 65_000, 10_000, 2),
    sample(3, 44_000, 8_000, 3),
  ] as const;
  const seal: SealRecord = { station, lot, kind: 'seal', seq: 4, count: 3, digest: sealDigest(open, samples) };
  const records = [open, ...samples, seal];
  return { open, samples, seal, records };
}

export function tape(records: readonly TapeRecord[], version: Version = 2): Buffer {
  return Buffer.concat(records.map(record => encodeFrame(record, version)));
}

export function scan(tape: Buffer, chunk = tape.length || 1): FrameOutcome[] {
  const scanner = new TapeDecoder();
  const events = [];
  for (let start = 0; start < tape.length; start += chunk) {
    events.push(...scanner.write(tape.subarray(start, start + chunk)));
  }
  const tail = scanner.finish();
  if (tail) {
    events.push(tail);
  }
  return events;
}

/** 把一条测量的帧体改坏，只留下可定位的原始字节范围。 */
function damage(frame: Buffer): Buffer {
  const damaged = Buffer.from(frame.subarray(0, -1));
  damaged[1] = 9;
  return Buffer.concat([damaged, Buffer.from([0])]);
}

/** 收件时保留一条测量为损坏帧，其余（含开批与封签）正常。 */
export function damagedLot(lot: ReturnType<typeof makeLot>, sampleIndex = 1, version: Version = 2) {
  const frames = lot.records.map(record => encodeFrame(record, version));
  const damaged = damage(frames[sampleIndex + 1]!);
  const tapeBytes = Buffer.concat([
    ...frames.slice(0, sampleIndex + 1), damaged, ...frames.slice(sampleIndex + 2),
  ]);
  return { tapeBytes, damaged };
}

/** 多条测量同时损坏；损坏帧按测量槽位编号索引。 */
export function damagedSamples(lot: ReturnType<typeof makeLot>,
  sampleIndexes: readonly number[], version: Version = 2) {
  const frames = lot.records.map(record => encodeFrame(record, version));
  const damaged = new Map<number, Buffer>();
  const parts: Buffer[] = [];
  for (const [index, frame] of frames.entries()) {
    if (index === 0) {
      parts.push(frame);
      continue;
    }
    const record = lot.records[index]!;
    if (record.kind === 'sample' && sampleIndexes.includes(record.seq)) {
      const broken = damage(frame);
      damaged.set(record.seq, broken);
      parts.push(broken);
    } else {
      parts.push(frame);
    }
  }
  const tapeBytes = Buffer.concat(parts);
  return {
    tapeBytes,
    origin(seq: number) {
      const frame = damaged.get(seq);
      if (!frame) {
        throw new Error(`槽位 ${seq} 没有损坏帧`);
      }
      return locate(tapeBytes, frame);
    },
    damaged,
  };
}

export function locate(tapeBytes: Buffer, target: Buffer): { start: number; end: number } {
  const start = tapeBytes.indexOf(target);
  if (start < 0) {
    throw new Error('损坏帧不在收件中');
  }
  return { start, end: start + target.length };
}
