import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { Store } from '../src/storage/store.js';
import { digest } from '../src/protocol/canonical.js';
import { environment, addSite, addDevice, envelope, subscribe, lease, ack, NOW } from './support.js';

test('read-only operations require no snapshot and create no audit events', (t) => {
  const { ledger, path } = environment(t);
  assert.equal(existsSync(path), false);
  assert.deepEqual(ledger.sites(), []);
  assert.equal(ledger.status().audit.count, 0);
  assert.equal(existsSync(path), false);
  addSite(ledger, 'east');
  const saved = readFileSync(path, 'utf8');
  ledger.sites();
  ledger.status();
  ledger.audit();
  assert.equal(readFileSync(path, 'utf8'), saved);
});

test('exclusive writer keeps another transaction from replacing committed data', (t) => {
  const { ledger, path } = environment(t);
  addSite(ledger, 'east');
  const store = new Store(path);
  const owner = store.lock();
  try {
    assert.throws(() => addSite(ledger, 'west'), { code: 'BUSY' });
    assert.deepEqual(ledger.sites().map((site) => site.id), ['east']);
    assert.throws(() => store.recoverLock(), { code: 'BUSY' });
    const child = spawnSync(process.execPath, [
      'src/cli.js', '--state', path, 'register-site', '-',
    ], { input: JSON.stringify({ id: 'west' }), encoding: 'utf8' });
    assert.equal(child.status, 1);
    assert.equal(JSON.parse(child.stderr).code, 'BUSY');
  } finally {
    store.unlock(owner);
  }
  addSite(ledger, 'west');
  assert.equal(ledger.status().audit.count, 2);
});

test('an exited writer leaves a recoverable lock while committed records remain readable', (t) => {
  const { ledger, path, reopen } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor');
  ledger.ingest(envelope(device, 1));
  const child = spawnSync(process.execPath, [
    '--input-type=module', '-e',
    "import { Store } from './src/storage/store.js'; new Store(process.argv[1]).lock();",
    path,
  ], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(existsSync(path + '.lock'), true);
  assert.equal(reopen().record(device.id, 1).status, 'released');
  assert.throws(() => ledger.ingest(envelope(device, 2)), { code: 'BUSY' });
  const recovered = ledger.recoverLock();
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.transactions, 3);
  assert.equal(existsSync(path + '.lock'), false);
  assert.equal(reopen().ingest(envelope(device, 2)).status, 'released');
});

test('corrupt snapshots fail closed and are retained for investigation', (t) => {
  const { ledger, path } = environment(t);
  addSite(ledger, 'east');
  const wrapper = JSON.parse(readFileSync(path, 'utf8'));
  wrapper.state.sites.east.active = false;
  writeFileSync(path, JSON.stringify(wrapper));
  assert.throws(() => ledger.sites(), { code: 'INTEGRITY_FAILURE' });
  assert.throws(() => addSite(ledger, 'west'), { code: 'INTEGRITY_FAILURE' });
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).state.sites.east.active, false);
  assert.equal(existsSync(path + '.lock'), false);
});

test('inconsistent release and receipt links are detected when loading persisted state', (t) => {
  const { ledger, path } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor');
  subscribe(ledger, 'client', ['east']);
  ledger.ingest(envelope(device, 1));
  ack(ledger, 'client', lease(ledger, 'client'));
  const original = JSON.parse(readFileSync(path, 'utf8'));
  const corrupted = structuredClone(original);
  corrupted.state.subscriptions.client.cursor = 0;
  corrupted.checksum = digest(corrupted.state);
  writeFileSync(path, JSON.stringify(corrupted));
  assert.throws(() => ledger.status(), { code: 'INTEGRITY_FAILURE' });
  const wrongIndex = structuredClone(original);
  wrongIndex.state.released[0].sequence = 2;
  wrongIndex.checksum = digest(wrongIndex.state);
  writeFileSync(path, JSON.stringify(wrongIndex));
  assert.throws(() => ledger.status(), { code: 'INTEGRITY_FAILURE' });
});

test('audit history binds committed operations with sequential digests', (t) => {
  const { ledger, path, advance } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor');
  const signed = envelope(device, 1);
  const accepted = ledger.ingest(signed);
  const history = ledger.audit();
  assert.deepEqual(history.map((event) => event.sequence), [1, 2, 3]);
  assert.equal(history[2].requestDigest, digest(signed));
  assert.equal(history[2].resultDigest, digest(accepted));
  assert.equal(history[2].previous, history[1].hash);
  assert.equal(history[2].time, NOW);
  assert.equal(ledger.status().audit.head, history[2].hash);
  assert.equal(ledger.audit({ after: 2, action: 'ingest' }).length, 1);
  advance(-1);
  assert.throws(() => ledger.ingest(envelope(device, 2)), { code: 'INTEGRITY_FAILURE' });
  assert.equal(ledger.progress(device.id).through, 1);
  const wrapper = JSON.parse(readFileSync(path, 'utf8'));
  wrapper.state.audit[1].action = 'changed';
  wrapper.checksum = digest(wrapper.state);
  writeFileSync(path, JSON.stringify(wrapper));
  assert.throws(() => ledger.audit(), { code: 'INTEGRITY_FAILURE' });
});

test('cli accepts local JSON through stdin and reports observable business outcomes', (t) => {
  const { path, ledger } = environment(t);
  const created = spawnSync(process.execPath, [
    'src/cli.js', '--state', path, 'register-site', '-',
  ], {
    input: JSON.stringify({
      id: 'north',
      label: 'North plant',
      rules: {
        maxAgeMs: 1000, maxFutureMs: 100, maxPending: 1, maxGap: 2,
        metrics: [{ metric: 'temp', unit: 'celsius', minimum: 0, maximum: 100 }],
      },
    }),
    encoding: 'utf8',
  });
  assert.equal(created.status, 0, created.stderr);
  assert.equal(JSON.parse(created.stdout).id, 'north');
  assert.equal(ledger.sites()[0].id, 'north');
  const invalid = spawnSync(process.execPath, [
    'src/cli.js', '--state', path, 'ingest', '-',
  ], { input: '{', encoding: 'utf8' });
  assert.equal(invalid.status, 1);
  assert.equal(JSON.parse(invalid.stderr).code, 'INVALID_INPUT');
  assert.equal(ledger.audit().length, 1);
});
