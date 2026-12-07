import test from 'node:test';
import assert from 'node:assert/strict';
import { environment, addSite, addDevice, envelope, rules, subscribe, lease, NOW } from './support.js';

test('later signed batches stay pending until all earlier batches arrive', (t) => {
  const { ledger, reopen } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor');
  subscribe(ledger, 'client', ['east']);
  assert.equal(ledger.ingest(envelope(device, 4)).status, 'pending');
  assert.equal(ledger.ingest(envelope(device, 2)).status, 'pending');
  assert.deepEqual(ledger.progress(device.id), {
    device: device.id,
    through: 0,
    pending: [2, 4],
    missing: [{ from: 1, to: 1 }, { from: 3, to: 3 }],
    lastCapturedAt: null,
  });
  assert.equal(lease(ledger, 'client').status, 'empty');
  const first = reopen().ingest(envelope(device, 1));
  assert.deepEqual(first.released.map((record) => record.sequence), [1, 2]);
  assert.equal(ledger.record(device.id, 4).status, 'pending');
  assert.deepEqual(ledger.progress(device.id).missing, [{ from: 3, to: 3 }]);
  const third = ledger.ingest(envelope(device, 3));
  assert.deepEqual(third.released.map((record) => record.sequence), [3, 4]);
  assert.deepEqual(lease(ledger, 'client').items.map((item) => item.sequence), [1, 2, 3, 4]);
});

test('a duplicate accepted pending batch never changes its identity or release order', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor');
  const signed = envelope(device, 2);
  const first = ledger.ingest(signed);
  const duplicate = ledger.ingest(signed);
  assert.equal(duplicate.outcome, 'duplicate');
  assert.equal(duplicate.recordId, first.recordId);
  assert.equal(duplicate.status, 'pending');
  assert.equal(duplicate.released, undefined);
  ledger.ingest(envelope(device, 1));
  const afterRelease = ledger.ingest(signed);
  assert.equal(afterRelease.recordId, first.recordId);
  assert.equal(afterRelease.status, 'released');
  assert.equal(ledger.status().receiving.released, 2);
});

test('same sequence with distinct signed content is quarantined without replacing original', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor');
  const original = envelope(device, 1);
  ledger.ingest(original);
  const different = envelope(device, 1, {
    readings: [{ time: NOW - 1000, metric: 'pressure', value: 59, unit: 'kpa' }],
  });
  const conflict = ledger.ingest(different);
  assert.equal(conflict.reason, 'SEQUENCE_CONFLICT');
  assert.deepEqual(ledger.record(device.id, 1).envelope, original);
  assert.deepEqual(ledger.quarantine(conflict.id).envelope, different);
  assert.equal(ledger.progress(device.id).through, 1);
});

test('gap and pending capacity do not prevent an earlier batch from repairing the stream', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'east', rules({ maxGap: 6, maxPending: 1 }));
  const device = addDevice(ledger, 'east', 'sensor');
  assert.equal(ledger.ingest(envelope(device, 8)).reason, 'GAP_EXCEEDS_POLICY');
  assert.equal(ledger.ingest(envelope(device, 2)).status, 'pending');
  const third = envelope(device, 3);
  assert.equal(ledger.ingest(third).reason, 'PENDING_LIMIT_REACHED');
  assert.equal(ledger.ingest(envelope(device, 1)).released.length, 2);
  assert.equal(ledger.ingest(third).status, 'released');
  assert.equal(ledger.progress(device.id).through, 3);
});

test('capture order is evaluated against accepted neighbors even on out-of-order arrivals', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor');
  ledger.ingest(envelope(device, 2));
  const laterTime = envelope(device, 1, { capturedAt: NOW - 100 });
  assert.equal(ledger.ingest(laterTime).reason, 'CAPTURE_ORDER_CONFLICT');
  ledger.ingest(envelope(device, 1));
  const earlierTime = NOW - 2000;
  const older = envelope(device, 3, {
    capturedAt: earlierTime,
    readings: [{ time: earlierTime, metric: 'temperature', unit: 'celsius', value: 40 }],
  });
  assert.equal(ledger.ingest(older).reason, 'CAPTURE_ORDER_CONFLICT');
  assert.equal(ledger.progress(device.id).through, 2);
  assert.equal(ledger.attempts({ outcome: 'rejected' }).length, 2);
});

test('malformed input rolls back an entire batch while business rejections are recorded', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor');
  const valid = envelope(device, 1);
  const malformed = envelope(device, 2);
  malformed.body.sequence = 0;
  const initialAudit = ledger.audit().length;
  assert.throws(() => ledger.ingestBatch([valid, malformed]), { code: 'INVALID_INPUT' });
  assert.equal(ledger.progress(device.id).through, 0);
  assert.equal(ledger.audit().length, initialAudit);
  assert.deepEqual(ledger.attempts(), []);
  const wrong = envelope(device, 2, {
    readings: [{ time: NOW - 1000, metric: 'temperature', unit: 'fahrenheit', value: 50 }],
  });
  const result = ledger.ingestBatch([valid, wrong]);
  assert.deepEqual(result.decisions.map((item) => item.outcome), ['accepted', 'rejected']);
  assert.equal(ledger.progress(device.id).through, 1);
  assert.equal(ledger.audit().length, initialAudit + 1);
});

test('readings must be chronologically sorted and cannot exceed capture time', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor');
  const reading = { time: NOW - 2000, metric: 'temperature', unit: 'celsius', value: 43 };
  const unsorted = envelope(device, 1, {
    readings: [reading, { ...reading, time: reading.time - 1 }],
  });
  assert.throws(() => ledger.ingest(unsorted), { code: 'INVALID_INPUT' });
  const beyond = envelope(device, 1, { readings: [{ ...reading, time: NOW }] });
  assert.throws(() => ledger.ingest(beyond), { code: 'INVALID_INPUT' });
  assert.deepEqual(ledger.attempts(), []);
});

test('rejection and duplicate reports can be paginated without mutating the ledger', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor');
  const signed = envelope(device, 1);
  ledger.ingest(signed);
  ledger.ingest(signed);
  ledger.ingest(envelope(device, 20));
  ledger.ingest(envelope(device, 2));
  const audit = ledger.audit().length;
  assert.deepEqual(ledger.attempts({ limit: 2 }).map((attempt) => attempt.id), [1, 2]);
  assert.deepEqual(ledger.attempts({ after: 2 }).map((attempt) => attempt.id), [3, 4]);
  assert.deepEqual(ledger.attempts({ outcome: 'duplicate' }).map((attempt) => attempt.id), [2]);
  assert.deepEqual(ledger.attempts({ device: 'other' }), []);
  assert.equal(ledger.audit().length, audit);
  assert.throws(() => ledger.attempts({ limit: 1001 }), { code: 'INVALID_INPUT' });
});
