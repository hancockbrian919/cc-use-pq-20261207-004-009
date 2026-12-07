import { randomUUID } from 'node:crypto';
import { digest } from '../protocol/canonical.js';
import {
  fields, identifier, integer, text, uniqueIdentifiers, lookup, requireCondition, clone,
} from '../protocol/validation.js';

const MAX_LEASE_MS = 60 * 60 * 1000;
const MAX_RECORDS_PER_LEASE = 1000;

export class Subscriptions {
  constructor(state, registry, inbox, capacity) {
    this.state = state;
    this.registry = registry;
    this.inbox = inbox;
    this.capacity = capacity;
  }

  validateSites(sites) {
    const normalized = uniqueIdentifiers(sites, 'sites', 1, 200).sort();
    for (const id of normalized) {
      requireCondition(this.registry.site(id).active, 'CONFLICT', 'site is disabled', { site: id });
    }
    return normalized;
  }

  register(input, now) {
    fields(input, ['id', 'label', 'sites']);
    const id = identifier(input.id, 'subscription');
    text(input.label, 'label');
    requireCondition(!Object.hasOwn(this.state.subscriptions, id), 'CONFLICT', 'subscription already exists');
    const subscription = {
      id,
      label: input.label,
      sites: this.validateSites(input.sites),
      revision: 1,
      active: true,
      createdAt: now,
      changedAt: now,
      cursor: 0,
      positions: {},
      activeLease: null,
      receipts: [],
    };
    this.state.subscriptions[id] = subscription;
    return clone(subscription);
  }

  find(id) {
    return lookup(this.state.subscriptions, identifier(id, 'subscription'), 'subscription');
  }

  get(id) {
    return clone(this.find(id));
  }

  list() {
    return Object.values(this.state.subscriptions)
      .map(clone)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  changeScope(input, now) {
    fields(input, ['id', 'expectedRevision', 'sites']);
    const subscription = this.find(input.id);
    integer(input.expectedRevision, 'expectedRevision', 1);
    requireCondition(subscription.active && subscription.revision === input.expectedRevision,
      'CONFLICT', 'subscription state changed');
    const sites = this.validateSites(input.sites);
    // A subscription may narrow its scope. Adding sites requires a new subscription
    // with a separate acknowledgement history so earlier eligible records cannot be skipped.
    requireCondition(sites.every((site) => subscription.sites.includes(site)),
      'CONFLICT', 'scope can only be narrowed; use a new subscription to add sites');
    this.cancelActive(subscription, now, 'SCOPE_CHANGED');
    const dropped = subscription.sites.filter((site) => !sites.includes(site));
    for (const site of dropped) {
      this.capacity.releaseSubscription(subscription, [site], 'SCOPE_REMOVED');
      delete subscription.positions[site];
    }
    subscription.sites = sites;
    subscription.revision++;
    subscription.changedAt = now;
    return clone(subscription);
  }

  deactivate(input, now) {
    fields(input, ['id', 'expectedRevision', 'reason']);
    const subscription = this.find(input.id);
    integer(input.expectedRevision, 'expectedRevision', 1);
    text(input.reason, 'reason');
    requireCondition(subscription.active && subscription.revision === input.expectedRevision,
      'CONFLICT', 'subscription state changed');
    this.cancelActive(subscription, now, 'SUBSCRIPTION_DISABLED');
    this.capacity.releaseSubscription(subscription, subscription.sites, 'SUBSCRIPTION_DISABLED');
    subscription.active = false;
    subscription.disabledReason = input.reason;
    subscription.changedAt = now;
    subscription.revision++;
    return clone(subscription);
  }

  effectiveSites(subscription) {
    return subscription.sites.filter((id) => this.registry.site(id).active);
  }

  onSiteDisabled(site, now) {
    const invalidated = [];
    for (const subscription of Object.values(this.state.subscriptions)) {
      const lease = this.active(subscription);
      if (lease && lease.items.some((item) => item.site === site)) {
        this.cancelActive(subscription, now, 'SITE_DISABLED');
        invalidated.push(subscription.id);
      }
    }
    this.capacity.releaseSite(site, 'SITE_DISABLED');
    return invalidated;
  }

  active(subscription) {
    return subscription.activeLease === null ? null
      : lookup(this.state.leases, subscription.activeLease, 'lease');
  }

  position(subscription, site) {
    return subscription.positions[site] ?? 0;
  }

  cancelActive(subscription, now, reason) {
    const lease = this.active(subscription);
    if (lease) {
      lease.status = 'cancelled';
      lease.finishedAt = now;
      lease.reason = reason;
      subscription.activeLease = null;
    }
  }

  expire(subscription, now) {
    const lease = this.active(subscription);
    if (lease && now >= lease.expiresAt) {
      this.cancelActive(subscription, now, 'LEASE_EXPIRED');
    }
  }

  // Released records of a site that this subscription has not yet acknowledged.
  // Positions are per site, so acknowledging a record in one site can never skip
  // an unacknowledged record in another site.
  candidates(subscription, site) {
    const minimum = this.position(subscription, site);
    const result = [];
    for (const location of this.state.released) {
      if (location.sequence === undefined) {
        continue;
      }
      const record = this.state.streams[location.device].records[location.sequence];
      if (record.site === site && record.releaseIndex > minimum) {
        result.push(record);
      }
    }
    return result;
  }

  // Within the maximum, every authorized site with data receives a slice before
  // any busy site may take the remainder. Sites are interleaved in release order
  // so a quiet site is not starved behind a backlog from another site.
  grant(subscription, sites, maximum) {
    const queues = {};
    for (const site of sites) {
      queues[site] = this.candidates(subscription, site);
    }
    const active = sites.filter((site) => queues[site].length > 0);
    const counts = {};
    for (const site of sites) {
      counts[site] = 0;
    }
    const budget = Math.floor(maximum / sites.length);
    let total = 0;
    for (const site of active) {
      counts[site] = Math.min(queues[site].length, budget);
      total += counts[site];
    }
    // Each site with data is guaranteed at least one record when the maximum
    // cannot cover one per site.
    if (total < maximum) {
      for (const site of active) {
        if (counts[site] === 0 && total < maximum) {
          counts[site] = 1;
          total++;
        }
      }
    }
    // Share the remainder one record at a time across sites that still have data.
    let progressing = true;
    while (total < maximum && progressing) {
      progressing = false;
      for (const site of active) {
        if (total >= maximum) {
          break;
        }
        if (counts[site] < queues[site].length) {
          counts[site]++;
          total++;
          progressing = true;
        }
      }
    }
    const chosen = [];
    for (const site of sites) {
      if (counts[site] > 0) {
        chosen.push(...queues[site].slice(0, counts[site]));
      }
    }
    chosen.sort((a, b) => a.releaseIndex - b.releaseIndex);
    return { chosen, counts, queues };
  }

  lease(input, now) {
    fields(input, ['id', 'maximum', 'ttlMs']);
    const subscription = this.find(input.id);
    requireCondition(subscription.active, 'CONFLICT', 'subscription is disabled');
    integer(input.maximum, 'maximum', 1, MAX_RECORDS_PER_LEASE);
    integer(input.ttlMs, 'ttlMs', 1, MAX_LEASE_MS);
    this.expire(subscription, now);
    const active = this.active(subscription);
    if (active) {
      return this.materialize(active);
    }
    const sites = this.effectiveSites(subscription);
    const { chosen, counts } = this.grant(subscription, sites, input.maximum);
    if (!chosen.length) {
      return { status: 'empty', id: subscription.id, cursor: subscription.cursor };
    }
    const items = chosen.map((record) => ({
      recordId: record.id,
      device: record.device,
      site: record.site,
      sequence: record.sequence,
      digest: record.digest,
      releaseIndex: record.releaseIndex,
    }));
    const highest = items.reduce((max, item) => Math.max(max, item.releaseIndex), 0);
    const positionsFrom = {};
    for (const site of sites) {
      positionsFrom[site] = this.position(subscription, site);
    }
    const lease = {
      id: randomUUID(),
      subscription: subscription.id,
      revision: subscription.revision,
      from: subscription.cursor,
      positionsFrom,
      through: highest,
      createdAt: now,
      expiresAt: now + input.ttlMs,
      status: 'active',
      finishedAt: null,
      items,
      allocation: clone(counts),
      capacityReturned: {},
      manifest: digest(items),
    };
    this.state.leases[lease.id] = lease;
    subscription.activeLease = lease.id;
    return this.materialize(lease);
  }

  materialize(lease) {
    const payload = [];
    for (const item of lease.items) {
      const record = this.inbox.record(item.device, item.sequence);
      requireCondition(record.digest === item.digest && record.status === 'released',
        'INTEGRITY_FAILURE', 'lease item no longer matches released telemetry');
      payload.push({
        ...item,
        evidence: record.evidence,
        envelope: record.envelope,
      });
    }
    return { ...clone(lease), payload };
  }

  ack(input, now) {
    fields(input, ['id', 'leaseId', 'manifest']);
    const subscription = this.find(input.id);
    identifier(input.leaseId, 'lease id');
    const lease = lookup(this.state.leases, input.leaseId, 'lease');
    requireCondition(lease.subscription === subscription.id, 'FORBIDDEN', 'lease belongs to another subscription');
    requireCondition(input.manifest === lease.manifest, 'CONFLICT', 'manifest does not match the lease');
    if (lease.status === 'acknowledged') {
      return clone(lease.receipt);
    }
    this.expire(subscription, now);
    requireCondition(subscription.active && lease.status === 'active'
      && subscription.activeLease === lease.id && subscription.revision === lease.revision
      && subscription.cursor === lease.from,
    'CONFLICT', 'lease no longer acknowledgeable');
    const sites = this.effectiveSites(subscription);
    requireCondition(lease.items.every((item) => sites.includes(item.site)),
      'FORBIDDEN', 'lease contains inaccessible site');

    const borrowedBefore = {};
    for (const site of sites) {
      borrowedBefore[site] = this.capacity.usage.borrowReturnedBySite[site] ?? 0;
    }
    for (const item of lease.items) {
      this.capacity.settleItem(subscription.id, item);
      subscription.positions[item.site] =
        Math.max(this.position(subscription, item.site), item.releaseIndex);
    }
    const returned = {};
    for (const site of sites) {
      returned[site] = (this.capacity.usage.borrowReturnedBySite[site] ?? 0)
        - (borrowedBefore[site] ?? 0);
    }
    lease.capacityReturned = clone(returned);

    const positions = {};
    let highest = subscription.cursor;
    for (const site of sites) {
      positions[site] = this.position(subscription, site);
      highest = Math.max(highest, positions[site]);
    }
    const receipt = {
      subscription: subscription.id,
      leaseId: lease.id,
      manifest: lease.manifest,
      previousCursor: subscription.cursor,
      cursor: highest,
      sites: clone(sites),
      positions,
      received: lease.items.length,
      allocation: clone(lease.allocation),
      returnedCapacity: clone(returned),
      acknowledgedAt: now,
    };
    subscription.cursor = highest;
    subscription.activeLease = null;
    subscription.receipts.push(clone(receipt));
    lease.status = 'acknowledged';
    lease.finishedAt = now;
    lease.receipt = receipt;
    return clone(receipt);
  }

  abandon(input, now) {
    fields(input, ['id', 'leaseId']);
    const subscription = this.find(input.id);
    const lease = lookup(this.state.leases, identifier(input.leaseId, 'leaseId'), 'lease');
    requireCondition(lease.subscription === subscription.id, 'FORBIDDEN', 'lease belongs to another subscription');
    this.expire(subscription, now);
    if (lease.status === 'cancelled') {
      return this.leaseMetadata(lease);
    }
    requireCondition(subscription.activeLease === lease.id, 'CONFLICT', 'lease is no longer active');
    this.cancelActive(subscription, now, 'ABANDONED');
    return this.leaseMetadata(lease);
  }

  leaseMetadata(lease) {
    return clone(lease);
  }

  history(id) {
    const subscription = this.find(id);
    return Object.values(this.state.leases)
      .filter((lease) => lease.subscription === subscription.id)
      .map((lease) => this.leaseMetadata(lease));
  }

  backlog(id) {
    const subscription = this.find(id);
    const sites = subscription.active ? this.effectiveSites(subscription) : [];
    const counts = {};
    for (const site of sites) {
      counts[site] = this.candidates(subscription, site).length;
    }
    return {
      id: subscription.id,
      cursor: subscription.cursor,
      activeLease: subscription.activeLease,
      positions: clone(subscription.positions),
      sites: counts,
      total: Object.values(counts).reduce((sum, value) => sum + value, 0),
      outstanding: this.capacity.outstandingFor(subscription.id),
    };
  }
}
