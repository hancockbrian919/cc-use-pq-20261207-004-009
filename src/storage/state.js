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

function verifyDelivery(state) {
  for (const [key, subscription] of Object.entries(state.subscriptions)) {
    integrity(subscription.id === key && subscription.sites.every((id) => Object.hasOwn(state.sites, id)),
      'subscription identity mismatch');
    let cursor = 0;
    for (const receipt of subscription.receipts) {
      const lease = state.leases[receipt.leaseId];
      integrity(lease?.status === 'acknowledged' && lease.subscription === subscription.id
        && digest(lease.receipt) === digest(receipt), 'receipt lease mismatch');
      integrity(receipt.previousCursor === cursor && receipt.cursor > cursor, 'receipt cursor mismatch');
      cursor = receipt.cursor;
    }
    integrity(subscription.cursor === cursor && cursor <= state.released.length, 'subscription cursor mismatch');
    if (subscription.activeLease !== null) {
      const lease = state.leases[subscription.activeLease];
      integrity(subscription.active && lease?.subscription === key && lease.status === 'active'
        && lease.from === cursor && lease.revision === subscription.revision, 'active lease mismatch');
    }
  }
  for (const [key, lease] of Object.entries(state.leases)) {
    const subscription = state.subscriptions[lease.subscription];
    integrity(lease.id === key && subscription, 'lease identity mismatch');
    integrity(lease.through > lease.from && lease.items.length > 0 && lease.manifest === digest(lease.items),
      'lease manifest mismatch');
    let previous = lease.from;
    for (const item of lease.items) {
      const record = state.streams[item.device]?.records[item.sequence];
      integrity(record && record.id === item.recordId && record.site === item.site
        && record.digest === item.digest && record.releaseIndex === item.releaseIndex
        && record.status === 'released', 'lease record mismatch');
      integrity(item.releaseIndex > previous, 'lease order mismatch');
      previous = item.releaseIndex;
    }
    integrity(previous === lease.through, 'lease boundary mismatch');
    if (lease.status === 'active') {
      integrity(subscription.activeLease === key, 'active lease is unreferenced');
    } else if (lease.status === 'acknowledged') {
      integrity(subscription.receipts.some((receipt) => receipt.leaseId === key), 'acknowledged lease missing receipt');
    } else {
      integrity(lease.status === 'cancelled', 'unknown lease status');
    }
  }
}

export function verifyState(state) {
  integrity(state && state.version === 1, 'unsupported state format');
  verifyTrust(state);
  verifyInbox(state);
  verifyDelivery(state);
  verifyAudit(state);
  return state;
}
