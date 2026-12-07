import {
  fields, identifier, integer, object, text, lookup, clone, requireCondition,
} from '../protocol/validation.js';

function usageOf(usage, site) {
  return usage.bySite[site] ?? 0;
}

export class Capacity {
  constructor(state, registry) {
    this.state = state;
    this.registry = registry;
  }

  get configuration() {
    return this.state.capacity;
  }

  get usage() {
    return this.state.capacityUsage;
  }

  configured() {
    return this.configuration.revision > 0;
  }

  guarantee(site) {
    return this.configured() ? (this.configuration.guarantees[site] ?? 0) : 0;
  }

  sharedSurplus() {
    if (!this.configured()) {
      return null;
    }
    const guaranteed = Object.values(this.configuration.guarantees)
      .reduce((sum, value) => sum + value, 0);
    return this.configuration.totalQuota - guaranteed;
  }

  borrowedTotal() {
    if (!this.configured()) {
      return 0;
    }
    return Object.values(this.usage.borrowedBySite)
      .reduce((sum, value) => sum + value, 0);
  }

  configure(input, now) {
    fields(input, ['expectedRevision', 'totalQuota', 'guarantees'], ['reason']);
    integer(input.expectedRevision, 'expectedRevision', 0);
    integer(input.totalQuota, 'totalQuota', 0, 1_000_000_000);
    object(input.guarantees, 'guarantees');
    if (input.reason !== undefined) {
      text(input.reason, 'reason');
    }
    requireCondition(this.configuration.revision === input.expectedRevision,
      'CONFLICT', 'capacity revision changed');
    const guarantees = {};
    for (const [site, share] of Object.entries(input.guarantees)) {
      identifier(site, 'guaranteed site');
      lookup(this.state.sites, site, 'site');
      integer(share, 'guarantee for ' + site, 0, 1_000_000_000);
      guarantees[site] = share;
    }
    const guaranteed = Object.values(guarantees).reduce((sum, value) => sum + value, 0);
    requireCondition(guaranteed <= input.totalQuota, 'INVALID_INPUT',
      'guaranteed shares exceed the total retention quota', { guaranteed, totalQuota: input.totalQuota });
    const retained = Object.values(this.usage.bySite).reduce((sum, value) => sum + value, 0);
    requireCondition(retained <= input.totalQuota, 'CONFLICT',
      'new total quota is below records already accepted and promised for delivery',
      { retained, totalQuota: input.totalQuota });
    const change = {
      revision: this.configuration.revision + 1,
      totalQuota: input.totalQuota,
      guarantees: clone(guarantees),
      changedAt: now,
      reason: input.reason ?? null,
    };
    this.configuration.revision = change.revision;
    this.configuration.totalQuota = input.totalQuota;
    this.configuration.guarantees = guarantees;
    this.configuration.changedAt = now;
    this.configuration.changes.push(change);
    this.reclassify();
    return clone(change);
  }

  // A quota change re-interprets already retained records against the new
  // guarantees without deleting anything. Records are counted against a
  // site's guarantee in arrival order; only the excess counts as borrowing.
  reclassify() {
    for (const site of Object.keys(this.usage.bySite)) {
      delete this.usage.bySite[site];
    }
    this.usage.borrowedBySite = {};
    const guarantee = (site) => (this.configured()
      ? (this.configuration.guarantees[site] ?? 0) : 0);
    for (const stream of Object.values(this.state.streams)) {
      const retained = Object.values(stream.records)
        .filter((record) => record.retained)
        .sort((a, b) => a.id - b.id);
      for (const record of retained) {
        const used = this.usage.bySite[record.site] ?? 0;
        this.usage.bySite[record.site] = used + 1;
        record.capacityBorrowed = used >= guarantee(record.site);
        if (record.capacityBorrowed) {
          this.usage.borrowedBySite[record.site] =
            (this.usage.borrowedBySite[record.site] ?? 0) + 1;
        }
      }
    }
  }

  admit(site, repairCritical) {
    if (!this.configured()) {
      return { allowed: true, overflow: false, borrowed: false };
    }
    const used = usageOf(this.usage, site);
    const guaranteed = this.guarantee(site);
    if (used < guaranteed) {
      return { allowed: true, overflow: false, borrowed: false };
    }
    const shared = this.sharedSurplus();
    const borrowed = this.borrowedTotal();
    if (borrowed < shared) {
      return { allowed: true, overflow: false, borrowed: true };
    }
    if (repairCritical) {
      // A sequence that repairs a released-stream gap is always admitted so that
      // already accepted pending data cannot be stranded behind missing evidence.
      return { allowed: true, overflow: true, borrowed: true };
    }
    return {
      allowed: false,
      overflow: false,
      details: {
        site,
        retained: used,
        guarantee: guaranteed,
        borrowed,
        sharedSurplus: shared,
      },
    };
  }

  recordRejection(site) {
    this.usage.rejectedBySite[site] = (this.usage.rejectedBySite[site] ?? 0) + 1;
  }

  onAccepted(record) {
    this.usage.bySite[record.site] = usageOf(this.usage, record.site) + 1;
    this.usage.pendingBySite[record.site] = (this.usage.pendingBySite[record.site] ?? 0) + 1;
    if (record.capacityBorrowed) {
      this.usage.borrowedBySite[record.site] = (this.usage.borrowedBySite[record.site] ?? 0) + 1;
    }
  }

  onReleased(record) {
    this.usage.pendingBySite[record.site] =
      Math.max(0, (this.usage.pendingBySite[record.site] ?? 0) - 1);
    if (!record.retained) {
      return;
    }
    const obligated = Object.values(this.state.subscriptions)
      .filter((subscription) => subscription.active && subscription.sites.includes(record.site)
        && this.state.sites[record.site].active)
      .map((subscription) => subscription.id)
      .sort();
    if (obligated.length === 0) {
      this.returnRecord(record, 'RELEASE_WITHOUT_OBLIGATION');
      return;
    }
    record.obligations = obligated;
    this.usage.obligations += obligated.length;
  }

  returnRecord(record, reason) {
    if (!record.retained) {
      return false;
    }
    const site = record.site;
    const used = usageOf(this.usage, site);
    if (record.status === 'pending') {
      this.usage.pendingBySite[site] = Math.max(0, (this.usage.pendingBySite[site] ?? 0) - 1);
    }
    record.retained = false;
    record.obligations = [];
    record.returnReason = reason;
    this.usage.bySite[site] = used - 1;
    this.usage.returned++;
    this.usage.returnedByReason[reason] = (this.usage.returnedByReason[reason] ?? 0) + 1;
    if (record.capacityBorrowed) {
      this.usage.borrowedBySite[site] = Math.max(0, (this.usage.borrowedBySite[site] ?? 0) - 1);
      this.usage.borrowReturnedBySite[site] =
        (this.usage.borrowReturnedBySite[site] ?? 0) + 1;
    }
    return true;
  }

  removeObligation(record, subscriptionId, reason) {
    if (!record.retained || !record.obligations.includes(subscriptionId)) {
      return;
    }
    record.obligations = record.obligations.filter((id) => id !== subscriptionId);
    this.usage.obligations--;
    if (record.obligations.length === 0) {
      this.returnRecord(record, reason);
    }
  }

  settleItem(subscriptionId, item) {
    const record = lookup(
      lookup(this.state.streams, item.device, 'device stream').records,
      item.sequence,
      'record',
    );
    requireCondition(record.site === item.site && record.releaseIndex === item.releaseIndex,
      'INTEGRITY_FAILURE', 'lease item no longer matches released telemetry');
    this.removeObligation(record, subscriptionId, 'ACKNOWLEDGED');
  }

  releaseSubscription(subscription, sites, reason) {
    if (!sites.length) {
      return;
    }
    const wanted = new Set(sites);
    for (const location of this.state.released) {
      const record = this.state.streams[location.device].records[location.sequence];
      if (wanted.has(record.site)) {
        this.removeObligation(record, subscription.id, reason);
      }
    }
  }

  releaseSite(site, reason) {
    for (const location of this.state.released) {
      const record = this.state.streams[location.device].records[location.sequence];
      if (record.site === site) {
        for (const subscriptionId of [...record.obligations]) {
          this.removeObligation(record, subscriptionId, reason);
        }
      }
    }
  }

  outstandingFor(subscriptionId) {
    const bySite = {};
    let records = 0;
    let obligations = 0;
    for (const stream of Object.values(this.state.streams)) {
      for (const record of Object.values(stream.records)) {
        if (record.retained && record.obligations.includes(subscriptionId)) {
          bySite[record.site] = (bySite[record.site] ?? 0) + 1;
          records++;
          obligations++;
        }
      }
    }
    return { records, obligations, sites: bySite };
  }

  status() {
    const configured = this.configured();
    const shares = configured ? this.configuration.guarantees : {};
    const obligationsBySite = {};
    const borrowedBySite = {};
    for (const stream of Object.values(this.state.streams)) {
      for (const record of Object.values(stream.records)) {
        if (!record.retained) {
          continue;
        }
        obligationsBySite[record.site] = (obligationsBySite[record.site] ?? 0)
          + record.obligations.length;
        if (configured && record.capacityOverflow) {
          borrowedBySite[record.site] = (borrowedBySite[record.site] ?? 0) + 1;
        }
      }
    }
    const sites = {};
    for (const site of Object.keys(this.state.sites).sort()) {
      const retained = usageOf(this.usage, site);
      const guaranteed = configured ? (shares[site] ?? 0) : null;
      const borrowed = configured ? (this.usage.borrowedBySite[site] ?? 0) : 0;
      sites[site] = {
        retained,
        guarantee: guaranteed,
        borrowed,
        remainingGuarantee: configured ? Math.max(0, guaranteed - retained) : null,
        pending: this.usage.pendingBySite[site] ?? 0,
        committedObligations: obligationsBySite[site] ?? 0,
        capacityOverflowAccepted: borrowedBySite[site] ?? 0,
        capacityRejected: this.usage.rejectedBySite[site] ?? 0,
        borrowReturned: this.usage.borrowReturnedBySite[site] ?? 0,
      };
    }
    const retainedTotal = Object.values(this.usage.bySite)
      .reduce((sum, value) => sum + value, 0);
    const borrowed = this.borrowedTotal();
    const shared = this.sharedSurplus();
    return {
      configured,
      revision: this.configuration.revision,
      totalQuota: configured ? this.configuration.totalQuota : null,
      guarantees: clone(shares),
      sharedSurplus: shared,
      committed: {
        retainedRecords: retainedTotal,
        outstandingObligations: this.usage.obligations,
        pendingRecords: Object.values(this.usage.pendingBySite)
          .reduce((sum, value) => sum + value, 0),
        sites,
      },
      borrowing: {
        borrowed,
        remaining: configured ? Math.max(0, shared - borrowed) : null,
        overBorrowed: configured ? Math.max(0, borrowed - shared) : 0,
        returned: this.usage.returned,
        returnedByReason: clone(this.usage.returnedByReason),
      },
      rejections: {
        total: Object.values(this.usage.rejectedBySite)
          .reduce((sum, value) => sum + value, 0),
        sites: clone(this.usage.rejectedBySite),
      },
    };
  }
}

