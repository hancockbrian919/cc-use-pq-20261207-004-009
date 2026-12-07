export class LedgerError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
    this.details = details;
  }
}

export function requireCondition(condition, code, message, details) {
  if (!condition) {
    throw new LedgerError(code, message, details);
  }
}

export function object(value, name) {
  requireCondition(
    value !== null && typeof value === 'object' && !Array.isArray(value)
      && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null),
    'INVALID_INPUT',
    name + ' must be an object',
  );
  return value;
}

export function fields(value, required, optional = [], name = 'input') {
  object(value, name);
  for (const key of required) {
    requireCondition(Object.hasOwn(value, key), 'INVALID_INPUT', name + ' missing ' + key);
  }
  for (const key of Object.keys(value)) {
    requireCondition(required.includes(key) || optional.includes(key), 'INVALID_INPUT', name + ' has unexpected field ' + key);
  }
  return value;
}

export function text(value, name, max = 256) {
  requireCondition(
    typeof value === 'string' && value.length > 0 && value.length <= max
      && value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value),
    'INVALID_INPUT',
    name + ' must be nonempty printable text of at most ' + max + ' characters',
  );
  return value;
}

export function identifier(value, name) {
  text(value, name, 80);
  requireCondition(
    /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(value)
      && !Object.hasOwn(Object.prototype, value) && value !== 'prototype',
    'INVALID_INPUT',
    name + ' contains invalid identifier characters',
  );
  return value;
}

export function integer(value, name, min = 0, max = Number.MAX_SAFE_INTEGER) {
  requireCondition(
    Number.isSafeInteger(value) && value >= min && value <= max,
    'INVALID_INPUT',
    name + ' must be an integer between ' + min + ' and ' + max,
  );
  return value;
}

export function finite(value, name) {
  requireCondition(
    typeof value === 'number' && Number.isFinite(value),
    'INVALID_INPUT',
    name + ' must be finite',
  );
  return value;
}

export function list(value, name, min = 0, max = 1000) {
  requireCondition(
    Array.isArray(value) && value.length >= min && value.length <= max,
    'INVALID_INPUT',
    name + ' must contain between ' + min + ' and ' + max + ' items',
  );
  return value;
}

export function uniqueIdentifiers(value, name, min = 0, max = 1000) {
  const ids = list(value, name, min, max).map((item) => identifier(item, name));
  requireCondition(new Set(ids).size === ids.length, 'INVALID_INPUT', name + ' contains duplicates');
  return ids;
}

export function choice(value, permitted, name) {
  requireCondition(permitted.includes(value), 'INVALID_INPUT', name + ' is unsupported');
  return value;
}

export function timestamp(value, name) {
  integer(value, name, 0, 8_640_000_000_000_000);
  return value;
}

export function boolean(value, name) {
  requireCondition(typeof value === 'boolean', 'INVALID_INPUT', name + ' must be boolean');
  return value;
}

export function instant(clock) {
  return timestamp(clock(), 'clock');
}

export function lookup(map, id, entity) {
  requireCondition(Object.hasOwn(map, id), 'NOT_FOUND', entity + ' not found', { id });
  return map[id];
}

export function clone(value) {
  return structuredClone(value);
}

export function digestString(value, name = 'digest') {
  requireCondition(
    typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value),
    'INVALID_INPUT',
    name + ' must be a lower-case SHA-256 hex string',
  );
  return value;
}
