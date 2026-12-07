import test from 'node:test';
import assert from 'node:assert/strict';
import { environment, addSite, addDevice, envelope, subscribe, lease, ack, NOW } from './support.js';

test('release order belongs to the ledger while subscriptions see only their authorized site', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'east');
  addSite(ledger, 'west');
  const east = addDevice(ledger, 'east', 'e1');
  const west = addDevice(ledger, 'west', 'w1');
  subscribe(ledger, 'east-client', ['east']);
  subscribe(ledger, 'all-client', ['west', 'east']);
  ledger.ingest(envelope(west, 1));
  ledger.ingest(envelope(east, 1));
  ledger.ingest(envelope(west, 2));
  ledger.ingest(envelope(east, 2));
  const delivery = lease(ledger, 'east-client');
  assert.deepEqual(delivery.items.map((item) => item.releaseIndex), [2, 4]);
  assert.deepEqual(delivery.payload.map((item) => item.envelope.body.site), ['east', 'east']);
  assert.equal(ack(ledger, 'east-client', delivery).cursor, 4);
  assert.equal(lease(ledger, 'east-client').status, 'empty');
  assert.equal(ledger.backlog('all-client').total, 4);
  const all = lease(ledger, 'all-client');
  assert.deepEqual(all.items.map((item) => item.releaseIndex), [1, 2, 3, 4]);
});

test('a lease is retained on retry and acknowledgement is idempotent across restart', (t) => {
  const { ledger, reopen, advance } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor');
  subscribe(ledger, 'client', ['east']);
  ledger.ingest(envelope(device, 1));
  ledger.ingest(envelope(device, 2));
  const first = lease(ledger, 'client', 1);
  ledger.ingest(envelope(device, 3));
  advance(100);
  const second = lease(reopen(), 'client', 3, 2000);
  assert.deepEqual(second, first);
  const receipt = ack(ledger, 'client', first);
  assert.equal(receipt.acknowledgedAt, NOW + 100);
  advance(100);
  assert.deepEqual(ack(reopen(), 'client', second), receipt);
  assert.equal(ledger.subscription('client').receipts.length, 1);
  const next = lease(ledger, 'client');
  assert.deepEqual(next.items.map((item) => item.sequence), [2, 3]);
});

test('acknowledgements are bound to a subscription and exact lease manifest', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor');
  subscribe(ledger, 'client1', ['east']);
  subscribe(ledger, 'client2', ['east']);
  ledger.ingest(envelope(device, 1));
  const delivery = lease(ledger, 'client1');
  assert.throws(() => ack(ledger, 'client2', delivery), { code: 'FORBIDDEN' });
  assert.throws(() => ledger.ack({
    id: 'client1', leaseId: delivery.id, manifest: 'incorrect',
  }), { code: 'CONFLICT' });
  assert.equal(ledger.subscription('client1').cursor, 0);
  assert.equal(ledger.subscription('client2').cursor, 0);
  assert.equal(ledger.history('client1')[0].status, 'active');
  assert.equal(ack(ledger, 'client1', delivery).cursor, 1);
});

test('expiry and abandonment preserve unacknowledged records for new leases', (t) => {
  const { ledger, reopen, advance } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor');
  subscribe(ledger, 'client', ['east']);
  ledger.ingest(envelope(device, 1));
  ledger.ingest(envelope(device, 2));
  const first = lease(ledger, 'client', 1, 30);
  advance(30);
  assert.throws(() => ack(ledger, 'client', first), { code: 'CONFLICT' });
  const second = lease(reopen(), 'client', 2);
  assert.notEqual(second.id, first.id);
  assert.equal(ledger.history('client')[0].reason, 'LEASE_EXPIRED');
  assert.deepEqual(second.items.map((item) => item.sequence), [1, 2]);
  const abandoned = ledger.abandon({ id: 'client', leaseId: second.id });
  assert.equal(abandoned.reason, 'ABANDONED');
  assert.deepEqual(ledger.abandon({ id: 'client', leaseId: second.id }), abandoned);
  assert.equal(ledger.subscription('client').cursor, 0);
  const third = lease(ledger, 'client');
  assert.deepEqual(third.items, second.items);
  assert.equal(ack(ledger, 'client', third).received, 2);
});

test('scope narrowing invalidates the old lease and does not lose unacknowledged allowed records', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'east');
  addSite(ledger, 'west');
  const east = addDevice(ledger, 'east', 'e1');
  const west = addDevice(ledger, 'west', 'w1');
  subscribe(ledger, 'client', ['east', 'west']);
  ledger.ingest(envelope(east, 1));
  const initial = lease(ledger, 'client');
  ack(ledger, 'client', initial);
  ledger.ingest(envelope(west, 1));
  ledger.ingest(envelope(east, 2));
  const old = lease(ledger, 'client');
  const change = ledger.changeScope({ id: 'client', expectedRevision: 1, sites: ['east'] });
  assert.equal(change.revision, 2);
  assert.equal(change.cursor, initial.through);
  assert.throws(() => ack(ledger, 'client', old), { code: 'CONFLICT' });
  assert.equal(ledger.history('client').at(-1).reason, 'SCOPE_CHANGED');
  assert.throws(() => ledger.changeScope({ id: 'client', expectedRevision: 2, sites: ['east', 'west'] }),
    { code: 'CONFLICT' });
  const next = lease(ledger, 'client');
  assert.deepEqual(next.items.map((item) => item.sequence), [2]);
  assert.equal(next.payload[0].site, 'east');
  assert.equal(ack(ledger, 'client', next).cursor, 3);
  assert.equal(ledger.backlog('client').total, 0);
  assert.deepEqual(ack(ledger, 'client', initial), initial.receipt ?? ledger.subscription('client').receipts[0]);
});

test('site disable invalidates only leases containing disabled data and persists the safe remainder', (t) => {
  const { ledger, reopen } = environment(t);
  addSite(ledger, 'east');
  addSite(ledger, 'west');
  const east = addDevice(ledger, 'east', 'e1');
  const west = addDevice(ledger, 'west', 'w1');
  subscribe(ledger, 'all', ['east', 'west']);
  subscribe(ledger, 'east-only', ['east']);
  ledger.ingest(envelope(west, 1));
  ledger.ingest(envelope(east, 1));
  const contaminated = lease(ledger, 'all');
  const unaffected = lease(ledger, 'east-only');
  const disable = ledger.disableSite({ id: 'west', expectedRevision: 1, reason: 'Isolate west' });
  assert.deepEqual(disable.affectedSubscriptions, ['all']);
  const restarted = reopen();
  assert.equal(restarted.ingest(envelope(west, 2)).reason, 'SITE_DISABLED');
  assert.equal(restarted.record(west.id, 1).status, 'released');
  assert.throws(() => ack(restarted, 'all', contaminated), { code: 'CONFLICT' });
  assert.equal(restarted.history('all')[0].reason, 'SITE_DISABLED');
  assert.deepEqual(lease(restarted, 'east-only'), unaffected);
  const safe = lease(restarted, 'all');
  assert.deepEqual(safe.items.map((item) => item.site), ['east']);
  assert.equal(ack(restarted, 'all', safe).cursor, 2);
  assert.equal(ack(restarted, 'east-only', unaffected).cursor, 2);
  assert.equal(restarted.backlog('all').total, 0);
});

test('deactivated subscriptions reject new lease and retain valid past receipts', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor');
  subscribe(ledger, 'client', ['east']);
  ledger.ingest(envelope(device, 1));
  const first = lease(ledger, 'client');
  const receipt = ack(ledger, 'client', first);
  ledger.ingest(envelope(device, 2));
  const second = lease(ledger, 'client');
  ledger.deactivateSubscription({ id: 'client', expectedRevision: 1, reason: 'Subscription ends' });
  assert.throws(() => lease(ledger, 'client'), { code: 'CONFLICT' });
  assert.throws(() => ack(ledger, 'client', second), { code: 'CONFLICT' });
  assert.equal(ledger.backlog('client').total, 0);
  assert.deepEqual(ack(ledger, 'client', first), receipt);
  assert.equal(ledger.history('client').at(-1).reason, 'SUBSCRIPTION_DISABLED');
});
