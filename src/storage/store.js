import {
  closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { digest } from '../protocol/canonical.js';
import { LedgerError, requireCondition } from '../protocol/validation.js';
import { initialState, verifyState, auditEvent } from './state.js';

function syncDirectory(path) {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function durableWrite(path, content) {
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function removeIfPresent(path) {
  try {
    unlinkSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  }
}

function readJson(path, description) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new LedgerError('INTEGRITY_FAILURE', description + ' is unreadable', { kind: error.code ?? 'JSON' });
  }
}

export class Store {
  constructor(path) {
    this.path = resolve(path);
    this.directory = dirname(this.path);
    this.lockPath = this.path + '.lock';
  }

  read() {
    if (!existsSync(this.path)) {
      return initialState();
    }
    const wrapper = readJson(this.path, 'ledger snapshot');
    try {
      requireCondition(wrapper && wrapper.format === 'telemetry-trust-ledger/1' && wrapper.state
        && wrapper.checksum === digest(wrapper.state), 'INTEGRITY_FAILURE', 'ledger snapshot checksum mismatch');
      return verifyState(wrapper.state);
    } catch (error) {
      if (error instanceof LedgerError && error.code === 'INTEGRITY_FAILURE') {
        throw error;
      }
      throw new LedgerError('INTEGRITY_FAILURE', 'ledger snapshot structure is invalid');
    }
  }

  lock() {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const ownership = { pid: process.pid, token: randomUUID() };
    const temporary = this.lockPath + '.' + ownership.token + '.tmp';
    durableWrite(temporary, JSON.stringify(ownership));
    try {
      // The hard link atomically publishes a fully written owner record.
      linkSync(temporary, this.lockPath);
    } catch (error) {
      if (error.code === 'EEXIST') {
        throw new LedgerError('BUSY', 'ledger is locked by another writer');
      }
      throw error;
    } finally {
      removeIfPresent(temporary);
    }
    syncDirectory(this.directory);
    return ownership;
  }

  unlock(ownership) {
    const current = readJson(this.lockPath, 'ledger lock');
    requireCondition(current.token === ownership.token && current.pid === ownership.pid,
      'INTEGRITY_FAILURE', 'ledger lock ownership changed');
    unlinkSync(this.lockPath);
    syncDirectory(this.directory);
  }

  recoverLock() {
    const current = readJson(this.lockPath, 'ledger lock');
    requireCondition(Number.isSafeInteger(current.pid) && current.pid > 0 && typeof current.token === 'string',
      'INTEGRITY_FAILURE', 'ledger lock owner is invalid');
    let live = true;
    try {
      process.kill(current.pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') {
        live = false;
      } else {
        throw new LedgerError('BUSY', 'cannot establish that ledger writer has exited');
      }
    }
    requireCondition(!live, 'BUSY', 'ledger writer is still running');
    // Recovery also verifies the committed snapshot before removing a stale lock.
    const state = this.read();
    this.unlock(current);
    return { recovered: true, transactions: state.audit.length };
  }

  write(state) {
    verifyState(state);
    const wrapper = {
      format: 'telemetry-trust-ledger/1',
      checksum: digest(state),
      state,
    };
    const temporary = this.path + '.' + randomUUID() + '.tmp';
    try {
      durableWrite(temporary, JSON.stringify(wrapper));
      renameSync(temporary, this.path);
      syncDirectory(this.directory);
    } finally {
      removeIfPresent(temporary);
    }
  }

  transaction(action, input, now, operation) {
    const owner = this.lock();
    try {
      const state = this.read();
      const result = operation(state);
      auditEvent(state, { action, input, result, now });
      this.write(state);
      return result;
    } finally {
      this.unlock(owner);
    }
  }
}
