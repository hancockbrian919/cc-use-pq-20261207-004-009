import { readFileSync, statSync } from 'node:fs';
import { stdin, stdout, stderr } from 'node:process';
import { pathToFileURL } from 'node:url';
import { TelemetryLedger } from './service.js';
import { LedgerError, integer, requireCondition } from './protocol/validation.js';

const MAX_INPUT_BYTES = 60 * 1024 * 1024;

const operations = new Map([
  ['register-site', ['json', 'registerSite']],
  ['update-site', ['json', 'updateSite']],
  ['register-device', ['json', 'registerDevice']],
  ['revoke-device', ['json', 'revokeDevice']],
  ['disable-site', ['json', 'disableSite']],
  ['configure-capacity', ['json', 'configureCapacity']],
  ['capacity', ['none', 'capacity']],
  ['ingest', ['json', 'ingest']],
  ['ingest-batch', ['json', 'ingestBatch']],
  ['register-subscription', ['json', 'registerSubscription']],
  ['change-scope', ['json', 'changeScope']],
  ['deactivate-subscription', ['json', 'deactivateSubscription']],
  ['lease', ['json', 'lease']],
  ['ack', ['json', 'ack']],
  ['abandon', ['json', 'abandon']],
  ['attempts', ['optional-json', 'attempts']],
  ['audit', ['optional-json', 'audit']],
  ['devices', ['optional-id', 'devices']],
  ['device', ['id', 'device']],
  ['progress', ['id', 'progress']],
  ['subscription', ['id', 'subscription']],
  ['history', ['id', 'history']],
  ['backlog', ['id', 'backlog']],
  ['record', ['record', 'record']],
  ['quarantine', ['number', 'quarantine']],
  ['sites', ['none', 'sites']],
  ['subscriptions', ['none', 'subscriptions']],
  ['status', ['none', 'status']],
  ['recover-lock', ['none', 'recoverLock']],
]);

function help() {
  const descriptions = {
    json: '<json-file | ->',
    'optional-json': '[json-file | -]',
    id: '<id>',
    'optional-id': '[id]',
    record: '<device> <sequence>',
    number: '<attempt-id>',
    none: '',
  };
  const lines = ['Usage: node src/cli.js --state <file> <operation> [arguments]', '', 'Operations:'];
  for (const [name, [kind]] of operations) {
    lines.push('  ' + name + ' ' + descriptions[kind]);
  }
  return lines.join('\n') + '\n';
}

async function input(path) {
  let bytes;
  if (path === '-') {
    const chunks = [];
    let count = 0;
    for await (const chunk of stdin) {
      count += chunk.length;
      requireCondition(count <= MAX_INPUT_BYTES, 'INVALID_INPUT', 'standard input exceeds limit');
      chunks.push(chunk);
    }
    bytes = Buffer.concat(chunks);
  } else {
    const info = statSync(path);
    requireCondition(info.isFile() && info.size <= MAX_INPUT_BYTES, 'INVALID_INPUT', 'input must be a bounded regular file');
    bytes = readFileSync(path);
  }
  requireCondition(bytes.length <= MAX_INPUT_BYTES, 'INVALID_INPUT', 'input exceeds limit');
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new LedgerError('INVALID_INPUT', 'input is not valid UTF-8 JSON');
  }
}

function parseNumber(value) {
  requireCondition(/^\d+$/u.test(value), 'INVALID_INPUT', 'numeric argument must contain decimal digits');
  return integer(Number(value), 'numeric argument', 1);
}

async function argumentsFor(kind, args) {
  switch (kind) {
    case 'json':
      requireCondition(args.length === 1, 'INVALID_INPUT', 'operation requires exactly one JSON file or -');
      return [await input(args[0])];
    case 'optional-json':
      requireCondition(args.length <= 1, 'INVALID_INPUT', 'operation accepts at most one JSON file');
      return args.length ? [await input(args[0])] : [];
    case 'id':
      requireCondition(args.length === 1, 'INVALID_INPUT', 'operation requires one identifier');
      return args;
    case 'optional-id':
      requireCondition(args.length <= 1, 'INVALID_INPUT', 'operation accepts at most one identifier');
      return args;
    case 'record':
      requireCondition(args.length === 2, 'INVALID_INPUT', 'operation requires device and sequence');
      return [args[0], parseNumber(args[1])];
    case 'number':
      requireCondition(args.length === 1, 'INVALID_INPUT', 'operation requires one numeric argument');
      return [parseNumber(args[0])];
    case 'none':
      requireCondition(args.length === 0, 'INVALID_INPUT', 'operation accepts no arguments');
      return [];
    default:
      throw new LedgerError('INVALID_INPUT', 'unknown argument contract');
  }
}

export async function run(argv) {
  if (argv.length === 1 && argv[0] === '--help') {
    stdout.write(help());
    return;
  }
  requireCondition(argv.length >= 3 && argv[0] === '--state', 'INVALID_INPUT', 'a state file and operation are required');
  const [, path, command, ...args] = argv;
  requireCondition(operations.has(command), 'INVALID_INPUT', 'unknown operation');
  const [kind, method] = operations.get(command);
  const parsed = await argumentsFor(kind, args);
  const service = new TelemetryLedger(path);
  const result = service[method](...parsed);
  stdout.write(JSON.stringify(result, null, 2) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2)).catch((error) => {
    const result = {
      code: error instanceof LedgerError ? error.code : (error.code ?? 'IO_FAILURE'),
      message: error.message,
      details: error.details ?? {},
    };
    stderr.write(JSON.stringify(result) + '\n');
    process.exitCode = 1;
  });
}
