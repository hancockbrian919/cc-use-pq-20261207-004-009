import test from 'node:test';
import assert from 'node:assert/strict';
import { canonical, digest } from '../src/protocol/canonical.js';
import { parsePublicKey, validateEnvelope, verifyEnvelope } from '../src/protocol/envelope.js';
import { environment, keys, rules, addSite, addDevice, envelope, NOW } from './support.js';

test('canonical JSON signs the same logical object despite field order', () => {
  const original = { z: 1, a: [{ c: '厂区', b: false }, 3] };
  const ordered = { a: [{ b: false, c: '厂区' }, 3], z: 1 };
  assert.equal(canonical(original), canonical(ordered));
  assert.equal(digest(original), digest(ordered));
  assert.notEqual(digest({ ...original, z: 2 }), digest(ordered));
  assert.throws(() => canonical({ invalid: Infinity }), { code: 'INVALID_INPUT' });
  assert.throws(() => canonical({ invalid: undefined }), { code: 'INVALID_INPUT' });
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => canonical(cyclic), { code: 'INVALID_INPUT' });
});

test('published key must have canonical Ed25519 encoding', () => {
  const pair = keys();
  const parsed = parsePublicKey(pair.publicKey);
  assert.equal(parsed.asymmetricKeyType, 'ed25519');
  assert.throws(() => parsePublicKey('not-a-key'), { code: 'INVALID_INPUT' });
  assert.throws(() => parsePublicKey(pair.publicKey + '\n'), { code: 'INVALID_INPUT' });
});

test('site updates use revisions and keep the current policy on conflict', (t) => {
  const { ledger } = environment(t);
  const site = addSite(ledger, 'east');
  assert.equal(site.revision, 1);
  assert.throws(() => addSite(ledger, 'east'), { code: 'CONFLICT' });
  const changed = ledger.updateSite({
    id: 'east',
    expectedRevision: 1,
    rules: rules({ maxGap: 8 }),
  });
  assert.equal(changed.revision, 2);
  assert.equal(changed.rules.maxGap, 8);
  assert.throws(() => ledger.updateSite({
    id: 'east',
    expectedRevision: 1,
    rules: rules({ maxGap: 1 }),
  }), { code: 'CONFLICT' });
  assert.equal(ledger.sites()[0].rules.maxGap, 8);
  assert.equal(ledger.audit().length, 2);
});

test('metric definitions must have distinct identities and valid ranges', (t) => {
  const { ledger } = environment(t);
  const first = { metric: 'temp', unit: 'c', minimum: 0, maximum: 1 };
  assert.throws(() => addSite(ledger, 'east', rules({ metrics: [first, first] })),
    { code: 'INVALID_INPUT' });
  assert.throws(() => addSite(ledger, 'west', rules({ metrics: [{ ...first, minimum: 2 }] })),
    { code: 'INVALID_INPUT' });
  assert.deepEqual(ledger.sites(), []);
  assert.deepEqual(ledger.audit(), []);
});

test('devices have distinct registered keys and a fixed site identity', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'east');
  addSite(ledger, 'west');
  const first = addDevice(ledger, 'east', 'sensor1');
  assert.equal(ledger.device('sensor1').site, 'east');
  assert.equal(ledger.device('sensor1').publicKey, undefined);
  assert.throws(() => ledger.registerDevice({
    id: 'sensor2',
    site: 'west',
    keyId: 'key-1',
    publicKey: first.publicKey,
    validFrom: NOW - 1000,
    validUntil: NOW + 1000,
  }), { code: 'CONFLICT' });
  assert.deepEqual(ledger.devices('west'), []);
  assert.equal(ledger.devices('east').length, 1);
});

test('well-formed signed telemetry verifies and persists evidence of policy and key', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor1');
  const signed = envelope(device, 1);
  assert.equal(validateEnvelope(signed), signed);
  assert.equal(verifyEnvelope(signed, device.publicKey), true);
  const acceptance = ledger.ingest(signed);
  assert.equal(acceptance.outcome, 'accepted');
  assert.equal(acceptance.evidence.revision, 1);
  assert.equal(acceptance.evidence.keyFingerprint, digest(device.publicKey));
  const saved = ledger.record('sensor1', 1);
  assert.deepEqual(saved.envelope, signed);
  assert.equal(saved.digest, digest(signed));
});

test('unverified or unknown sources are rejected without archiving their raw readings', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor1');
  const unsignedChange = envelope(device, 1);
  unsignedChange.body.readings[0].value = 51;
  const incorrect = ledger.ingest(unsignedChange);
  assert.equal(incorrect.reason, 'SIGNATURE_INVALID');
  assert.equal(incorrect.quarantined, undefined);
  assert.throws(() => ledger.quarantine(incorrect.id), { code: 'NOT_FOUND' });
  const unknown = ledger.ingest(envelope({ ...device, id: 'unregistered' }, 1));
  assert.equal(unknown.reason, 'UNKNOWN_DEVICE');
  const wrongSite = ledger.ingest(envelope(device, 1, { site: 'west' }));
  assert.equal(wrongSite.reason, 'IDENTITY_MISMATCH');
  assert.equal(ledger.progress(device.id).through, 0);
  assert.equal(ledger.status().receiving.released, 0);
});

test('signed data outside the active site policy is quarantined with original evidence', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor1');
  const signed = envelope(device, 1, {
    readings: [{ time: NOW - 2000, metric: 'temperature', unit: 'celsius', value: 110 }],
  });
  const rejected = ledger.ingest(signed);
  assert.equal(rejected.reason, 'METRIC_OUTSIDE_POLICY');
  assert.equal(rejected.quarantined, true);
  const item = ledger.quarantine(rejected.id);
  assert.deepEqual(item.envelope, signed);
  assert.equal(item.evidence.revision, 1);
  ledger.updateSite({
    id: 'east',
    expectedRevision: 1,
    rules: rules({
      metrics: [{ metric: 'temperature', unit: 'celsius', minimum: -30, maximum: 120 }],
    }),
  });
  const retried = ledger.ingest(signed);
  assert.equal(retried.status, 'released');
  assert.equal(retried.evidence.revision, 2);
  assert.equal(ledger.quarantine(rejected.id).evidence.revision, 1);
});

test('capture and key windows are enforced at both capture and arrival', (t) => {
  const { ledger, advance } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor1', {
    validFrom: NOW - 20_000,
    validUntil: NOW + 2000,
  });
  assert.equal(ledger.ingest(envelope(device, 1, { capturedAt: NOW - 10_001, readings: [
    { time: NOW - 10_001, metric: 'temperature', unit: 'celsius', value: 50 },
  ] })).reason, 'CAPTURE_TIME_OUTSIDE_WINDOW');
  assert.equal(ledger.ingest(envelope(device, 1, { capturedAt: NOW + 101 })).reason, 'CAPTURE_TIME_OUTSIDE_WINDOW');
  const signed = envelope(device, 1);
  advance(2000);
  assert.equal(ledger.ingest(signed).reason, 'KEY_OUT_OF_PERIOD');
  assert.equal(ledger.progress(device.id).through, 0);
});

test('revoking a key prevents new data while retaining previous acceptance evidence', (t) => {
  const { ledger, advance } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor1');
  const first = envelope(device, 1);
  ledger.ingest(first);
  advance(1);
  const revoked = ledger.revokeDevice({ id: device.id, reason: 'Key retired' });
  assert.equal(revoked.device.revokedAt, NOW + 1);
  assert.equal(ledger.ingest(envelope(device, 2)).reason, 'DEVICE_REVOKED');
  assert.equal(ledger.ingest(first).outcome, 'duplicate');
  assert.equal(ledger.record(device.id, 1).status, 'released');
  assert.equal(ledger.progress(device.id).through, 1);
});
