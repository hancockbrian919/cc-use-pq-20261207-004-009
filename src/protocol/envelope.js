import { createPublicKey, verify } from 'node:crypto';
import { canonical, digest, jsonBytes } from './canonical.js';
import {
  requireCondition, fields, identifier, integer, timestamp, list, finite, text,
} from './validation.js';

export const PROTOCOL = 'industrial-telemetry/v1';
export const MAX_ENVELOPE_BYTES = 512 * 1024;
export const MAX_READINGS = 500;

export function parsePublicKey(value) {
  text(value, 'publicKey', 4096);
  let key;
  try {
    key = createPublicKey({
      key: Buffer.from(value, 'base64'),
      format: 'der',
      type: 'spki',
    });
  } catch {
    requireCondition(false, 'INVALID_INPUT', 'publicKey must contain a DER SPKI key in base64');
  }
  requireCondition(key.asymmetricKeyType === 'ed25519', 'INVALID_INPUT', 'only Ed25519 keys are supported');
  const normalized = key.export({ format: 'der', type: 'spki' }).toString('base64');
  requireCondition(normalized === value, 'INVALID_INPUT', 'publicKey is not canonical base64 DER');
  return key;
}

export function validateReading(value, index, previous) {
  const name = 'reading ' + index;
  fields(value, ['time', 'metric', 'value', 'unit'], [], name);
  timestamp(value.time, name + '.time');
  identifier(value.metric, name + '.metric');
  identifier(value.unit, name + '.unit');
  finite(value.value, name + '.value');
  if (previous !== undefined) {
    requireCondition(previous <= value.time, 'INVALID_INPUT', 'readings must be in chronological order');
  }
}

export function validateBody(body) {
  fields(body, ['protocol', 'device', 'site', 'keyId', 'sequence', 'capturedAt', 'readings'], [], 'envelope body');
  requireCondition(body.protocol === PROTOCOL, 'INVALID_INPUT', 'unsupported telemetry protocol');
  identifier(body.device, 'device');
  identifier(body.site, 'site');
  identifier(body.keyId, 'keyId');
  integer(body.sequence, 'sequence', 1);
  timestamp(body.capturedAt, 'capturedAt');
  list(body.readings, 'readings', 1, MAX_READINGS);
  let previous;
  for (const [index, reading] of body.readings.entries()) {
    validateReading(reading, index, previous);
    requireCondition(reading.time <= body.capturedAt, 'INVALID_INPUT', 'reading time exceeds batch capture time');
    previous = reading.time;
  }
  return body;
}

export function validateEnvelope(envelope) {
  fields(envelope, ['body', 'signature'], [], 'envelope');
  validateBody(envelope.body);
  requireCondition(
    typeof envelope.signature === 'string' && /^[a-zA-Z0-9+/]{86}==$/u.test(envelope.signature),
    'INVALID_INPUT',
    'signature must contain 64 bytes in standard base64',
  );
  const signature = Buffer.from(envelope.signature, 'base64');
  requireCondition(signature.length === 64 && signature.toString('base64') === envelope.signature,
    'INVALID_INPUT', 'signature encoding is noncanonical');
  requireCondition(Buffer.byteLength(canonical(envelope)) <= MAX_ENVELOPE_BYTES, 'INVALID_INPUT', 'envelope exceeds size limit');
  return envelope;
}

export function verifyEnvelope(envelope, publicKey) {
  validateEnvelope(envelope);
  return verify(null, jsonBytes(envelope.body), parsePublicKey(publicKey), Buffer.from(envelope.signature, 'base64'));
}

export function envelopeDigest(envelope) {
  validateEnvelope(envelope);
  return digest(envelope);
}

export function summarize(envelope) {
  const { body } = envelope;
  return {
    device: body.device,
    site: body.site,
    sequence: body.sequence,
    keyId: body.keyId,
    capturedAt: body.capturedAt,
    readings: body.readings.length,
    digest: envelopeDigest(envelope),
  };
}
