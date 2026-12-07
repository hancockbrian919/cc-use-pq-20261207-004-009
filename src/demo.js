import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { TelemetryLedger } from './service.js';
import { PROTOCOL } from './protocol/envelope.js';
import { jsonBytes } from './protocol/canonical.js';

function sample(device, site, sequence, capturedAt, privateKey) {
  const body = {
    protocol: PROTOCOL,
    device,
    site,
    keyId: 'factory-key',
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

function configure(ledger, now, site, device) {
  const keys = generateKeyPairSync('ed25519');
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
  ledger.registerDevice({
    id: device,
    site,
    keyId: 'factory-key',
    publicKey: keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    validFrom: now - 120_000,
    validUntil: now + 120_000,
  });
  return keys.privateKey;
}

function demonstrate(path) {
  let now = 1_800_000_000_000;
  const ledger = new TelemetryLedger(path, { clock: () => now });
  const east = configure(ledger, now, 'east', 'east-sensor');
  const west = configure(ledger, now, 'west', 'west-sensor');
  ledger.registerSubscription({ id: 'forecast', label: 'Forecast service', sites: ['east', 'west'] });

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

  return {
    delayed,
    releasedAfterGap: recovered.released,
    duplicate: replay.outcome,
    invalidatedLeases: changed.affectedSubscriptions,
    delivered: lease.payload.map(({ device, sequence, digest }) => ({ device, sequence, digest })),
    receipt,
    state: restarted.status(),
  };
}

const directory = mkdtempSync(join(tmpdir(), 'telemetry-trust-demo-'));
try {
  const result = demonstrate(join(directory, 'ledger.json'));
  console.log(JSON.stringify(result, null, 2));
} finally {
  rmSync(directory, { recursive: true, force: true });
}
