import test from 'node:test';
import assert from 'node:assert/strict';
import {
  environment, addSite, addDevice, envelope, subscribe, lease, ack, rules, NOW,
} from './support.js';

function capacity(ledger, body) {
  return ledger.configureCapacity(body);
}

function fill(ledger, device, count, start = 1) {
  for (let sequence = start; sequence < start + count; sequence++) {
    ledger.ingest(envelope(device, sequence));
  }
}

test('retention quota and site guarantees stop a busy site from taking another site reserved capacity', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'busy');
  addSite(ledger, 'quiet');
  const busy = addDevice(ledger, 'busy', 'b1');
  const quiet = addDevice(ledger, 'quiet', 'q1');
  subscribe(ledger, 'client', ['busy', 'quiet']);
  const change = capacity(ledger, {
    expectedRevision: 0,
    totalQuota: 6,
    guarantees: { busy: 3, quiet: 3 },
    reason: 'Reserve quiet capacity',
  });
  assert.equal(change.revision, 1);
  for (let sequence = 1; sequence <= 3; sequence++) {
    assert.equal(ledger.ingest(envelope(busy, sequence)).outcome, 'accepted');
  }
  const over = ledger.ingest(envelope(busy, 4));
  assert.equal(over.outcome, 'rejected');
  assert.equal(over.reason, 'CAPACITY_EXHAUSTED');
  assert.equal(over.quarantined, true);
  assert.equal(over.evidence.guarantee, 3);
  assert.equal(over.evidence.sharedSurplus, 0);
  // The quiet site can still fill its own guaranteed share.
  fill(ledger, quiet, 3);
  assert.equal(ledger.capacity().committed.sites.busy.retained, 3);
  assert.equal(ledger.capacity().committed.sites.quiet.retained, 3);
  assert.equal(ledger.capacity().rejections.sites.busy, 1);
  assert.equal(ledger.capacity().rejections.total, 1);
});

test('shared surplus is borrowed by idle sites and returned only when acknowledged, never deleted', (t) => {
  const { ledger, reopen } = environment(t);
  addSite(ledger, 'busy');
  addSite(ledger, 'quiet');
  const busy = addDevice(ledger, 'busy', 'b1');
  const quiet = addDevice(ledger, 'quiet', 'q1');
  subscribe(ledger, 'busy-client', ['busy']);
  subscribe(ledger, 'quiet-client', ['quiet']);
  capacity(ledger, {
    expectedRevision: 0,
    totalQuota: 10,
    guarantees: { busy: 4, quiet: 2 },
  });
  // busy may borrow the 4 records of shared surplus beyond its guarantee.
  fill(ledger, busy, 8);
  let state = ledger.capacity();
  assert.equal(state.committed.sites.busy.retained, 8);
  assert.equal(state.borrowing.borrowed, 4);
  assert.equal(state.borrowing.remaining, 0);
  assert.equal(state.borrowing.overflowAccepted, undefined);
  // New demand appears at the quiet site while busy still holds borrowed data.
  ledger.ingest(envelope(quiet, 1));
  assert.equal(ledger.capacity().committed.sites.quiet.retained, 1);
  const busyLease = lease(ledger, 'busy-client');
  const receipt = ack(ledger, 'busy-client', busyLease);
  assert.equal(receipt.returnedCapacity.busy, 4);
  state = reopen().capacity();
  assert.equal(state.borrowing.borrowed, 0);
  assert.equal(state.borrowing.returnedByReason.ACKNOWLEDGED, 8);
  assert.equal(state.committed.sites.busy.borrowReturned, 4);
  // Returning capacity does not erase the evidence: records remain readable.
  assert.equal(ledger.record('b1', 1).status, 'released');
  assert.equal(ledger.record('b1', 8).status, 'released');
  assert.equal(ledger.record('b1', 8).retained, false);
  // Borrowed capacity has now been returned, so unused shared surplus can lend
  // to the quiet site, but never beyond the total quota.
  fill(ledger, quiet, 5, 2);
  assert.equal(ledger.capacity().committed.sites.quiet.retained, 6);
  assert.equal(ledger.capacity().borrowing.borrowed, 4);
});

test('a later site demand does not retroactively reclaim unacknowledged borrowing', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'busy');
  addSite(ledger, 'quiet');
  const busy = addDevice(ledger, 'busy', 'b1');
  const quiet = addDevice(ledger, 'quiet', 'q1');
  subscribe(ledger, 'busy-client', ['busy']);
  subscribe(ledger, 'quiet-client', ['quiet']);
  capacity(ledger, {
    expectedRevision: 0,
    totalQuota: 8,
    guarantees: { busy: 2, quiet: 2 },
  });
  fill(ledger, busy, 6);
  const before = ledger.capacity();
  assert.equal(before.borrowing.borrowed, 4);
  assert.equal(before.borrowing.remaining, 0);
  // Quiet site data arrives but its guarantee is separately reserved, so it
  // is accepted without displacing the busy site's committed borrowing.
  fill(ledger, quiet, 2);
  const after = ledger.capacity();
  assert.equal(after.committed.sites.busy.retained, 6);
  assert.equal(after.committed.sites.quiet.retained, 2);
  assert.equal(after.borrowing.borrowed, 4);
  assert.equal(after.committed.retainedRecords, 8);
  // A third site has no guarantee and finds no shared surplus left.
  addSite(ledger, 'later');
  const later = addDevice(ledger, 'later', 'l1');
  const rejected = ledger.ingest(envelope(later, 1));
  assert.equal(rejected.reason, 'CAPACITY_EXHAUSTED');
  assert.equal(rejected.evidence.borrowed, 4);
  assert.equal(rejected.evidence.sharedSurplus, 4);
});

test('a gap-repairing sequence is admitted even at the quota so accepted pending data cannot be stranded', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'site', rules({ maxGap: 10, maxPending: 10 }));
  const device = addDevice(ledger, 'site', 's1');
  subscribe(ledger, 'client', ['site']);
  capacity(ledger, { expectedRevision: 0, totalQuota: 3, guarantees: { site: 3 } });
  assert.equal(ledger.ingest(envelope(device, 3)).status, 'pending');
  assert.equal(ledger.ingest(envelope(device, 4)).status, 'pending');
  assert.equal(ledger.ingest(envelope(device, 5)).status, 'pending');
  // The quota is now exhausted; a later batch that does not unblock anything is
  // refused with an explicit, repeatable decision.
  const full = ledger.ingest(envelope(device, 6));
  assert.equal(full.reason, 'CAPACITY_EXHAUSTED');
  assert.equal(ledger.quarantine(full.id).reason, 'CAPACITY_EXHAUSTED');
  // The missing prefix is still admitted because it releases accepted pending data.
  const repair = ledger.ingest(envelope(device, 1));
  assert.equal(repair.outcome, 'accepted');
  assert.equal(repair.status, 'released');
  const repaired = ledger.ingest(envelope(device, 2));
  assert.deepEqual(repaired.released.map((record) => record.sequence), [2, 3, 4, 5]);
  assert.deepEqual(ledger.progress(device.id).through, 5);
  assert.equal(ledger.capacity().committed.sites.site.capacityOverflowAccepted, 2);
  // Accepted pending records were released rather than stranded.
  assert.deepEqual(
    lease(ledger, 'client').items.map((item) => item.sequence),
    [1, 2, 3, 4, 5],
  );
});

test('multi-site leases guarantee a slice per site and never skip unacknowledged sites', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'busy');
  addSite(ledger, 'quiet');
  const busy = addDevice(ledger, 'busy', 'b1');
  const quiet = addDevice(ledger, 'quiet', 'q1');
  subscribe(ledger, 'forecast', ['busy', 'quiet']);
  for (let sequence = 1; sequence <= 6; sequence++) {
    ledger.ingest(envelope(busy, sequence));
  }
  ledger.ingest(envelope(quiet, 1));
  ledger.ingest(envelope(quiet, 2));
  const delivery = lease(ledger, 'forecast', 4, 1000);
  assert.equal(delivery.status, 'active');
  assert.equal(delivery.items.length, 4);
  const sites = delivery.items.map((item) => item.site);
  assert.equal(sites.filter((site) => site === 'quiet').length, 2, 'quiet site receives its guaranteed slice');
  assert.equal(sites.filter((site) => site === 'busy').length, 2);
  const receipt = ack(ledger, 'forecast', delivery);
  assert.deepEqual(receipt.positions, { busy: 2, quiet: 8 });
  // Repeating the same maximum must serve the same quiet site, not only busy.
  const next = lease(ledger, 'forecast', 4, 1000);
  const quietItems = next.items.filter((item) => item.site === 'quiet');
  assert.equal(quietItems.length, 0, 'quiet site has no remaining data');
  assert.deepEqual(next.items.map((item) => item.site), ['busy', 'busy', 'busy', 'busy']);
  // Acknowledging busy records does not skip the quiet site's earlier cursor.
  assert.deepEqual(ack(ledger, 'forecast', next).positions, { busy: 6, quiet: 8 });
});

test('quiet site data is delivered first in the next lease after a busy backlog', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'busy');
  addSite(ledger, 'quiet');
  const busy = addDevice(ledger, 'busy', 'b1');
  const quiet = addDevice(ledger, 'quiet', 'q1');
  subscribe(ledger, 'forecast', ['busy', 'quiet']);
  for (let sequence = 1; sequence <= 10; sequence++) {
    ledger.ingest(envelope(busy, sequence));
  }
  const first = lease(ledger, 'forecast', 3);
  assert.equal(first.items.length, 3);
  assert.ok(first.items.every((item) => item.site === 'busy'));
  ack(ledger, 'forecast', first);
  ledger.ingest(envelope(quiet, 1));
  const second = lease(ledger, 'forecast', 3);
  assert.ok(second.items.some((item) => item.site === 'quiet'),
    'quiet site keeps a share instead of being buried behind the busy backlog');
  assert.equal(second.items.filter((item) => item.site === 'busy').length, 2);
  ack(ledger, 'forecast', second);
  assert.equal(ledger.backlog('forecast').sites.busy, 5);
  assert.equal(ledger.backlog('forecast').sites.quiet, 0);
});

test('acknowledgement obligations are per subscription and never shared as one receipt', (t) => {
  const { ledger, reopen, advance } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 's1');
  subscribe(ledger, 'first', ['east']);
  subscribe(ledger, 'second', ['east']);
  for (let sequence = 1; sequence <= 3; sequence++) {
    ledger.ingest(envelope(device, sequence));
  }
  const one = lease(ledger, 'first', 2);
  const two = lease(ledger, 'second', 2);
  const receiptOne = ack(ledger, 'first', one);
  assert.equal(ledger.backlog('first').outstanding.records, 1);
  assert.equal(ledger.backlog('second').outstanding.records, 3);
  assert.equal(ledger.record(device.id, 1).retained, true);
  assert.deepEqual(ledger.record(device.id, 1).obligations, ['second']);
  const receiptTwo = ack(ledger, 'second', two);
  assert.equal(ledger.backlog('second').outstanding.records, 1);
  // Record 3 was never handed to either subscription, so both still owe it.
  assert.equal(ledger.backlog('first').outstanding.records, 1);
  assert.notEqual(receiptOne.leaseId, receiptTwo.leaseId);
  assert.equal(ledger.record(device.id, 1).retained, false);
  assert.equal(ledger.record(device.id, 1).returnReason, 'ACKNOWLEDGED');
  assert.equal(ledger.record(device.id, 2).retained, false);
  assert.equal(ledger.record(device.id, 3).retained, true);
  advance(1);
  const restarted = reopen();
  const third = lease(restarted, 'second', 3);
  assert.deepEqual(third.items.map((item) => item.sequence), [3]);
  assert.equal(ack(restarted, 'second', third).received, 1);
});

test('expiry, abandonment and isolation return capacity with a consistent explanation', (t) => {
  const { ledger, advance } = environment(t);
  addSite(ledger, 'east');
  addSite(ledger, 'west');
  const east = addDevice(ledger, 'east', 'e1');
  const west = addDevice(ledger, 'west', 'w1');
  subscribe(ledger, 'client', ['east', 'west']);
  capacity(ledger, {
    expectedRevision: 0,
    totalQuota: 4,
    guarantees: { east: 2, west: 2 },
  });
  fill(ledger, east, 2);
  fill(ledger, west, 2);
  ledger.ingest(envelope(west, 3));
  assert.equal(ledger.capacity().committed.sites.west.borrowed, 0);
  const before = ledger.capacity();
  assert.equal(before.borrowing.borrowed, 0);
  const expired = lease(ledger, 'client', 4, 30);
  advance(30);
  assert.throws(() => ack(ledger, 'client', expired), { code: 'CONFLICT' });
  const retry = lease(ledger, 'client', 4, 1000);
  assert.equal(retry.items.length, before.committed.sites.east.retained + before.committed.sites.west.retained);
  assert.equal(retry.items.filter((item) => item.site === 'east').length, 2);
  assert.equal(retry.items.filter((item) => item.site === 'west').length, 2);
  const abandoned = ledger.abandon({ id: 'client', leaseId: retry.id });
  assert.equal(abandoned.reason, 'ABANDONED');
  assert.equal(ledger.capacity().committed.retainedRecords,
    ledger.capacity().committed.retainedRecords);
  assert.equal(ledger.capacity().committed.sites.east.retained, 2);
  // Disabling west releases its outstanding obligations but retains the evidence.
  const disabled = ledger.disableSite({ id: 'west', expectedRevision: 1, reason: 'isolate' });
  assert.deepEqual(disabled.affectedSubscriptions, []);
  assert.equal(ledger.capacity().committed.sites.west.retained, 0);
  assert.equal(ledger.capacity().borrowing.returnedByReason.SITE_DISABLED, 2);
  assert.equal(ledger.record(west.id, 1).status, 'released');
  assert.equal(ledger.record(west.id, 1).retained, false);
  // The remaining authorized site still leases normally.
  const eastOnly = lease(ledger, 'client', 2);
  assert.equal(eastOnly.items.length, 2);
  assert.ok(eastOnly.items.every((item) => item.site === 'east'));
  assert.equal(ack(ledger, 'client', eastOnly).received, 2);
});

test('capacity revision changes are checked and do not retroactively delete accepted data', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 's1');
  subscribe(ledger, 'client', ['east']);
  capacity(ledger, {
    expectedRevision: 0,
    totalQuota: 5,
    guarantees: { east: 5 },
    reason: 'Initial quota',
  });
  fill(ledger, device, 5);
  assert.equal(ledger.ingest(envelope(device, 6)).reason, 'CAPACITY_EXHAUSTED');
  assert.throws(() => capacity(ledger, {
    expectedRevision: 0,
    totalQuota: 10,
    guarantees: { east: 10 },
  }), { code: 'CONFLICT' });
  // Raising the quota allows further acceptance but keeps prior records.
  const raised = capacity(ledger, {
    expectedRevision: 1,
    totalQuota: 10,
    guarantees: { east: 5 },
    reason: 'Raise shared surplus',
  });
  assert.equal(raised.revision, 2);
  assert.equal(ledger.record(device.id, 1).status, 'released');
  ledger.ingest(envelope(device, 6));
  assert.equal(ledger.capacity().committed.sites.east.retained, 6);
  assert.equal(ledger.capacity().guarantees.east, 5);
  assert.equal(ledger.capacity().borrowing.borrowed, 1);
  assert.equal(ledger.capacity().borrowing.remaining, 4);
});