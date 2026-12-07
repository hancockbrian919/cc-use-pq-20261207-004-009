import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { TelemetryLedger } from './service.js';
import { PROTOCOL } from './protocol/envelope.js';
import { jsonBytes } from './protocol/canonical.js';

function sample(device, site, sequence, capturedAt, privateKey, keyId = 'factory-key') {
  const body = {
    protocol: PROTOCOL,
    device,
    site,
    keyId,
    sequence,
    capturedAt,
    readings: [{
      time: capturedAt,
      metric: 'surface-temperature',
      unit: 'celsius',
      value: 70 + sequence,
    }],
  };
  return { body, signature: sign(null, jsonBytes(body), privateKey).toString('base64') };
}

function addSite(ledger, site) {
  ledger.registerSite({
    id: site,
    label: site,
    rules: {
      maxAgeMs: 60_000,
      maxFutureMs: 1000,
      maxGap: 10,
      maxPending: 10,
      metrics: [{ metric: 'surface-temperature', unit: 'celsius', minimum: -10, maximum: 150 }],
    },
  });
}

function configureDevice(ledger, now, site, device, keyId) {
  const keys = generateKeyPairSync('ed25519');
  ledger.registerDevice({
    id: device,
    site,
    keyId,
    publicKey: keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    validFrom: now - 120_000,
    validUntil: now + 120_000,
  });
  return keys.privateKey;
}

function configure(ledger, now, site, device) {
  addSite(ledger, site);
  return configureDevice(ledger, now, site, device, 'factory-key');
}

function demonstrate(path) {
  let now = 1_800_000_000_000;
  const ledger = new TelemetryLedger(path, { clock: () => now });
  const east = configure(ledger, now, 'east', 'east-sensor');
  const west = configure(ledger, now, 'west', 'west-sensor');
  ledger.registerSubscription({ id: 'forecast', label: 'Forecast service', sites: ['east', 'west'] });
  ledger.registerSubscription({ id: 'east-report', label: 'East report', sites: ['east'] });
  const capacity = ledger.configureCapacity({
    expectedRevision: 0,
    totalQuota: 8,
    guarantees: { east: 3, west: 3 },
    reason: 'Reserve minimum delivery capacity per site',
  });
  assert.equal(capacity.totalQuota, 8);
  assert.equal(capacity.revision, 1);

  const delayed = ledger.ingest(sample('east-sensor', 'east', 2, now - 1000, east));
  assert.equal(delayed.status, 'pending');
  assert.equal(ledger.lease({ id: 'forecast', maximum: 10, ttlMs: 500 }).status, 'empty');

  const westAccepted = ledger.ingest(sample('west-sensor', 'west', 1, now - 2000, west));
  assert.equal(westAccepted.status, 'released');
  const earlier = sample('east-sensor', 'east', 1, now - 2000, east);
  const recovered = ledger.ingest(earlier);
  assert.deepEqual(recovered.released.map((record) => record.sequence), [1, 2]);
  const replay = ledger.ingest(earlier);
  assert.equal(replay.outcome, 'duplicate');

  const firstLease = ledger.lease({ id: 'forecast', maximum: 10, ttlMs: 500 });
  assert.deepEqual(firstLease.payload.map((item) => item.site), ['west', 'east', 'east']);
  const changed = ledger.disableSite({ id: 'west', reason: 'Site isolated for maintenance', expectedRevision: 1 });
  assert.deepEqual(changed.affectedSubscriptions, ['forecast']);
  assert.throws(() => ledger.ack({ id: 'forecast', leaseId: firstLease.id, manifest: firstLease.manifest }));

  now += 10;
  const restarted = new TelemetryLedger(path, { clock: () => now });
  const lease = restarted.lease({ id: 'forecast', maximum: 10, ttlMs: 500 });
  assert.deepEqual(lease.payload.map((item) => item.sequence), [1, 2]);
  assert.ok(lease.payload.every((item) => item.site === 'east'));
  const receipt = restarted.ack({ id: 'forecast', leaseId: lease.id, manifest: lease.manifest });
  assert.equal(receipt.received, 2);
  assert.equal(restarted.backlog('forecast').total, 0);

  // After restart, exercise the retention quota with synthetic high/low traffic.
  addSite(restarted, 'high');
  addSite(restarted, 'low');
  const high = configureDevice(restarted, now, 'high', 'high-sensor', 'high-key');
  const low = configureDevice(restarted, now, 'low', 'low-sensor', 'low-key');
  restarted.registerSubscription({ id: 'mixed', label: 'Mixed forecast', sites: ['high', 'low'] });
  restarted.configureCapacity({
    expectedRevision: 1,
    totalQuota: 12,
    guarantees: { high: 4, low: 2 },
    reason: 'Split shared station capacity',
  });
  for (let sequence = 1; sequence <= 10; sequence++) {
    restarted.ingest(sample('high-sensor', 'high', sequence, now - 3000 + sequence, high, 'high-key'));
  }
  restarted.ingest(sample('low-sensor', 'low', 1, now - 3000, low, 'low-key'));
  const rejected = restarted.ingest(sample('high-sensor', 'high', 11, now, high, 'high-key'));
  assert.equal(rejected.reason, 'CAPACITY_EXHAUSTED');
  const borrowed = restarted.capacity();
  assert.equal(borrowed.committed.sites.high.retained, 10);
  assert.equal(borrowed.borrowing.borrowed, 6);
  assert.equal(borrowed.borrowing.remaining, 0);

  // One lease guarantees the quiet site a slice rather than burying it.
  const mixed = restarted.lease({ id: 'mixed', maximum: 3, ttlMs: 500 });
  const quietSlice = mixed.items.filter((item) => item.site === 'low');
  assert.ok(quietSlice.length >= 1);
  const mixedReceipt = restarted.ack({ id: 'mixed', leaseId: mixed.id, manifest: mixed.manifest });
  assert.equal(mixedReceipt.returnedCapacity.high, 0);
  // The next lease drains the remaining high backlog and returns the borrowed
  // capacity as its records are acknowledged.
  const drain = restarted.lease({ id: 'mixed', maximum: 10, ttlMs: 500 });
  const drainReceipt = restarted.ack({ id: 'mixed', leaseId: drain.id, manifest: drain.manifest });
  assert.equal(drainReceipt.returnedCapacity.high, 6);

  // Borrowed capacity returns with acknowledgement; history stays readable.
  const after = new TelemetryLedger(path, { clock: () => now });
  const finalState = after.capacity();
  assert.equal(finalState.borrowing.borrowed, 0);
  assert.equal(finalState.committed.sites.high.borrowed, 0);
  assert.equal(finalState.borrowing.borrowed, 0);
  assert.equal(finalState.borrowing.remaining, 6);
  assert.equal(after.record('high-sensor', 10).status, 'released');
  assert.equal(after.record('high-sensor', 10).retained, false);
  // The rejected decision is retained with evidence and can be queried.
  assert.equal(after.quarantine(rejected.id).reason, 'CAPACITY_EXHAUSTED');
  assert.equal(after.attempts({ outcome: 'rejected' }).length, 1);

  return {
    delayed,
    releasedAfterGap: recovered.released,
    duplicate: replay.outcome,
    invalidatedLeases: changed.affectedSubscriptions,
    delivered: lease.payload.map(({ device, sequence, digest }) => ({ device, sequence, digest })),
    receipt,
    capacityChange: capacity,
    capacityRejected: rejected.reason,
    capacityAfterRelease: finalState,
    state: after.status(),
  };
}

const directory = mkdtempSync(join(tmpdir(), 'telemetry-trust-demo-'));
try {
  const result = demonstrate(join(directory, 'ledger.json'));
  console.log(JSON.stringify(result, null, 2));
} finally {
  rmSync(directory, { recursive: true, force: true });
}
