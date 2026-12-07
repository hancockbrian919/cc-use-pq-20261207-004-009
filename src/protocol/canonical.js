import { createHash } from 'node:crypto';
import { requireCondition } from './validation.js';

function encode(value, depth, visited) {
  requireCondition(depth <= 30, 'INVALID_INPUT', 'JSON nesting limit exceeded');
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    requireCondition(Number.isFinite(value), 'INVALID_INPUT', 'nonfinite JSON number');
    return JSON.stringify(value);
  }
  requireCondition(value !== null && typeof value === 'object', 'INVALID_INPUT', 'unsupported JSON value');
  requireCondition(!visited.has(value), 'INVALID_INPUT', 'cyclic JSON value');
  visited.add(value);
  let result;
  if (Array.isArray(value)) {
    const parts = [];
    for (let index = 0; index < value.length; index++) {
      requireCondition(Object.hasOwn(value, index), 'INVALID_INPUT', 'sparse JSON array');
      parts.push(encode(value[index], depth + 1, visited));
    }
    result = '[' + parts.join(',') + ']';
  } else {
    const prototype = Object.getPrototypeOf(value);
    requireCondition(
      prototype === Object.prototype || prototype === null,
      'INVALID_INPUT',
      'unsupported JSON object type',
    );
    const keys = Object.keys(value).sort();
    result = '{' + keys.map((key) => JSON.stringify(key) + ':' + encode(value[key], depth + 1, visited)).join(',') + '}';
  }
  visited.delete(value);
  return result;
}

export function canonical(value) {
  return encode(value, 0, new Set());
}

export function digest(value) {
  return createHash('sha256').update(canonical(value), 'utf8').digest('hex');
}

export function jsonBytes(value) {
  return Buffer.from(canonical(value), 'utf8');
}
