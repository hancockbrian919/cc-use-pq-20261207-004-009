import { summarize, validateEnvelope } from '../protocol/envelope.js';
import { clone, identifier, integer, lookup, requireCondition } from '../protocol/validation.js';

export class Inbox {
  constructor(state, registry, capacity) {
    this.state = state;
    this.registry = registry;
    this.capacity = capacity;
  }

  streamFor(device) {
    if (!Object.hasOwn(this.state.streams, device)) {
      this.state.streams[device] = {
        device,
        through: 0,
        lastCapturedAt: null,
        records: {},
        pending: 0,
      };
    }
    return this.state.streams[device];
  }

  recordAttempt(summary, decision, now) {
    const entry = {
      id: this.state.nextAttempt++,
      receivedAt: now,
      summary: clone(summary),
      ...clone(decision),
    };
    this.state.attempts.push(entry);
    return clone(entry);
  }

  rejected(summary, reason, now, evidence, envelope) {
    const result = { outcome: 'rejected', reason };
    if (evidence) {
      result.evidence = evidence;
      result.quarantined = true;
    }
    const attempt = this.recordAttempt(summary, result, now);
    if (envelope && evidence) {
      this.state.quarantine[attempt.id] = {
        attemptId: attempt.id,
        envelope: clone(envelope),
        evidence: clone(evidence),
        reason,
      };
    }
    if (reason === 'CAPACITY_EXHAUSTED') {
      this.capacity.recordRejection(summary.site);
    }
    return attempt;
  }

  ingest(envelope, now) {
    validateEnvelope(envelope);
    const summary = summarize(envelope);
    const stream = this.state.streams[summary.device];
    const previous = stream && stream.records[summary.sequence];
    if (previous && previous.digest === summary.digest) {
      return this.recordAttempt(summary, {
        outcome: 'duplicate',
        recordId: previous.id,
        status: previous.status,
      }, now);
    }

    const auth = this.registry.inspect(envelope, now);
    if (!auth.allowed) {
      return this.rejected(summary, auth.reason, now, auth.evidence, envelope);
    }
    const current = this.streamFor(summary.device);
    if (previous) {
      return this.rejected(summary, 'SEQUENCE_CONFLICT', now, auth.evidence, envelope);
    }
    if (summary.sequence <= current.through) {
      return this.rejected(summary, 'SEQUENCE_ALREADY_CLOSED', now, auth.evidence, envelope);
    }
    const ahead = summary.sequence - current.through - 1;
    if (ahead > auth.rules.maxGap) {
      return this.rejected(summary, 'GAP_EXCEEDS_POLICY', now, auth.evidence, envelope);
    }
    if (ahead > 0 && current.pending >= auth.rules.maxPending) {
      return this.rejected(summary, 'PENDING_LIMIT_REACHED', now, auth.evidence, envelope);
    }

    // Compare against both accepted neighbors; arrival order must not change the capture chronology.
    const earlier = this.neighbor(current, summary.sequence, -1);
    const later = this.neighbor(current, summary.sequence, 1);
    if ((earlier && earlier.capturedAt > summary.capturedAt)
        || (later && later.capturedAt < summary.capturedAt)) {
      return this.rejected(summary, 'CAPTURE_ORDER_CONFLICT', now, auth.evidence, envelope);
    }
    // Only a sequence that actually unblocks already accepted pending data is
    // allowed past an exhausted quota; a normal stream at its cap is not.
    const admission = this.capacity.admit(summary.site, ahead === 0 && current.pending > 0);
    if (!admission.allowed) {
      return this.rejected(summary, 'CAPACITY_EXHAUSTED', now, {
        ...clone(auth.evidence),
        ...clone(admission.details),
      }, envelope);
    }
    const record = {
      ...summary,
      id: this.state.nextRecord++,
      receivedAt: now,
      envelope: clone(envelope),
      evidence: clone(auth.evidence),
      status: 'pending',
      releasedAt: null,
      releaseIndex: null,
      retained: true,
      obligations: [],
      capacityOverflow: admission.overflow,
      capacityBorrowed: admission.borrowed,
    };
    current.records[record.sequence] = record;
    current.pending++;
    this.capacity.onAccepted(record);
    const released = this.releaseContiguous(current, now);
    return this.recordAttempt(summary, {
      outcome: 'accepted',
      recordId: record.id,
      status: record.status,
      evidence: record.evidence,
      released,
    }, now);
  }

  neighbor(stream, sequence, direction) {
    let result;
    for (const record of Object.values(stream.records)) {
      if (direction === -1 && record.sequence < sequence
          && (!result || record.sequence > result.sequence)) {
        result = record;
      }
      if (direction === 1 && record.sequence > sequence
          && (!result || record.sequence < result.sequence)) {
        result = record;
      }
    }
    return result;
  }

  releaseContiguous(stream, now) {
    const released = [];
    let next = stream.records[stream.through + 1];
    while (next && next.status === 'pending') {
      next.status = 'released';
      next.releasedAt = now;
      next.releaseIndex = this.state.nextRelease++;
      stream.through = next.sequence;
      stream.pending--;
      stream.lastCapturedAt = next.capturedAt;
      this.state.released.push({ device: stream.device, sequence: next.sequence });
      this.capacity.onReleased(next);
      released.push({
        recordId: next.id,
        sequence: next.sequence,
        releaseIndex: next.releaseIndex,
      });
      next = stream.records[stream.through + 1];
    }
    return released;
  }

  progress(device) {
    identifier(device, 'device');
    this.registry.device(device);
    const stream = this.state.streams[device];
    if (!stream) {
      return { device, through: 0, pending: [], missing: [], lastCapturedAt: null };
    }
    const pending = Object.values(stream.records)
      .filter((record) => record.status === 'pending')
      .map((record) => record.sequence)
      .sort((a, b) => a - b);
    const missing = [];
    let cursor = stream.through + 1;
    for (const seq of pending) {
      if (cursor < seq) {
        missing.push({ from: cursor, to: seq - 1 });
      }
      cursor = seq + 1;
    }
    return { device, through: stream.through, pending, missing, lastCapturedAt: stream.lastCapturedAt };
  }

  record(device, sequence) {
    identifier(device, 'device');
    integer(sequence, 'sequence', 1);
    const stream = lookup(this.state.streams, device, 'device stream');
    return clone(lookup(stream.records, sequence, 'record'));
  }

  releasedAfter(index, sites, maximum) {
    integer(index, 'release index');
    integer(maximum, 'maximum', 1, 1000);
    const siteSet = new Set(sites);
    const result = [];
    for (let offset = index; offset < this.state.released.length; offset++) {
      const location = this.state.released[offset];
      const stream = this.state.streams[location.device];
      const record = stream.records[location.sequence];
      if (siteSet.has(record.site)) {
        result.push(clone(record));
      }
      if (result.length === maximum) {
        break;
      }
    }
    return result;
  }

  attempts(query = {}) {
    if (query.device !== undefined) {
      identifier(query.device, 'device');
    }
    if (query.outcome !== undefined) {
      requireCondition(['accepted', 'rejected', 'duplicate'].includes(query.outcome),
        'INVALID_INPUT', 'invalid outcome filter');
    }
    const after = query.after ?? 0;
    const limit = query.limit ?? 100;
    integer(after, 'after');
    integer(limit, 'limit', 1, 1000);
    return this.state.attempts
      .filter((item) => item.id > after && (query.device === undefined || item.summary.device === query.device)
        && (query.outcome === undefined || item.outcome === query.outcome))
      .slice(0, limit)
      .map(clone);
  }

  quarantine(id) {
    integer(id, 'attempt id', 1);
    return clone(lookup(this.state.quarantine, id, 'quarantined envelope'));
  }

  status() {
    const counter = { accepted: 0, rejected: 0, duplicate: 0 };
    const reasons = {};
    for (const attempt of this.state.attempts) {
      counter[attempt.outcome]++;
      if (attempt.reason) {
        reasons[attempt.reason] = (reasons[attempt.reason] ?? 0) + 1;
      }
    }
    const streams = Object.keys(this.state.streams).sort().map((device) => this.progress(device));
    return {
      attempts: counter,
      rejectionReasons: reasons,
      quarantined: Object.keys(this.state.quarantine).length,
      released: this.state.released.length,
      streams,
    };
  }
}
