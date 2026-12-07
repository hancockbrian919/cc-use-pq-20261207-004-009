import { digest } from '../protocol/canonical.js';
import { requireCondition } from '../protocol/validation.js';

export function initialState() {
  return {
    version: 1,
    sites: {},
    devices: {},
    streams: {},
    released: [],
    attempts: [],
    quarantine: {},
    subscriptions: {},
    leases: {},
    nextAttempt: 1,
    nextRecord: 1,
    nextRelease: 1,
    capacity: {
      revision: 0,
      totalQuota: 0,
      guarantees: {},
      changedAt: null,
      changes: [],
    },
    capacityUsage: {
      bySite: {},
      pendingBySite: {},
      obligations: 0,
      returned: 0,
      returnedByReason: {},
      borrowReturnedBySite: {},
      borrowedBySite: {},
      rejectedBySite: {},
    },
    audit: [],
  };
}

function integrity(condition, message) {
  requireCondition(condition, 'INTEGRITY_FAILURE', message);
}

export function auditEvent(state, { action, input, result, now }) {
  const previous = state.audit.at(-1);
  integrity(!previous || now >= previous.time, 'transaction time precedes previous transaction');
  const event = {
    sequence: state.audit.length + 1,
    time: now,
    action,
    requestDigest: digest(input),
    resultDigest: digest(result),
    previous: previous?.hash ?? null,
  };
  event.hash = digest(event);
  state.audit.push(event);
  return event;
}

function verifyAudit(state) {
  let previous = null;
  let time = 0;
  for (const [index, entry] of state.audit.entries()) {
    const { hash, ...body } = entry;
    integrity(entry.sequence === index + 1, 'audit sequence mismatch');
    integrity(entry.previous === previous && digest(body) === hash, 'audit chain mismatch');
    integrity(entry.time >= time, 'audit time is not monotonic');
    previous = hash;
    time = entry.time;
  }
}

function verifyTrust(state) {
  for (const [id, site] of Object.entries(state.sites)) {
    integrity(site.id === id && Number.isSafeInteger(site.revision), 'site identity mismatch');
  }
  for (const [id, device] of Object.entries(state.devices)) {
    integrity(device.id === id && Object.hasOwn(state.sites, device.site), 'device identity mismatch');
    integrity(device.keyFingerprint === digest(device.publicKey), 'device key fingerprint mismatch');
  }
}

function verifyInbox(state) {
  const ids = new Set();
  const indexes = new Set();
  let highestRecord = 0;
  for (const [id, stream] of Object.entries(state.streams)) {
    integrity(stream.device === id && Object.hasOwn(state.devices, id), 'invalid stream device');
    integrity(Number.isSafeInteger(stream.through) && stream.through >= 0, 'stream invalid watermark');
    const records = Object.values(stream.records).sort((a, b) => a.sequence - b.sequence);
    let through = 0;
    let pending = 0;
    let previousCapture = null;
    for (const record of records) {
      integrity(record.id > 0 && !ids.has(record.id), 'duplicate record identity');
      ids.add(record.id);
      highestRecord = Math.max(highestRecord, record.id);
      integrity(record.device === id && record.site === state.devices[id].site, 'record ownership mismatch');
      integrity(stream.records[record.sequence] === record, 'record sequence mismatch');
      integrity(record.digest === digest(record.envelope), 'record digest mismatch');
      integrity(previousCapture === null || previousCapture <= record.capturedAt, 'capture order mismatch');
      previousCapture = record.capturedAt;
      if (record.status === 'released') {
        through++;
        integrity(record.sequence === through, 'released stream is not contiguous');
        const reference = state.released[record.releaseIndex - 1];
        integrity(reference && reference.device === id && reference.sequence === record.sequence, 'release reference mismatch');
        integrity(!indexes.has(record.releaseIndex), 'duplicate release index');
        indexes.add(record.releaseIndex);
      } else {
        pending++;
        integrity(record.status === 'pending' && record.releaseIndex === null && record.releasedAt === null,
          'invalid pending record');
        integrity(record.sequence > stream.through + 1, 'contiguous record unexpectedly pending');
      }
    }
    integrity(through === stream.through && pending === stream.pending, 'stream count mismatch');
    const tail = stream.records[stream.through];
    integrity(stream.lastCapturedAt === (tail?.capturedAt ?? null), 'stream last capture mismatch');
  }
  integrity(highestRecord + 1 === state.nextRecord && ids.size === highestRecord, 'record counter mismatch');
  integrity(indexes.size === state.released.length && state.nextRelease === state.released.length + 1,
    'release counter mismatch');

  let attemptId = 1;
  for (const attempt of state.attempts) {
    integrity(attempt.id === attemptId++, 'attempt sequence mismatch');
    if (attempt.recordId !== undefined) {
      const record = state.streams[attempt.summary.device]?.records[attempt.summary.sequence];
      integrity(record?.id === attempt.recordId && record.digest === attempt.summary.digest, 'attempt record mismatch');
    }
    if (attempt.quarantined) {
      const item = state.quarantine[attempt.id];
      integrity(item && item.attemptId === attempt.id && digest(item.envelope) === attempt.summary.digest,
        'quarantine reference mismatch');
    }
  }
  integrity(attemptId === state.nextAttempt, 'attempt counter mismatch');
  for (const key of Object.keys(state.quarantine)) {
    const attempt = state.attempts[Number(key) - 1];
    integrity(attempt?.quarantined, 'orphaned quarantine record');
  }
}

function verifyCapacity(state) {
  const capacity = state.capacity;
  integrity(capacity && Number.isSafeInteger(capacity.revision) && capacity.revision >= 0
    && Array.isArray(capacity.changes), 'invalid capacity configuration');
  integrity(capacity.changes.length === capacity.revision, 'capacity revision mismatch');
  if (capacity.revision > 0) {
    const guaranteed = Object.values(capacity.guarantees).reduce((sum, value) => sum + value, 0);
    integrity(Number.isSafeInteger(capacity.totalQuota) && Number.isSafeInteger(guaranteed)
      && guaranteed <= capacity.totalQuota, 'capacity guarantees exceed quota');
  }
  const usage = state.capacityUsage;
  integrity(usage && typeof usage === 'object' && usage.bySite
    && typeof usage.bySite === 'object' && usage.pendingBySite
    && Number.isSafeInteger(usage.obligations) && usage.obligations >= 0
    && Number.isSafeInteger(usage.returned) && usage.returned >= 0, 'invalid capacity usage');
  const retained = {};
  const pending = {};
  let obligations = 0;
  for (const stream of Object.values(state.streams)) {
    for (const record of Object.values(stream.records)) {
      integrity(Array.isArray(record.obligations), 'record obligations missing');
      if (!record.retained) {
        integrity(record.obligations.length === 0, 'returned record still owes delivery');
        continue;
      }
      retained[record.site] = (retained[record.site] ?? 0) + 1;
      if (record.status === 'pending') {
        pending[record.site] = (pending[record.site] ?? 0) + 1;
      }
      integrity(record.status === 'released' || record.status === 'pending', 'retained record status invalid');
      for (const id of record.obligations) {
        const subscription = state.subscriptions[id];
        integrity(subscription && subscription.active && subscription.sites.includes(record.site)
          && state.sites[record.site].active && record.status === 'released',
        'record obligation without active subscription');
        obligations++;
      }
    }
  }
  for (const site of Object.keys(state.sites)) {
    integrity((usage.bySite[site] ?? 0) === (retained[site] ?? 0), 'retained capacity count mismatch');
    integrity((usage.pendingBySite[site] ?? 0) === (pending[site] ?? 0), 'pending capacity count mismatch');
  }
  for (const site of Object.keys(usage.bySite)) {
    integrity(Object.hasOwn(state.sites, site) && usage.bySite[site] >= 0, 'capacity count for unknown site');
  }
  integrity(usage.obligations === obligations, 'outstanding obligation count mismatch');
}

function verifyDelivery(state) {
  for (const [key, subscription] of Object.entries(state.subscriptions)) {
    integrity(subscription.id === key && subscription.sites.every((id) => Object.hasOwn(state.sites, id)),
      'subscription identity mismatch');
    integrity(subscription.positions && typeof subscription.positions === 'object',
      'subscription positions missing');
    for (const [site, position] of Object.entries(subscription.positions)) {
      integrity(subscription.sites.includes(site) && Number.isSafeInteger(position) && position >= 0,
        'subscription position for unauthorized site');
    }
    const positions = {};
    const known = new Set(subscription.sites);
    for (const receipt of subscription.receipts) {
      for (const site of receipt.sites ?? Object.keys(receipt.positions ?? {})) {
        known.add(site);
      }
    }
    for (const site of known) {
      positions[site] = 0;
    }
    let cursor = 0;
    for (const receipt of subscription.receipts) {
      const lease = state.leases[receipt.leaseId];
      integrity(lease?.status === 'acknowledged' && lease.subscription === subscription.id
        && digest(lease.receipt) === digest(receipt), 'receipt lease mismatch');
      integrity(receipt.previousCursor === cursor, 'receipt cursor mismatch');
      integrity(receipt.positions && typeof receipt.positions === 'object', 'receipt positions missing');
      const scope = receipt.sites ?? Object.keys(receipt.positions);
      integrity(Array.isArray(scope) && scope.every((site) => Object.hasOwn(state.sites, site)),
        'receipt scope invalid');
      const expected = {};
      for (const site of scope) {
        expected[site] = positions[site] ?? 0;
      }
      for (const item of lease.items) {
        if (!scope.includes(item.site)) {
          continue;
        }
        integrity((lease.positionsFrom?.[item.site] ?? 0) <= item.releaseIndex, 'lease item precedes position');
        expected[item.site] = Math.max(expected[item.site], item.releaseIndex);
      }
      integrity(canonicalEqual(expected, receipt.positions), 'receipt position mismatch');
      for (const site of scope) {
        positions[site] = receipt.positions[site];
      }
      integrity(receipt.cursor === Math.max(cursor, ...Object.values(receipt.positions)),
        'receipt cursor does not match positions');
      cursor = receipt.cursor;
    }
    for (const site of subscription.sites) {
      integrity((subscription.positions[site] ?? 0) === positions[site], 'subscription position mismatch');
    }
    for (const site of Object.keys(subscription.positions)) {
      integrity(subscription.sites.includes(site), 'subscription position for unauthorized site');
    }
    integrity(subscription.cursor === cursor, 'subscription cursor does not match positions');
    if (subscription.activeLease !== null) {
      const lease = state.leases[subscription.activeLease];
      integrity(subscription.active && lease?.subscription === key && lease.status === 'active'
        && lease.revision === subscription.revision, 'active lease mismatch');
      integrity(lease.from === cursor, 'active lease origin mismatch');
      for (const site of subscription.sites) {
        integrity((subscription.positions[site] ?? 0) === (lease.positionsFrom?.[site] ?? 0),
          'active lease position mismatch');
      }
    }
  }
  for (const [key, lease] of Object.entries(state.leases)) {
    const subscription = state.subscriptions[lease.subscription];
    integrity(lease.id === key && subscription, 'lease identity mismatch');
    integrity(lease.items.length > 0 && lease.manifest === digest(lease.items),
      'lease manifest mismatch');
    let previous = -1;
    for (const item of lease.items) {
      const record = state.streams[item.device]?.records[item.sequence];
      integrity(record && record.id === item.recordId && record.site === item.site
        && record.digest === item.digest && record.releaseIndex === item.releaseIndex
        && record.status === 'released', 'lease record mismatch');
      integrity(item.releaseIndex > previous, 'lease order mismatch');
      previous = item.releaseIndex;
    }
    integrity(previous === lease.through, 'lease boundary mismatch');
    integrity(lease.positionsFrom && typeof lease.positionsFrom === 'object', 'lease positions missing');
    if (lease.status === 'active') {
      integrity(subscription.activeLease === key, 'active lease is unreferenced');
    } else if (lease.status === 'acknowledged') {
      integrity(subscription.receipts.some((receipt) => receipt.leaseId === key), 'acknowledged lease missing receipt');
    } else {
      integrity(lease.status === 'cancelled', 'unknown lease status');
    }
  }
}

function canonicalEqual(a, b) {
  if (!b || typeof b !== 'object') {
    return false;
  }
  const keys = Object.keys(b).sort();
  const expected = Object.keys(a).sort();
  if (keys.length !== expected.length || !keys.every((key, index) => key === expected[index])) {
    return false;
  }
  return expected.every((key) => Number.isSafeInteger(a[key]) && a[key] === b[key]);
}

export function verifyState(state) {
  integrity(state && state.version === 1, 'unsupported state format');
  verifyTrust(state);
  verifyInbox(state);
  verifyCapacity(state);
  verifyDelivery(state);
  verifyAudit(state);
  return state;
}
