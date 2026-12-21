import { randomUUID } from 'node:crypto';
import { closeSync, constants, lstatSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { time, UserError } from './config.js';

const esiConcurrency = 6;
const backgroundConcurrency = 4;
export const esiStartInterval = 300;
const publicKey = (key) => key.startsWith('public:') || key.startsWith('sde:');

function openDatabase(directory, name, synchronous) {
  const path = join(directory, name);
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  closeSync(fd);
  const file = lstatSync(path);
  if (!file.isFile() || (file.mode & 0o077) || file.uid !== process.getuid()) {
    throw new UserError('The EVE state database must be owned by your user and have mode 0600.');
  }
  const db = new DatabaseSync(path, { timeout: 2_000 });
  const [major, minor, patch] = db.prepare('SELECT sqlite_version() AS version').get().version.split('.').map(Number);
  // Only enable WAL on versions with the WAL-reset corruption fix.
  const safeWal = major > 3 || minor > 51 || (minor === 51 && patch >= 3)
    || (minor === 50 && patch >= 7) || (minor === 44 && patch >= 6);
  db.exec(safeWal ? `PRAGMA journal_mode = WAL; PRAGMA synchronous = ${synchronous};`
    : 'PRAGMA journal_mode = PERSIST; PRAGMA synchronous = FULL;');
  return db;
}

export class State {
  constructor(directory, metrics) {
    this.metrics = metrics;
    mkdirSync(directory, { mode: 0o700, recursive: true });
    const dir = lstatSync(directory);
    if (!dir.isDirectory() || (dir.mode & 0o077) || dir.uid !== process.getuid()) {
      throw new UserError('The EVE state directory must be owned by your user and have mode 0700.');
    }
    this.db = openDatabase(directory, 'state.sqlite', 'FULL');
    this.cacheDb = openDatabase(directory, 'public-cache.sqlite', 'NORMAL');
    this.cacheDb.exec(`
      CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS request_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT, request_key TEXT NOT NULL, background INTEGER NOT NULL,
        history INTEGER NOT NULL, expires INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS request_permit (
        id INTEGER PRIMARY KEY, request_key TEXT NOT NULL UNIQUE, background INTEGER NOT NULL, expires INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS request_pace (id INTEGER PRIMARY KEY, global_at INTEGER NOT NULL, history_at INTEGER NOT NULL);
      INSERT OR IGNORE INTO request_pace VALUES (1, 0, 0);
      CREATE TABLE IF NOT EXISTS static_lease (key TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL);
    `);
    this.db.exec(`
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS lease (id INTEGER PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL);
      INSERT OR IGNORE INTO lease VALUES (1, '', 0);
      CREATE TABLE IF NOT EXISTS trade_history (
        owner TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY (owner, kind, id)
      );
    `);
    for (const db of [this.db, this.cacheDb]) {
      db.prepare('DELETE FROM state WHERE expires > 0 AND expires < ?').run(Date.now() - 30 * time.day);
    }
  }

  get(key) {
    const started = performance.now();
    const select = (db) => db.prepare('SELECT value FROM state WHERE key = ?').get(key);
    const row = (publicKey(key) && select(this.cacheDb)) || select(this.db);
    const value = row && JSON.parse(row.value);
    this.metrics?.record('database_read', started);
    return value;
  }

  getFresh(key, now) {
    const started = performance.now();
    const select = (db) => db.prepare('SELECT value FROM state WHERE key = ? AND expires > ?').get(key, now);
    const row = (publicKey(key) && select(this.cacheDb)) || select(this.db);
    const value = row && JSON.parse(row.value);
    this.metrics?.record('database_read', started);
    return value;
  }

  set(key, value, expires = 0) {
    const started = performance.now();
    const db = publicKey(key) ? this.cacheDb : this.db;
    db.prepare('INSERT OR REPLACE INTO state VALUES (?, ?, ?)').run(key, JSON.stringify(value), expires);
    if (!db.isTransaction) this.metrics?.record(db === this.db ? 'database_autocommit' : 'database_public_cache_write', started);
  }

  remove(key) {
    if (publicKey(key)) this.cacheDb.prepare('DELETE FROM state WHERE key = ?').run(key);
    this.db.prepare('DELETE FROM state WHERE key = ?').run(key);
  }

  transaction(work, db = this.db) {
    if (db.isTransaction) return work();
    const started = performance.now();
    db.exec('BEGIN IMMEDIATE');
    this.metrics?.record(db === this.db ? 'database_write_lock' : 'database_scheduler_lock', started);
    try {
      const result = work();
      const commit = performance.now();
      db.exec('COMMIT');
      this.metrics?.record(db === this.db ? 'database_write_commit' : 'database_scheduler_commit', commit);
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    } finally {
      this.metrics?.record(db === this.db ? 'database_write_transaction' : 'database_scheduler_transaction', started);
    }
  }

  enqueueEsi(key, background, history, expires) {
    return this.cacheDb.prepare('INSERT INTO request_queue (request_key, background, history, expires) VALUES (?, ?, ?, ?)')
      .run(key, Number(background), Number(history), expires).lastInsertRowid;
  }

  promoteEsi(id) {
    this.cacheDb.prepare('UPDATE request_queue SET background = 0 WHERE id = ? AND background = 1').run(id);
  }

  esiPace() {
    return this.cacheDb.prepare('SELECT global_at, history_at FROM request_pace WHERE id = 1').get();
  }

  claimEsi(id, now) {
    const db = this.cacheDb;
    const nextInLine = (at) => {
      const pace = this.esiPace();
      if (pace.global_at > at) return null;
      const active = db.prepare('SELECT COUNT(*) AS total, SUM(background) AS background FROM request_permit WHERE expires > ?').get(at);
      if (active.total >= esiConcurrency) return null;
      return db.prepare(`
        SELECT q.id, q.request_key, q.history, q.background FROM request_queue q
        WHERE q.expires > ? AND q.history <= ? AND q.background <= ?
          AND NOT EXISTS (SELECT 1 FROM request_permit p WHERE p.request_key = q.request_key AND p.expires > ?)
        ORDER BY q.background, q.id LIMIT 1
      `).get(at, Number(pace.history_at <= at), Number((active.background ?? 0) < backgroundConcurrency), at);
    };
    if (nextInLine(now)?.id !== id) return false;
    return this.transaction(() => {
      const at = Date.now();
      const next = nextInLine(at);
      if (next?.id !== id) return false;
      db.prepare('DELETE FROM request_queue WHERE expires <= ?').run(at);
      db.prepare('DELETE FROM request_permit WHERE expires <= ?').run(at);
      this.dequeueEsi(id);
      db.prepare('INSERT INTO request_permit VALUES (?, ?, ?, ?)').run(id, next.request_key, next.background, at + 30 * time.second);
      db.prepare('UPDATE request_pace SET global_at = ?, history_at = max(history_at, ?) WHERE id = 1')
        .run(at + esiStartInterval, next.history ? at + time.second : 0);
      return true;
    }, db);
  }

  dequeueEsi(id) {
    this.cacheDb.prepare('DELETE FROM request_queue WHERE id = ?').run(id);
  }

  releaseEsi(id) {
    this.cacheDb.prepare('DELETE FROM request_permit WHERE id = ?').run(id);
  }

  queueLengths(now) {
    const counts = (table) => this.cacheDb.prepare(`SELECT SUM(1 - background) AS foreground, SUM(background) AS background
      FROM ${table} WHERE expires > ?`).get(now);
    const waiting = counts('request_queue');
    const active = counts('request_permit');
    return { foreground: waiting.foreground ?? 0, background: waiting.background ?? 0,
      in_flight_foreground: active.foreground ?? 0, in_flight_background: active.background ?? 0,
      max_in_flight: esiConcurrency, max_in_flight_background: backgroundConcurrency };
  }

  databaseModes() {
    const mode = (db) => ({
      journal_mode: db.prepare('PRAGMA journal_mode').get().journal_mode,
      synchronous: ['off', 'normal', 'full', 'extra'][db.prepare('PRAGMA synchronous').get().synchronous],
    });
    return { durable_state: mode(this.db), public_cache_and_scheduler: mode(this.cacheDb) };
  }

  async staticExclusive(key, work) {
    const owner = randomUUID();
    const read = this.cacheDb.prepare('SELECT expires FROM static_lease WHERE key = ?');
    const acquire = this.cacheDb.prepare(`INSERT INTO static_lease VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET owner = excluded.owner, expires = excluded.expires WHERE static_lease.expires <= ?`);
    const started = performance.now();
    while (true) {
      const now = Date.now();
      const lease = read.get(key);
      if (!(lease?.expires > now) && acquire.run(key, owner, now + 15 * time.second, now).changes) break;
      if (performance.now() - started >= 8 * time.second) {
        throw new UserError('A CCP static-data lookup is already in progress.',
          { code: 'STATIC_BUSY', retryAt: lease?.expires > now ? lease.expires : now + time.second });
      }
      await sleep(50);
    }
    this.metrics?.record('static_queue', started);
    try {
      return await work();
    } finally {
      this.cacheDb.prepare('DELETE FROM static_lease WHERE key = ? AND owner = ?').run(key, owner);
    }
  }

  regionalJobIds() {
    return this.db.prepare("SELECT key FROM state WHERE key GLOB 'market-scan:job:*' AND expires > ?").all(Date.now())
      .map(({ key }) => Number(key.slice('market-scan:job:'.length)));
  }

  pruneRegionalSnapshots(now) {
    this.db.prepare("DELETE FROM state WHERE key GLOB 'market-scan:snapshot*' AND expires <= ?").run(now);
  }

  characters(clientId) {
    return this.db.prepare('SELECT value FROM state WHERE instr(key, ?) = 1').all(`auth:${clientId}:`)
      .map((row) => JSON.parse(row.value));
  }

  retain(owner, kind, entries) {
    if (!entries.length) return;
    const insert = this.db.prepare('INSERT OR IGNORE INTO trade_history VALUES (?, ?, ?, ?)');
    this.transaction(() => {
      for (const [id, value] of entries) insert.run(owner, kind, id, JSON.stringify(value));
    });
  }

  history(owner, kind) {
    return this.db.prepare('SELECT value FROM trade_history WHERE owner = ? AND kind = ?').all(owner, kind)
      .map(({ value }) => JSON.parse(value));
  }

  hasHistory(owner, kind, id) {
    return Boolean(this.db.prepare('SELECT 1 FROM trade_history WHERE owner = ? AND kind = ? AND id = ?').get(owner, kind, id));
  }

  hasAllHistory(owner, kind, entries) {
    if (!entries.length) return true;
    const select = this.db.prepare('SELECT 1 FROM trade_history WHERE owner = ? AND kind = ? AND id = ?');
    return entries.every(([id]) => select.get(owner, kind, id));
  }

  clearCharacter() {
    this.transaction(() => {
      this.set('auth:epoch', (this.get('auth:epoch') || 0) + 1);
      this.remove('character');
      this.db.exec("DELETE FROM state WHERE key GLOB 'auth:*:*'; DELETE FROM trade_history;");
      this.db.prepare("DELETE FROM state WHERE key GLOB 'private:*' AND expires <= ?").run(Date.now());
      // Drop private data while keeping CCP's expiry if the same character logs back in.
      this.db.exec(`
        UPDATE state SET value = json_object('expires', expires, 'discarded', json('true'))
        WHERE key GLOB 'private:*' AND json_type(value, '$.body') IS NOT NULL
      `);
    });
  }

  close() {
    this.cacheDb.close();
    this.db.close();
  }

  async exclusive(work) {
    // Serialize credential rotation and the associated authorization changes.
    const owner = randomUUID();
    const acquire = this.db.prepare('UPDATE lease SET owner = ?, expires = ? WHERE id = 1 AND expires <= ?');
    const deadline = Date.now() + 15 * time.second;
    while (true) {
      const now = Date.now();
      if (acquire.run(owner, now + time.minute, now).changes) break;
      if (now >= deadline) throw new UserError('Another state operation is still in progress.', { code: 'STATE_BUSY', retryAt: now + time.second });
      await sleep(100);
    }
    try {
      return await work();
    } finally {
      this.db.prepare("UPDATE lease SET owner = '', expires = 0 WHERE id = 1 AND owner = ?").run(owner);
    }
  }
}
