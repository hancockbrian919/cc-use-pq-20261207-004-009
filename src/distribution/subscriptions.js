import { randomUUID } from 'node:crypto';
import { digest } from '../protocol/canonical.js';
import {
  fields, identifier, integer, text, uniqueIdentifiers, lookup, requireCondition, clone,
} from '../protocol/validation.js';

const MAX_LEASE_MS = 60 * 60 * 1000;
const MAX_RECORDS_PER_LEASE = 1000;

export class Subscriptions {
  constructor(state, registry, inbox) {
    this.state = state;
    this.registry = registry;
    this.inbox = inbox;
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
    // with a separate historical cursor so earlier eligible records cannot be skipped.
    requireCondition(sites.every((site) => subscription.sites.includes(site)),
      'CONFLICT', 'scope can only be narrowed; use a new subscription to add sites');
    this.cancelActive(subscription, now, 'SCOPE_CHANGED');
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
    return invalidated;
  }

  active(subscription) {
    return subscription.activeLease === null ? null
      : lookup(this.state.leases, subscription.activeLease, 'lease');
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
    const records = this.inbox.releasedAfter(subscription.cursor, sites, input.maximum);
    if (!records.length) {
      return { status: 'empty', id: subscription.id, cursor: subscription.cursor };
    }
    const items = records.map((record) => ({
      recordId: record.id,
      device: record.device,
      site: record.site,
      sequence: record.sequence,
      digest: record.digest,
      releaseIndex: record.releaseIndex,
    }));
    const end = items.at(-1).releaseIndex;
    const lease = {
      id: randomUUID(),
      subscription: subscription.id,
      revision: subscription.revision,
      from: subscription.cursor,
      through: end,
      createdAt: now,
      expiresAt: now + input.ttlMs,
      status: 'active',
      finishedAt: null,
      items,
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
    const receipt = {
      subscription: subscription.id,
      leaseId: lease.id,
      manifest: lease.manifest,
      previousCursor: subscription.cursor,
      cursor: lease.through,
      received: lease.items.length,
      acknowledgedAt: now,
    };
    subscription.cursor = lease.through;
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
    const result = clone(lease);
    return result;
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
      let cursor = subscription.cursor;
      let total = 0;
      while (true) {
        const page = this.inbox.releasedAfter(cursor, [site], MAX_RECORDS_PER_LEASE);
        total += page.length;
        if (page.length === 0) {
          break;
        }
        cursor = page.at(-1).releaseIndex;
      }
      counts[site] = total;
    }
    return {
      id: subscription.id,
      cursor: subscription.cursor,
      activeLease: subscription.activeLease,
      sites: counts,
      total: Object.values(counts).reduce((sum, value) => sum + value, 0),
    };
  }
}
