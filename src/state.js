import { randomUUID } from 'node:crypto';
import { closeSync, constants, lstatSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { time, UserError } from './config.js';

export class State {
  constructor(directory, metrics) {
    this.metrics = metrics;
    mkdirSync(directory, { mode: 0o700, recursive: true });
    const dir = lstatSync(directory);
    if (!dir.isDirectory() || (dir.mode & 0o077) || dir.uid !== process.getuid()) {
      throw new UserError('The EVE state directory must be owned by your user and have mode 0700.');
    }
    const path = join(directory, 'state.sqlite');
    const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    closeSync(fd);
    const file = lstatSync(path);
    if (!file.isFile() || (file.mode & 0o077) || file.uid !== process.getuid()) {
      throw new UserError('The EVE state database must be owned by your user and have mode 0600.');
    }
    this.db = new DatabaseSync(path, { timeout: 2_000 });
    this.db.exec(`
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS lease (id INTEGER PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL);
      INSERT OR IGNORE INTO lease VALUES (1, '', 0);
      CREATE TABLE IF NOT EXISTS esi_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT, background INTEGER NOT NULL, history INTEGER NOT NULL, expires INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS trade_history (
        owner TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY (owner, kind, id)
      );
    `);
    this.db.prepare('DELETE FROM state WHERE expires > 0 AND expires < ?').run(Date.now() - 30 * time.day);
  }

  get(key) {
    const started = performance.now();
    const row = this.db.prepare('SELECT value FROM state WHERE key = ?').get(key);
    const value = row && JSON.parse(row.value);
    this.metrics?.record('database_read', started);
    return value;
  }

  set(key, value, expires = 0) {
    this.db.prepare('INSERT OR REPLACE INTO state VALUES (?, ?, ?)').run(key, JSON.stringify(value), expires);
  }

  remove(key) {
    this.db.prepare('DELETE FROM state WHERE key = ?').run(key);
  }

  transaction(work) {
    if (this.db.isTransaction) return work();
    const started = performance.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.metrics?.record('database_write_transaction', started);
    }
  }

  enqueueEsi(background, history, expires) {
    return this.db.prepare('INSERT INTO esi_queue (background, history, expires) VALUES (?, ?, ?)')
      .run(Number(background), Number(history), expires).lastInsertRowid;
  }

  claimEsi(id, now) {
    const nextInLine = () => {
      if (this.get('esi:inflight')?.until > now || (this.get('pace:esi') || 0) > now) return null;
      const allowHistory = (this.get('pace:history') || 0) <= now;
      return this.db.prepare('SELECT id, history FROM esi_queue WHERE expires > ? AND history <= ? ORDER BY background, id LIMIT 1')
        .get(now, Number(allowHistory));
    };
    if (nextInLine()?.id !== id) return false;
    return this.transaction(() => {
      const next = nextInLine();
      if (next?.id !== id) return false;
      this.db.prepare('DELETE FROM esi_queue WHERE expires <= ?').run(now);
      this.dequeueEsi(id);
      const until = now + 30 * time.second;
      this.set('esi:inflight', { id, until }, until);
      this.set('pace:esi', now + 300, now + 300);
      if (next.history) this.set('pace:history', now + time.second, now + time.second);
      return true;
    });
  }

  dequeueEsi(id) {
    this.db.prepare('DELETE FROM esi_queue WHERE id = ?').run(id);
  }

  releaseEsi(id) {
    this.db.prepare("DELETE FROM state WHERE key = 'esi:inflight' AND json_extract(value, '$.id') = ?").run(id);
  }

  queueLengths(now) {
    const result = this.db.prepare('SELECT SUM(1 - background) AS foreground, SUM(background) AS background FROM esi_queue WHERE expires > ?').get(now);
    return { foreground: result.foreground ?? 0, background: result.background ?? 0 };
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
