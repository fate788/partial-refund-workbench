import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createState, execute, snapshot } from '../shared/refund.mjs';

const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 256;
const MAX_STATE_BYTES = 512 * 1024;

export class ServiceError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function sessionMissing() {
  return new ServiceError(401, 'session_required', '演练会话已失效，请重新进入工作台。');
}

function tokenDigest(token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(token)) return '';
  return createHash('sha256').update(token).digest('hex');
}

function randomToken() {
  return randomBytes(32).toString('base64url');
}

export function openStore(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 500;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      generation TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      state_json TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions (expires_at);
  `);

  const find = db.prepare('SELECT id, generation, state_json FROM sessions WHERE id = ? AND expires_at > ?');
  const write = db.prepare('UPDATE sessions SET state_json = ? WHERE id = ?');
  const replace = db.prepare('UPDATE sessions SET state_json = ?, generation = ? WHERE id = ?');
  const cleanup = db.prepare('DELETE FROM sessions WHERE expires_at <= ?');
  const count = db.prepare('SELECT COUNT(*) AS total FROM sessions');
  const insert = db.prepare('INSERT INTO sessions (id, generation, expires_at, state_json) VALUES (?, ?, ?, ?)');

  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function active(token) {
    const row = find.get(tokenDigest(token), Date.now());
    if (!row) throw sessionMissing();
    return row;
  }

  function start(token) {
    const known = find.get(tokenDigest(token), Date.now());
    if (known) return { token: null, state: snapshot(JSON.parse(known.state_json)) };

    return transaction(() => {
      const time = Date.now();
      cleanup.run(time);
      if (count.get().total >= MAX_SESSIONS) {
        throw new ServiceError(503, 'session_capacity', '演练会话已满，请稍后再试。');
      }
      const issued = randomToken();
      const state = createState();
      insert.run(tokenDigest(issued), randomToken(), time + SESSION_MS, JSON.stringify(state));
      return { token: issued, state: snapshot(state) };
    });
  }

  function apply(row, command) {
    const state = JSON.parse(row.state_json);
    const result = execute(state, command);
    const json = JSON.stringify(state);
    if (Buffer.byteLength(json) > MAX_STATE_BYTES) {
      throw new ServiceError(409, 'session_limit', '本会话的演练记录已满，可重置后继续。');
    }
    if (json !== row.state_json) write.run(json, row.id);
    return { result, state: snapshot(state) };
  }

  return {
    start,
    read(token) {
      return snapshot(JSON.parse(active(token).state_json));
    },
    reset(token) {
      return transaction(() => {
        const row = active(token);
        const state = createState();
        replace.run(JSON.stringify(state), randomToken(), row.id);
        return snapshot(state);
      });
    },
    request(token, command) {
      return transaction(() => apply(active(token), command));
    },
    delivery(token) {
      const { id, generation } = active(token);
      return { id, generation };
    },
    callback(session, command) {
      return transaction(() => {
        const row = find.get(session.id, Date.now());
        if (!row || row.generation !== session.generation) {
          throw new ServiceError(409, 'session_expired', '该支付通知对应的演练会话已失效。');
        }
        return apply(row, command);
      });
    },
    close() {
      db.close();
    },
    ttlSeconds: SESSION_MS / 1000,
  };
}
