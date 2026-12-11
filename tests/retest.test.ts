import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Intake, type RetestRecordView, type WaveListItem, type WaveView } from '../receiving/intake.js';
import { createTapeServer } from '../service/http.js';
import { verifyTape } from '../station/verify.js';
import { damagedLot, damagedSamples, locate, makeLot, tape } from './fixtures.js';
import { call, close, listen, upload } from './http-client.js';

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'orchard-retest-'));
  const intake = await Intake.open(dir);
  const server = createTapeServer(intake, error => t.diagnostic(String(error)));
  const port = await listen(server);
  t.after(async () => {
    await close(server);
    await rm(dir, { recursive: true, force: true });
  });
  return { port, intake, dir };
}

function jsonBody(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value), 'utf8');
}

function postJson(port: number, path: string, value: unknown) {
  return call(port, path, {
    method: 'POST',
    chunks: [jsonBody(value)],
    headers: { 'content-type': 'application/json' },
  });
}

/** 两个批次测量相同、封签不同：一段损坏原带可能属于任一站点。 */
function twinLots() {
  const left = makeLot('CITRUS-06', 'LINE-02');
  const right = makeLot('CITRUS-06', 'LINE-03');
  return { left, right };
}

function retestEntry(receipt: string, origin: { start: number; end: number }, sample: {
  massMg: number; sugarMilli: number; color: number;
}, candidates: { station: string; lot: string; seq: number }[]) {
  return {
    origin: { receipt, start: origin.start, end: origin.end },
    measurement: { massMg: sample.massMg, sugarMilli: sample.sugarMilli, color: sample.color },
    candidates,
  };
}

test('同一轮回测由已核验封签唯一定出槽位后交给该批出带，另一批不能再次补缺', async t => {
  const { port } = await setup(t);
  const { left, right } = twinLots();
  const damaged = damagedLot(left, 1);
  const twinDamaged = damagedLot(right, 1);
  const received = await upload(port, Buffer.concat([damaged.tapeBytes, twinDamaged.tapeBytes]));
  assert.equal(received.status, 201);
  const receiptId = received.json<{ receipt: { id: string } }>().receipt.id;
  const origin = locate(damaged.tapeBytes, damaged.damaged);
  const base = '/lots/LINE-02/CITRUS-06';
  const twinBase = '/lots/LINE-03/CITRUS-06';
  assert.equal((await call(port, base)).json<{ status: string }>().status, 'incomplete');
  assert.equal((await call(port, twinBase)).json<{ status: string }>().status, 'incomplete');
  assert.equal((await call(port, `${base}/tape?version=2`)).status, 409);

  // 左批已收到两槽，右批测量相同但它的损坏帧不在本次候选范围内。
  const wave = await postJson(port, '/retests', {
    records: [retestEntry(receiptId, origin, left.samples[1], [
      { station: 'LINE-02', lot: 'CITRUS-06', seq: 2 },
    ])],
  });
  assert.equal(wave.status, 201);
  const view = wave.json<{ wave: WaveView }>().wave;
  assert.equal(view.records[0]?.status, 'adopted');
  assert.equal(view.records[0]?.attribution, 'seal');
  assert.deepEqual(view.records[0]?.target, { station: 'LINE-02', lot: 'CITRUS-06', seq: 2 });

  // 左批仍缺第 1 槽；补上原始测量后按左批自己的封签出带。
  await upload(port, tape([left.samples[0]], 2));
  assert.equal((await call(port, base)).json<{ status: string }>().status, 'verified');
  assert.equal((await call(port, twinBase)).json<{ status: string }>().status, 'incomplete');
  const exported = await call(port, `${base}/tape?version=2`);
  assert.equal(exported.status, 200);
  assert.equal(verifyTape(exported.body).lot.digest, left.seal.digest);

  // 同一段损坏字节不能再交给右批。
  const reuse = await postJson(port, '/retests', {
    records: [retestEntry(receiptId, origin, left.samples[1], [
      { station: 'LINE-03', lot: 'CITRUS-06', seq: 2 },
    ])],
  });
  assert.equal(reuse.status, 409);
  assert.equal(reuse.json<{ error: string }>().error, 'evidence-used');

  const record = (await call(port, `/receipts/${receiptId}/retests`))
    .json<{ items: RetestRecordView[] }>().items[0];
  assert.equal(record?.status, 'adopted');
  assert.deepEqual((await call(port, `${base}/slots/2`)).json<{
    observations: { evidence: { origin?: string } }[];
  }>().observations.map(item => item.evidence.origin), ['retest']);
});

test('两批都可能等这批证据时保留待核，明确凭据可交给其中一批继续办理', async t => {
  const { port } = await setup(t);
  // 两个站点的批次测量相同、封签各自独立；同一段损坏原带可能属于任一站点。
  const left = makeLot('CITRUS-06', 'LINE-02');
  const right = makeLot('CITRUS-06', 'LINE-03');
  const leftDamaged = damagedLot(left, 1);
  const rightDamaged = damagedLot(right, 1);
  const leftReceipt = (await upload(port, leftDamaged.tapeBytes))
    .json<{ receipt: { id: string } }>().receipt.id;
  await upload(port, rightDamaged.tapeBytes);
  const leftBase = '/lots/LINE-02/CITRUS-06';
  const rightBase = '/lots/LINE-03/CITRUS-06';

  const wave = await postJson(port, '/retests', {
    records: [retestEntry(leftReceipt, locate(leftDamaged.tapeBytes, leftDamaged.damaged),
      left.samples[1], [
        { station: 'LINE-02', lot: 'CITRUS-06', seq: 2 },
        { station: 'LINE-03', lot: 'CITRUS-06', seq: 2 },
      ])],
  });
  assert.equal(wave.status, 201);
  const waveId = wave.json<{ wave: WaveView }>().wave.id;
  const pending = wave.json<{ wave: WaveView }>().wave.records[0]!;
  assert.equal(pending.status, 'pending');
  assert.equal(pending.definite, false);
  assert.equal(pending.reason, 'evidence-shared');
  assert.deepEqual(pending.needs, ['a distinguishing credential']);
  assert.equal(pending.attribution, null);
  assert.equal((await call(port, leftBase)).json<{ status: string }>().status, 'incomplete');
  assert.equal((await call(port, rightBase)).json<{ status: string }>().status, 'incomplete');

  const resolved = await postJson(port, `/retests/${waveId}/resolve`, {
    assignments: [{
      record: 0, station: 'LINE-02', lot: 'CITRUS-06', seq: 2,
      credential: 'field-ticket-2026-12-11-07',
    }],
  });
  assert.equal(resolved.status, 200);
  const after = resolved.json<WaveView>();
  assert.equal(after.records[0]?.status, 'adopted');
  assert.equal(after.records[0]?.attribution, 'credential');
  assert.deepEqual(after.records[0]?.target, { station: 'LINE-02', lot: 'CITRUS-06', seq: 2 });
  assert.equal((await call(port, leftBase)).json<{ status: string }>().status, 'verified');
  assert.equal((await call(port, rightBase)).json<{ status: string }>().status, 'incomplete');
  // 同一段证据不能第二次交给另一批。
  const second = await postJson(port, `/retests/${waveId}/resolve`, {
    assignments: [{
      record: 0, station: 'LINE-03', lot: 'CITRUS-06', seq: 2, credential: 'second-ticket',
    }],
  });
  assert.equal(second.status, 409);
  assert.equal(second.json<{ error: string }>().error, 'already-adopted');
  assert.equal((await call(port, rightBase)).json<{ status: string }>().status, 'incomplete');
});

test('同批多个缺槽不能排除时保留待核并说明还缺的证据', async t => {
  const { port } = await setup(t);
  const lot = makeLot();
  const damaged = damagedSamples(lot, [1, 2]);
  const received = await upload(port, damaged.tapeBytes);
  const receiptId = received.json<{ receipt: { id: string } }>().receipt.id;

  const wave = await postJson(port, '/retests', {
    records: [retestEntry(receiptId, damaged.origin(2), lot.samples[1], [
      { station: lot.open.station, lot: lot.open.lot, seq: 1 },
      { station: lot.open.station, lot: lot.open.lot, seq: 2 },
    ])],
  });
  assert.equal(wave.status, 201);
  const record = wave.json<{ wave: WaveView }>().wave.records[0]!;
  assert.equal(record.status, 'pending');
  assert.equal(record.reason, 'multiple-candidates');
  assert.equal(record.definite, false);
  assert.deepEqual(record.needs, ['slot 2', 'slot 1']);
  assert.equal(record.attribution, null);
});

test('证据绝不能取自有效帧或另一段损坏帧，损坏帧内容不能用于确认槽位', async t => {
  const { port } = await setup(t);
  const lot = makeLot();
  const clean = tape(lot.records);
  const received = await upload(port, clean);
  const receiptId = received.json<{ receipt: { id: string } }>().receipt.id;
  const validFrame = locate(clean, tape([lot.samples[0]]));

  const fromValid = await postJson(port, '/retests', {
    records: [retestEntry(receiptId, validFrame, lot.samples[0], [
      { station: lot.open.station, lot: lot.open.lot, seq: 1 },
    ])],
  });
  assert.equal(fromValid.status, 422);
  assert.equal(fromValid.json<{ error: string }>().error, 'origin-not-damaged');

  const damaged = damagedLot(lot, 1);
  const damagedReceipt = await upload(port, damaged.tapeBytes);
  const damagedId = damagedReceipt.json<{ receipt: { id: string } }>().receipt.id;
  const origin = locate(damaged.tapeBytes, damaged.damaged);
  // 声称的范围盖住损坏帧与相邻有效帧，不能算作损坏原带区间。
  const spanning = await postJson(port, '/retests', {
    records: [retestEntry(damagedId, { start: origin.start, end: origin.end + 10 }, lot.samples[1], [
      { station: lot.open.station, lot: lot.open.lot, seq: 2 },
    ])],
  });
  assert.equal(spanning.status, 422);
  assert.equal(spanning.json<{ error: string }>().error, 'unknown-origin');
});

test('采用后现场补到原始合规测量仍照常收，并显示补证被取代', async t => {
  const { port, dir } = await setup(t);
  const lot = makeLot();
  const damaged = damagedSamples(lot, [1, 2]);
  const received = await upload(port, damaged.tapeBytes);
  const receiptId = received.json<{ receipt: { id: string } }>().receipt.id;
  const base = `/lots/${lot.open.station}/${lot.open.lot}`;

  // 只有第 2 槽的复测，第 1 槽还缺，因此先算有效复测。
  const wave = await postJson(port, '/retests', {
    records: [retestEntry(receiptId, damaged.origin(2), lot.samples[1], [
      { station: lot.open.station, lot: lot.open.lot, seq: 2 },
    ])],
  });
  const waveId = wave.json<{ wave: WaveView }>().wave.id;
  assert.equal(wave.json<{ wave: WaveView }>().wave.records[0]?.status, 'valid');
  assert.equal((await call(port, `${base}/tape?version=2`)).status, 409);

  // 现场补到第 1 槽的原始测量后，封签唯一闭合，补证自动采用。
  const original = await upload(port, tape([lot.samples[0]], 2));
  assert.equal(original.status, 201);
  const adopted = (await call(port, `/retests/${waveId}`)).json<WaveView>().records[0]!;
  assert.equal(adopted.status, 'adopted');
  assert.equal(adopted.superseded, false);
  const verified = (await call(port, base)).json<{ status: string }>();
  assert.equal(verified.status, 'verified');
  const shipped = await call(port, `${base}/tape?version=2`);
  assert.equal(shipped.status, 200);
  assert.equal(verifyTape(shipped.body).lot.digest, lot.seal.digest);

  // 第 2 槽的原始合规测量随后到达，照常收；补证转为被取代但仍可追溯。
  const late = await upload(port, tape([lot.samples[1]], 2));
  assert.equal(late.status, 201);
  assert.deepEqual(late.json<{ receipt: { counts: unknown } }>().receipt.counts,
    { recorded: 0, duplicate: 1, conflict: 0, invalid: 0 });
  const record = (await call(port, `/retests/${waveId}`)).json<WaveView>().records[0]!;
  assert.equal(record.status, 'adopted');
  assert.equal(record.superseded, true);
  assert.equal((await call(port, base)).json<{ status: string }>().status, 'verified');

  // 重启后补证、采用决定和出带一致。
  const reopened = await Intake.open(dir);
  const restored = await reopened.wave(waveId);
  assert.equal(restored.records[0]?.status, 'adopted');
  assert.equal(restored.records[0]?.superseded, true);
  const again = await reopened.outbound(lot.open, 2);
  assert.deepEqual(again.tape, tape(lot.records, 2));
});

test('单条候选不够确定时只算有效复测，收到其余证据后可继续判定', async t => {
  const { port } = await setup(t);
  const lot = makeLot();
  const damaged = damagedSamples(lot, [1, 2]);
  const received = await upload(port, damaged.tapeBytes);
  const receiptId = received.json<{ receipt: { id: string } }>().receipt.id;

  const wave = await postJson(port, '/retests', {
    records: [retestEntry(receiptId, damaged.origin(2), lot.samples[1], [
      { station: lot.open.station, lot: lot.open.lot, seq: 2 },
    ])],
  });
  const view = wave.json<{ wave: WaveView }>().wave;
  assert.equal(view.records[0]?.status, 'valid');
  assert.equal(view.records[0]?.definite, false);
  assert.deepEqual(view.records[0]?.needs, ['slot 1']);
  assert.equal((await call(port, `/lots/${lot.open.station}/${lot.open.lot}/retests`))
    .json<{ items: RetestRecordView[] }>().items.length, 1);
  assert.deepEqual((await call(port, '/retests')).json<{ items: WaveListItem[] }>()
    .items.map(item => item.counts), [{ valid: 1, adopted: 0, pending: 0, undetermined: 0 }]);
});

test('上一波未定的复测在补齐原始测量后自动结算，无需重发', async t => {
  const { port } = await setup(t);
  const lot = makeLot();
  const damaged = damagedSamples(lot, [1, 2]);
  const received = await upload(port, damaged.tapeBytes);
  const receiptId = received.json<{ receipt: { id: string } }>().receipt.id;

  const wave = await postJson(port, '/retests', {
    records: [retestEntry(receiptId, damaged.origin(2), lot.samples[1], [
      { station: lot.open.station, lot: lot.open.lot, seq: 2 },
    ])],
  });
  const waveId = wave.json<{ wave: WaveView }>().wave.id;
  assert.equal(wave.json<{ wave: WaveView }>().wave.records[0]?.status, 'valid');
  await upload(port, tape([lot.samples[0]], 2));
  const settled = (await call(port, `/retests/${waveId}`)).json<WaveView>();
  assert.equal(settled.records[0]?.status, 'adopted');
  assert.equal(settled.records[0]?.attribution, 'seal');
  assert.equal((await call(port, `/lots/${lot.open.station}/${lot.open.lot}`))
    .json<{ status: string }>().status, 'verified');
});

test('每波最多 256 条、每条最多 16 个候选，超出整笔拒收且不产生补证', async t => {
  const { port } = await setup(t);
  const lot = makeLot();
  const damaged = damagedSamples(lot, [1, 2]);
  const received = await upload(port, damaged.tapeBytes);
  const receiptId = received.json<{ receipt: { id: string } }>().receipt.id;
  const origin = damaged.origin(2);
  const candidate = { station: lot.open.station, lot: lot.open.lot, seq: 2 };

  const tooManyCandidates = await postJson(port, '/retests', {
    records: [retestEntry(receiptId, origin, lot.samples[1],
      Array.from({ length: 17 }, (_, index) => ({ ...candidate, seq: (index % 3) + 1 })))],
  });
  assert.equal(tooManyCandidates.status, 400);
  assert.equal(tooManyCandidates.json<{ error: string }>().error, 'candidate-count');

  const many = Array.from({ length: 257 }, () =>
    retestEntry(receiptId, origin, lot.samples[1], [candidate]));
  const tooManyRecords = await postJson(port, '/retests', { records: many });
  assert.equal(tooManyRecords.status, 400);
  assert.equal(tooManyRecords.json<{ error: string }>().error, 'record-count');
  assert.deepEqual((await call(port, '/retests')).json<{ items: unknown[] }>().items, []);
  assert.equal((await call(port, `/lots/${lot.open.station}/${lot.open.lot}`))
    .json<{ status: string }>().status, 'incomplete');
  // 非 JSON 介质或损坏 JSON 不产生收件。
  assert.equal((await call(port, '/retests', {
    method: 'POST', chunks: [Buffer.from('{')], headers: { 'content-type': 'application/json' },
  })).status, 400);
  assert.equal((await call(port, '/retests', {
    method: 'POST', chunks: [Buffer.from('{}')], headers: { 'content-type': 'text/plain' },
  })).status, 415);
});

test('补证与出带在上一波无法判定时仍可用于另一个独立批次', async t => {
  const { port } = await setup(t);
  const stuck = makeLot('STUCK', 'LINE-05');
  const ready = makeLot('READY', 'LINE-06');
  const stuckDamaged = damagedSamples(stuck, [1, 2]);
  const readyDamaged = damagedSamples(ready, [1, 2]);
  const combined = Buffer.concat([stuckDamaged.tapeBytes, readyDamaged.tapeBytes]);
  const receipts = await upload(port, combined);
  const receiptId = receipts.json<{ receipt: { id: string } }>().receipt.id;
  const stuckOrigin = locate(combined, stuckDamaged.damaged.get(2)!);
  const readyOrigin = locate(combined, readyDamaged.damaged.get(2)!);
  const stuckBase = '/lots/LINE-05/STUCK';
  const readyBase = '/lots/LINE-06/READY';
  // STUCK 第 2 槽仍有两个候选；READY 只有唯一候选。
  const wave = await postJson(port, '/retests', {
    records: [
      retestEntry(receiptId, stuckOrigin, stuck.samples[1], [
        { station: 'LINE-05', lot: 'STUCK', seq: 2 },
        { station: 'LINE-07', lot: 'ABSENT', seq: 2 },
      ]),
      retestEntry(receiptId, readyOrigin, ready.samples[1], [
        { station: 'LINE-06', lot: 'READY', seq: 2 },
      ]),
    ],
  });
  assert.equal(wave.status, 201);
  const records = wave.json<{ wave: WaveView }>().wave.records;
  assert.equal(records[0]?.status, 'pending');
  assert.equal(records[1]?.status, 'valid');
  // 两条都还不能结算；READY 补上第 1 槽原始测量后由封签闭合。
  await upload(port, tape([ready.samples[0]], 2));
  assert.equal((await call(port, readyBase)).json<{ status: string }>().status, 'verified');
  const shipped = await call(port, `${readyBase}/tape?version=2`);
  assert.equal(shipped.status, 200);
  assert.equal(verifyTape(shipped.body).lot.digest, ready.seal.digest);
  assert.equal((await call(port, stuckBase)).json<{ status: string }>().status, 'incomplete');
  assert.equal((await call(port, `${stuckBase}/tape?version=2`)).status, 409);
});

test('同一波重放幂等，未知或不属于候选范围的决定被拒绝且不改动补证', async t => {
  const { port } = await setup(t);
  const lot = makeLot();
  const damaged = damagedSamples(lot, [1, 2]);
  const received = await upload(port, damaged.tapeBytes);
  const receiptId = received.json<{ receipt: { id: string } }>().receipt.id;
  const origin = damaged.origin(2);
  const body = {
    records: [retestEntry(receiptId, origin, lot.samples[1], [
      { station: lot.open.station, lot: lot.open.lot, seq: 2 },
      { station: lot.open.station, lot: lot.open.lot, seq: 1 },
    ])],
  };
  const first = await postJson(port, '/retests', body);
  assert.equal(first.status, 201);
  const waveId = first.json<{ wave: WaveView }>().wave.id;
  const replay = await postJson(port, '/retests', body);
  assert.equal(replay.status, 200);
  assert.equal(replay.json<{ wave: WaveView }>().wave.id, waveId);

  const outside = await postJson(port, `/retests/${waveId}/resolve`, {
    assignments: [{
      record: 0, station: lot.open.station, lot: lot.open.lot, seq: 3, credential: 'wrong',
    }],
  });
  assert.equal(outside.status, 422);
  assert.equal(outside.json<{ error: string }>().error, 'candidate-not-allowed');
  const missingRecord = await postJson(port, `/retests/${waveId}/resolve`, {
    assignments: [{
      record: 4, station: lot.open.station, lot: lot.open.lot, seq: 2, credential: 'wrong',
    }],
  });
  assert.equal(missingRecord.status, 422);
  assert.equal(missingRecord.json<{ error: string }>().error, 'retest-record');
  const unknown = await postJson(port, '/retests/' + '0'.repeat(64) + '/resolve', {
    assignments: [{
      record: 0, station: lot.open.station, lot: lot.open.lot, seq: 2, credential: 'wrong',
    }],
  });
  assert.equal(unknown.status, 404);
  assert.equal((await call(port, `/retests/${waveId}`)).json<WaveView>().records[0]?.status,
    'pending');

  const empty = await postJson(port, `/retests/${waveId}/resolve`, { assignments: [] });
  assert.equal(empty.status, 400);
  const foreign = await postJson(port, `/retests/${waveId}/resolve`, {
    assignments: [{
      record: 0, station: lot.open.station, lot: lot.open.lot, seq: 2,
      credential: 'x', wave: waveId,
    }],
  });
  assert.equal(foreign.status, 400);
  assert.equal(foreign.json<{ error: string }>().error, 'unknown-field');
});

test('明确凭据不能覆盖已有证据的槽位，同一波内不能把两条复测放进同一槽', async t => {
  const { port } = await setup(t);
  const lot = makeLot();
  const damaged = damagedSamples(lot, [1, 2]);
  const received = await upload(port, damaged.tapeBytes);
  const receiptId = received.json<{ receipt: { id: string } }>().receipt.id;
  // 第 3 槽已有原始测量，候选范围仍指向它；明确凭据也不能覆盖。
  const occupied = await postJson(port, '/retests', {
    records: [retestEntry(receiptId, damaged.origin(2), lot.samples[1], [
      { station: lot.open.station, lot: lot.open.lot, seq: 2 },
      { station: lot.open.station, lot: lot.open.lot, seq: 3 },
    ])],
  });
  assert.equal(occupied.status, 201);
  const occupiedWave = occupied.json<{ wave: WaveView }>().wave;
  assert.equal(occupiedWave.records[0]?.status, 'valid');
  assert.equal(occupiedWave.records[0]?.candidates[1]?.state, 'excluded');
  const override = await postJson(port, `/retests/${occupiedWave.id}/resolve`, {
    assignments: [{
      record: 0, station: lot.open.station, lot: lot.open.lot, seq: 3, credential: 'stale',
    }],
  });
  assert.equal(override.status, 409);
  assert.equal(override.json<{ error: string }>().error, 'slot-occupied');

  // 同一波两条复测都指向第 2 槽，不能同时采用。
  const clash = await postJson(port, '/retests', {
    records: [
      retestEntry(receiptId, damaged.origin(1), lot.samples[0], [
        { station: lot.open.station, lot: lot.open.lot, seq: 2 },
      ]),
      retestEntry(receiptId, damaged.origin(2), lot.samples[1], [
        { station: lot.open.station, lot: lot.open.lot, seq: 2 },
      ]),
    ],
  });
  assert.equal(clash.status, 201);
  const clashWave = clash.json<{ wave: WaveView }>().wave;
  assert.equal(clashWave.records.every(record => record.definite === false), true);
  const duplicateSlot = await postJson(port, `/retests/${clashWave.id}/resolve`, {
    assignments: [
      { record: 0, station: lot.open.station, lot: lot.open.lot, seq: 2, credential: 'a' },
      { record: 1, station: lot.open.station, lot: lot.open.lot, seq: 2, credential: 'b' },
    ],
  });
  assert.equal(duplicateSlot.status, 409);
  assert.equal(duplicateSlot.json<{ error: string }>().error, 'duplicate-assignment');
});
