import { parsePublicKey, verifyEnvelope } from '../protocol/envelope.js';
import { digest } from '../protocol/canonical.js';
import {
  fields, identifier, integer, finite, timestamp, list, text, lookup, clone, requireCondition,
} from '../protocol/validation.js';

function normalizedMetric(input) {
  fields(input, ['metric', 'unit', 'minimum', 'maximum'], [], 'metric rule');
  identifier(input.metric, 'metric');
  identifier(input.unit, 'unit');
  finite(input.minimum, 'minimum');
  finite(input.maximum, 'maximum');
  requireCondition(input.minimum <= input.maximum, 'INVALID_INPUT', 'metric minimum exceeds maximum');
  return clone(input);
}

function siteRules(input) {
  fields(input, ['maxAgeMs', 'maxFutureMs', 'maxGap', 'maxPending', 'metrics'], [], 'site rules');
  integer(input.maxAgeMs, 'maxAgeMs', 1, 30 * 24 * 3600 * 1000);
  integer(input.maxFutureMs, 'maxFutureMs', 0, 3600 * 1000);
  integer(input.maxGap, 'maxGap', 1, 10_000);
  integer(input.maxPending, 'maxPending', 1, 10_000);
  list(input.metrics, 'metrics', 1, 200);
  const metrics = {};
  for (const metric of input.metrics.map(normalizedMetric)) {
    requireCondition(!Object.hasOwn(metrics, metric.metric), 'INVALID_INPUT', 'duplicate metric rule');
    metrics[metric.metric] = metric;
  }
  return {
    maxAgeMs: input.maxAgeMs,
    maxFutureMs: input.maxFutureMs,
    maxGap: input.maxGap,
    maxPending: input.maxPending,
    metrics,
  };
}

export class TrustRegistry {
  constructor(state) {
    this.state = state;
  }

  registerSite(input, now) {
    fields(input, ['id', 'label', 'rules']);
    const id = identifier(input.id, 'site');
    text(input.label, 'label');
    requireCondition(!Object.hasOwn(this.state.sites, id), 'CONFLICT', 'site already exists');
    const rules = siteRules(input.rules);
    const site = {
      id,
      label: input.label,
      active: true,
      revision: 1,
      rules,
      createdAt: now,
      changedAt: now,
    };
    this.state.sites[id] = site;
    return clone(site);
  }

  updateSite(input, now) {
    fields(input, ['id', 'expectedRevision', 'rules']);
    const site = lookup(this.state.sites, identifier(input.id, 'site'), 'site');
    integer(input.expectedRevision, 'expectedRevision', 1);
    requireCondition(site.revision === input.expectedRevision, 'CONFLICT', 'site revision changed');
    requireCondition(site.active, 'CONFLICT', 'site is disabled');
    site.rules = siteRules(input.rules);
    site.revision++;
    site.changedAt = now;
    return clone(site);
  }

  registerDevice(input, now) {
    fields(input, ['id', 'site', 'keyId', 'publicKey', 'validFrom', 'validUntil']);
    const id = identifier(input.id, 'device');
    requireCondition(!Object.hasOwn(this.state.devices, id), 'CONFLICT', 'device already exists');
    const site = lookup(this.state.sites, identifier(input.site, 'site'), 'site');
    requireCondition(site.active, 'CONFLICT', 'site is disabled');
    identifier(input.keyId, 'keyId');
    parsePublicKey(input.publicKey);
    timestamp(input.validFrom, 'validFrom');
    timestamp(input.validUntil, 'validUntil');
    requireCondition(input.validFrom < input.validUntil && now < input.validUntil,
      'INVALID_INPUT', 'device key validity interval is invalid');
    const fingerprint = digest(input.publicKey);
    const existing = Object.values(this.state.devices).find((device) => device.keyFingerprint === fingerprint);
    requireCondition(!existing, 'CONFLICT', 'public key already belongs to a device');
    const device = {
      id,
      site: site.id,
      keyId: input.keyId,
      publicKey: input.publicKey,
      keyFingerprint: fingerprint,
      validFrom: input.validFrom,
      validUntil: input.validUntil,
      registeredAt: now,
      revokedAt: null,
      revokedReason: null,
    };
    this.state.devices[id] = device;
    return this.safeDevice(device);
  }

  safeDevice(device) {
    const result = clone(device);
    delete result.publicKey;
    return result;
  }

  revokeDevice(input, now) {
    fields(input, ['id', 'reason']);
    const device = lookup(this.state.devices, identifier(input.id, 'device'), 'device');
    text(input.reason, 'reason');
    requireCondition(device.revokedAt === null, 'CONFLICT', 'device already revoked');
    device.revokedAt = now;
    device.revokedReason = input.reason;
    return this.safeDevice(device);
  }

  disableSite(input, now) {
    fields(input, ['id', 'reason', 'expectedRevision']);
    const site = lookup(this.state.sites, identifier(input.id, 'site'), 'site');
    integer(input.expectedRevision, 'expectedRevision', 1);
    text(input.reason, 'reason');
    requireCondition(site.active && site.revision === input.expectedRevision, 'CONFLICT', 'site state changed');
    site.active = false;
    site.revision++;
    site.changedAt = now;
    site.disabledReason = input.reason;
    return clone(site);
  }

  inspect(envelope, now) {
    const { body } = envelope;
    if (!Object.hasOwn(this.state.devices, body.device)) {
      return { allowed: false, reason: 'UNKNOWN_DEVICE' };
    }
    const device = this.state.devices[body.device];
    if (device.site !== body.site || device.keyId !== body.keyId) {
      return { allowed: false, reason: 'IDENTITY_MISMATCH' };
    }
    if (!verifyEnvelope(envelope, device.publicKey)) {
      return { allowed: false, reason: 'SIGNATURE_INVALID' };
    }
    const site = lookup(this.state.sites, device.site, 'site');
    const evidence = { site: site.id, revision: site.revision, keyFingerprint: device.keyFingerprint };
    if (!site.active) {
      return { allowed: false, reason: 'SITE_DISABLED', evidence };
    }
    if (device.revokedAt !== null) {
      return { allowed: false, reason: 'DEVICE_REVOKED', evidence };
    }
    if (body.capturedAt < device.validFrom || body.capturedAt >= device.validUntil || now < device.validFrom || now >= device.validUntil) {
      return { allowed: false, reason: 'KEY_OUT_OF_PERIOD', evidence };
    }
    if (body.capturedAt > now + site.rules.maxFutureMs || body.capturedAt < now - site.rules.maxAgeMs) {
      return { allowed: false, reason: 'CAPTURE_TIME_OUTSIDE_WINDOW', evidence };
    }

    for (const reading of body.readings) {
      if (reading.time < device.validFrom || reading.time < now - site.rules.maxAgeMs) {
        return { allowed: false, reason: 'READING_TIME_OUTSIDE_WINDOW', evidence };
      }
      if (!Object.hasOwn(site.rules.metrics, reading.metric)) {
        return { allowed: false, reason: 'UNKNOWN_METRIC', evidence };
      }
      const rule = site.rules.metrics[reading.metric];
      if (reading.unit !== rule.unit || reading.value < rule.minimum || reading.value > rule.maximum) {
        return { allowed: false, reason: 'METRIC_OUTSIDE_POLICY', evidence };
      }
    }
    return { allowed: true, evidence, rules: site.rules };
  }

  site(id) {
    return clone(lookup(this.state.sites, identifier(id, 'site'), 'site'));
  }

  device(id) {
    return this.safeDevice(lookup(this.state.devices, identifier(id, 'device'), 'device'));
  }

  listSites() {
    return Object.values(this.state.sites).map(clone).sort((a, b) => a.id.localeCompare(b.id));
  }

  listDevices(site) {
    if (site !== undefined) {
      this.site(site);
    }
    return Object.values(this.state.devices)
      .filter((device) => site === undefined || device.site === site)
      .map((device) => this.safeDevice(device))
      .sort((a, b) => a.id.localeCompare(b.id));
  }
}
