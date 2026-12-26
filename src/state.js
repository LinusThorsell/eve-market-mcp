import { randomUUID } from 'node:crypto';
import { closeSync, constants, lstatSync, mkdirSync, openSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { compatibilityDate, time, UserError } from './config.js';

export const esiConcurrency = 6;
export const backgroundConcurrency = 4;
export const esiStartInterval = 300;
const publicKey = (key) => key.startsWith('public:') || key.startsWith('sde:') || key.startsWith('market-index:');
const cacheObjects = ['state', 'request_queue', 'request_permit', 'request_pace', 'static_lease', 'market_history_index',
  'market_history_universe', 'market_history_priority'];
const stateObjects = ['state', 'lease', 'trade_history', 'trading_observations', 'trading_event_stream',
  'trading_events_owner_sequence', 'operations_log', 'operations_log_at'];

export function isStateBusy(error) {
  return error?.code === 'ERR_SQLITE_ERROR' && [5, 6].includes(error.errcode & 255);
}

function hasSchema(db, objects) {
  const placeholders = objects.map(() => '?').join(', ');
  return db.prepare(`SELECT count(*) AS count FROM sqlite_schema WHERE name IN (${placeholders})`).get(...objects).count === objects.length;
}

function hasQueueColumn(db, column) {
  return Boolean(db.prepare("SELECT 1 FROM pragma_table_info('request_queue') WHERE name = ?").get(column));
}

function openDatabase(directory, name, synchronous) {
  const path = join(directory, name);
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  closeSync(fd);
  const file = lstatSync(path);
  if (!file.isFile() || (file.mode & 0o077) || file.uid !== process.getuid()) {
    throw new UserError('The EVE state database must be owned by your user and have mode 0600.');
  }
  const db = new DatabaseSync(path, { timeout: 2_000 });
  try {
    const [major, minor, patch] = db.prepare('SELECT sqlite_version() AS version').get().version.split('.').map(Number);
    // Only enable WAL on versions with the WAL-reset corruption fix.
    const safeWal = major > 3 || minor > 51 || (minor === 51 && patch >= 3)
      || (minor === 50 && patch >= 7) || (minor === 44 && patch >= 6);
    const mode = safeWal ? 'wal' : 'persist';
    if (db.prepare('PRAGMA journal_mode').get().journal_mode !== mode) db.exec(`PRAGMA journal_mode = ${mode};`);
    db.exec(`PRAGMA synchronous = ${safeWal ? synchronous : 'FULL'};`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export class State {
  constructor(directory, metrics) {
    this.metrics = metrics;
    this.directory = directory;
    mkdirSync(directory, { mode: 0o700, recursive: true });
    const dir = lstatSync(directory);
    if (!dir.isDirectory() || (dir.mode & 0o077) || dir.uid !== process.getuid()) {
      throw new UserError('The EVE state directory must be owned by your user and have mode 0700.');
    }
    this.db = openDatabase(directory, 'state.sqlite', 'FULL');
    try {
      this.cacheDb = openDatabase(directory, 'public-cache.sqlite', 'NORMAL');
      this.db.exec('PRAGMA secure_delete = ON;');
      this.initializeCache();
      this.initializeState();
    } catch (error) {
      this.cacheDb?.close();
      this.db.close();
      throw error;
    }
  }

  initializeCache() {
    const ready = () => hasSchema(this.cacheDb, cacheObjects)
      && hasQueueColumn(this.cacheDb, 'regional') && hasQueueColumn(this.cacheDb, 'queued_at')
      && this.cacheDb.prepare('SELECT 1 FROM request_pace WHERE id = 1').get();
    if (ready()) return;
    this.transaction(() => {
      if (ready()) return;
      this.cacheDb.exec(`
        CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS request_queue (
          id INTEGER PRIMARY KEY AUTOINCREMENT, request_key TEXT NOT NULL, background INTEGER NOT NULL,
          history INTEGER NOT NULL, expires INTEGER NOT NULL, regional INTEGER NOT NULL DEFAULT 0, queued_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS request_permit (
          id INTEGER PRIMARY KEY, request_key TEXT NOT NULL UNIQUE, background INTEGER NOT NULL, expires INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS request_pace (id INTEGER PRIMARY KEY, global_at INTEGER NOT NULL, history_at INTEGER NOT NULL);
        INSERT OR IGNORE INTO request_pace VALUES (1, 0, 0);
        CREATE TABLE IF NOT EXISTS static_lease (key TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS market_history_index (
          region_id INTEGER NOT NULL, type_id INTEGER NOT NULL, expires INTEGER NOT NULL, fresh_until INTEGER NOT NULL,
          status TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (region_id, type_id)
        );
        CREATE TABLE IF NOT EXISTS market_history_universe (
          region_id INTEGER NOT NULL, type_id INTEGER NOT NULL, priority REAL NOT NULL, PRIMARY KEY (region_id, type_id)
        );
        CREATE TABLE IF NOT EXISTS market_history_priority (
          region_id INTEGER NOT NULL, type_id INTEGER NOT NULL, weight INTEGER NOT NULL, until INTEGER NOT NULL, PRIMARY KEY (region_id, type_id)
        );
      `);
      if (!hasQueueColumn(this.cacheDb, 'regional')) this.cacheDb.exec('ALTER TABLE request_queue ADD COLUMN regional INTEGER NOT NULL DEFAULT 0');
      if (!hasQueueColumn(this.cacheDb, 'queued_at')) this.cacheDb.exec('ALTER TABLE request_queue ADD COLUMN queued_at INTEGER NOT NULL DEFAULT 0');
    }, this.cacheDb);
  }

  initializeState() {
    const ready = () => hasSchema(this.db, stateObjects) && this.db.prepare('SELECT 1 FROM lease WHERE id = 1').get();
    if (ready()) return;
    this.transaction(() => {
      if (ready()) return;
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS lease (id INTEGER PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL);
        INSERT OR IGNORE INTO lease VALUES (1, '', 0);
        CREATE TABLE IF NOT EXISTS trade_history (
          owner TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL,
          PRIMARY KEY (owner, kind, id)
        );
        CREATE INDEX IF NOT EXISTS trading_observations ON trade_history(kind)
          WHERE kind IN ('competition', 'portfolio_snapshot', 'inventory_observation', 'quote_observation');
        CREATE TABLE IF NOT EXISTS trading_event_stream (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, event_id TEXT NOT NULL,
          observed_at TEXT NOT NULL, value TEXT NOT NULL, UNIQUE (owner, event_id)
        );
        CREATE INDEX IF NOT EXISTS trading_events_owner_sequence ON trading_event_stream(owner, sequence);
        CREATE TABLE IF NOT EXISTS operations_log (at INTEGER NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS operations_log_at ON operations_log(at);
      `);
    });
  }

  pruneExpiredState(now) {
    const cutoff = now - 30 * time.day;
    if (this.regionalActive(now)) return;
    for (const db of [this.db, this.cacheDb]) {
      if (!db.prepare('SELECT 1 FROM state WHERE expires > 0 AND expires < ? LIMIT 1').get(cutoff)) continue;
      db.prepare('DELETE FROM state WHERE rowid IN (SELECT rowid FROM state WHERE expires > 0 AND expires < ? LIMIT 250)').run(cutoff);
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

  readSnapshot(work) {
    if (this.db.isTransaction) return work();
    this.db.exec('BEGIN DEFERRED');
    try {
      const value = work();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  enqueueEsi(key, background, history, expires, regional = false) {
    return this.cacheDb.prepare('INSERT INTO request_queue (request_key, background, history, expires, regional, queued_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(key, Number(background), Number(history), expires, Number(regional), Date.now()).lastInsertRowid;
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
        ORDER BY q.background, q.regional DESC, q.id LIMIT 1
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
    const oldest = this.cacheDb.prepare('SELECT min(queued_at) AS time FROM request_queue WHERE queued_at > 0 AND expires > ?').get(now).time;
    return { foreground: waiting.foreground ?? 0, background: waiting.background ?? 0,
      in_flight_foreground: active.foreground ?? 0, in_flight_background: active.background ?? 0,
      max_in_flight: esiConcurrency, max_in_flight_background: backgroundConcurrency,
      waiting_regional: this.cacheDb.prepare('SELECT COUNT(*) AS count FROM request_queue WHERE regional = 1 AND expires > ?').get(now).count,
      oldest_queued_at: oldest === null ? null : new Date(oldest).toISOString() };
  }

  recordOperation(kind, value, at = Date.now()) {
    this.db.prepare('INSERT INTO operations_log VALUES (?, ?, ?)').run(at, kind, JSON.stringify(value));
  }

  operationsSince(since) {
    return this.db.prepare('SELECT at, kind, value FROM operations_log WHERE at >= ? ORDER BY at')
      .all(since).map((row) => ({ ...row, value: JSON.parse(row.value) }));
  }

  latestOperationBefore(kind, before) {
    const row = this.db.prepare('SELECT at, value FROM operations_log WHERE kind = ? AND at < ? ORDER BY at DESC LIMIT 1')
      .get(kind, before);
    return row && { at: row.at, ...JSON.parse(row.value) };
  }

  databaseSizes() {
    return Object.fromEntries(['state.sqlite', 'public-cache.sqlite'].map((file) => [file,
      ['', '-wal', '-journal'].reduce((sum, suffix) => sum + (statSync(join(this.directory, file + suffix), { throwIfNoEntry: false })?.size ?? 0), 0)]));
  }

  regionalActive(now = Date.now()) {
    return this.get('market-scan:active')?.until > now;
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

  marketHistoryCoverage(region) {
    return this.cacheDb.prepare('SELECT type_id, expires, fresh_until, status FROM market_history_index WHERE region_id = ?').all(region);
  }

  marketHistoryCacheKeys(region, after) {
    const prefix = `public:${compatibilityDate}:/markets/${region}/history/?type_id=`;
    const select = (db) => db.prepare("SELECT key FROM state WHERE key > ? AND key < ? AND key GLOB '*[0-9]' ORDER BY key LIMIT 96")
      .all(after || prefix, prefix + '\uffff');
    return [...new Set([this.cacheDb, this.db].flatMap((db) => select(db).map(({ key }) => key)))]
      .filter((key) => key.startsWith(prefix) && /^\d+$/.test(key.slice(prefix.length))).sort().slice(0, 96);
  }

  marketHistoryEntries(region, types) {
    return this.cacheDb.prepare(`SELECT h.value FROM json_each(?) ids JOIN market_history_index h ON h.type_id = ids.value
      WHERE h.region_id = ? AND h.status = 'available'`).all(JSON.stringify(types), region).map(({ value }) => JSON.parse(value));
  }

  marketHistoryEntry(region, type) {
    const row = this.cacheDb.prepare('SELECT value FROM market_history_index WHERE region_id = ? AND type_id = ?').get(region, type);
    return row && JSON.parse(row.value);
  }

  saveMarketHistory(region, type, entry) {
    this.cacheDb.prepare(`INSERT INTO market_history_index VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(region_id, type_id) DO UPDATE SET expires = excluded.expires, fresh_until = excluded.fresh_until,
        status = excluded.status, value = excluded.value
      WHERE excluded.expires >= market_history_index.expires AND excluded.value <> market_history_index.value`)
      .run(region, type, entry.expires, Date.parse(entry.freshness?.expires_at) || 0, entry.status, JSON.stringify(entry));
  }

  marketIndexRegions() {
    return this.cacheDb.prepare('SELECT DISTINCT region_id FROM market_history_index').all().map(({ region_id }) => region_id);
  }

  saveMarketUniverse(region, generation, products) {
    const key = `market-index:universe:${region}`;
    this.transaction(() => {
      if (this.get(key)?.generation === generation) return;
      this.cacheDb.prepare('DELETE FROM market_history_universe WHERE region_id = ?').run(region);
      const insert = this.cacheDb.prepare('INSERT INTO market_history_universe VALUES (?, ?, ?)');
      for (const [type, weight] of products) insert.run(region, type, weight);
      this.set(key, { generation, size: products.size });
    }, this.cacheDb);
  }

  prioritizeMarketHistory(region, types, weight) {
    if (!types.length) return;
    const now = Date.now();
    const until = now + time.day;
    this.transaction(() => {
      const insert = this.cacheDb.prepare(`INSERT INTO market_history_priority VALUES (?, ?, ?, ?)
        ON CONFLICT(region_id, type_id) DO UPDATE SET weight = excluded.weight, until = excluded.until
        WHERE market_history_priority.until <= ? OR excluded.weight > market_history_priority.weight
          OR (market_history_priority.weight = excluded.weight AND market_history_priority.until < ?)`);
      for (const type of types) insert.run(region, type, weight, until, now, now + time.hour);
    }, this.cacheDb);
  }

  marketHistoryWork(region, now, limit = 48) {
    const select = (order, size) => this.cacheDb.prepare(`
      SELECT u.type_id FROM market_history_universe u
      LEFT JOIN market_history_index h ON h.region_id = u.region_id AND h.type_id = u.type_id
      LEFT JOIN market_history_priority p ON p.region_id = u.region_id AND p.type_id = u.type_id AND p.until > ?
      WHERE u.region_id = ? AND (h.expires IS NULL OR h.expires <= ?)
      ORDER BY ${order} LIMIT ?
    `).all(now, region, now, size).map(({ type_id }) => type_id);
    const broad = select('COALESCE(h.expires, 0), u.type_id', Math.max(1, Math.floor(limit / 4)));
    const relevant = select('COALESCE(p.weight, 0) DESC, u.priority DESC, COALESCE(h.expires, 0), u.type_id', limit);
    // Interleave a quarter of slots for overdue and unseen items, independent of spread and priority.
    const result = new Set();
    for (let i = 0; result.size < limit && (i < relevant.length || Math.floor(i / 3) < broad.length); i++) {
      if (i % 3 === 0 && broad[Math.floor(i / 3)] !== undefined) result.add(broad[Math.floor(i / 3)]);
      if (result.size < limit && relevant[i] !== undefined) result.add(relevant[i]);
    }
    return [...result].map((type_id) => ({ type_id }));
  }

  marketUniverseCoverage(region, now) {
    return this.cacheDb.prepare(`SELECT count(*) AS eligible, count(h.type_id) AS examined,
      count(*) FILTER(WHERE h.status = 'available' AND h.fresh_until > ?) AS fresh,
      count(*) FILTER(WHERE h.status = 'available' AND h.fresh_until <= ?) AS stale,
      count(*) FILTER(WHERE h.status IN ('empty','missing')) AS no_usable_history,
      count(*) FILTER(WHERE h.expires IS NULL OR h.expires <= ?) AS due,
      min(h.expires) FILTER(WHERE h.expires <= ?) AS oldest_overdue
      FROM market_history_universe u LEFT JOIN market_history_index h ON u.region_id = h.region_id AND u.type_id = h.type_id
      WHERE u.region_id = ?`).get(now, now, now, now, region);
  }

  marketIndexLease(region, job, now) {
    return this.transaction(() => {
      const current = this.get(`market-index:job:${region}`);
      if (current?.lease_until > now || current?.retry_until > now) return false;
      this.set(`market-index:job:${region}`, job, now + time.day);
      return true;
    }, this.cacheDb);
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

  recentSalesByDay(owner, station, since) {
    return this.db.prepare(`SELECT json_extract(value, '$.type_id') AS type_id,
      substr(json_extract(value, '$.date'), 1, 10) AS day, SUM(json_extract(value, '$.quantity')) AS units
      FROM trade_history WHERE owner = ? AND kind = 'transaction'
        AND json_extract(value, '$.date') >= ? AND CAST(json_extract(value, '$.location_id') AS TEXT) = ?
        AND json_extract(value, '$.is_buy') = 0 AND COALESCE(json_extract(value, '$.is_personal'), 1) <> 0
      GROUP BY type_id, day ORDER BY type_id, units`).all(owner, since, String(station));
  }

  eventPage(owner, events, cursor, since, limit, epoch) {
    const seen = new Set(this.db.prepare('SELECT event_id FROM trading_event_stream WHERE owner = ?').all(owner).map(({ event_id }) => event_id));
    const unseen = events.filter(({ event_id }) => !seen.has(event_id));
    return this.transaction(() => {
      if ((this.get('auth:epoch') ?? 0) !== epoch) throw new UserError('EVE authorization changed during event synchronization.',
        { code: 'AUTHORIZATION_CHANGED' });
      const insert = this.db.prepare('INSERT OR IGNORE INTO trading_event_stream (owner,event_id,observed_at,value) VALUES (?,?,?,?)');
      for (const event of unseen) insert.run(owner, event.event_id, event.observed_at, JSON.stringify(event));
      const high = this.db.prepare('SELECT COALESCE(max(sequence),0) AS highest FROM trading_event_stream WHERE owner = ?').get(owner).highest;
      const baseline = cursor?.baseline ?? high;
      const after = cursor?.sequence ?? 0;
      const legacy = cursor?.at ?? null;
      const rows = this.db.prepare(`SELECT sequence,value FROM trading_event_stream WHERE owner = ? AND sequence > ?
        AND (sequence > ? OR (observed_at >= ? AND (? IS NULL OR observed_at > ? OR event_id > ?) ))
        ORDER BY sequence LIMIT ?`)
        .all(owner, after, baseline, since, legacy, legacy, cursor?.event_id ?? '', limit + 1);
      const records = rows.slice(0, limit);
      return { rows: records.map(({ value }) => JSON.parse(value)), baseline,
        sequence: records.at(-1)?.sequence ?? Math.max(high, after), has_more: rows.length > limit };
    });
  }

  hasHistory(owner, kind, id) {
    return Boolean(this.db.prepare('SELECT 1 FROM trade_history WHERE owner = ? AND kind = ? AND id = ?').get(owner, kind, id));
  }

  tradingObservationCounts() {
    return Object.fromEntries(this.db.prepare(`SELECT kind, COUNT(*) AS count FROM trade_history
      WHERE kind IN ('competition', 'portfolio_snapshot', 'inventory_observation', 'quote_observation') GROUP BY kind`)
      .all().map(({ kind, count }) => [kind, count]));
  }

  hasAllHistory(owner, kind, entries) {
    if (!entries.length) return true;
    const select = this.db.prepare('SELECT 1 FROM trade_history WHERE owner = ? AND kind = ? AND id = ?');
    return entries.every(([id]) => select.get(owner, kind, id));
  }

  saveCursor(key, value, expires) {
    this.transaction(() => {
      this.db.prepare("DELETE FROM state WHERE expires <= ? AND (key GLOB 'private:scan-cursor:*' OR key GLOB 'private:event-cursor:*')")
        .run(Date.now());
      this.set(key, value, expires);
    });
  }

  observeOrderCompetition(owner, observation, epoch) {
    const key = `private:competition:${owner}:${observation.order_id}`;
    const saved = this.get(key);
    const unchanged = (previous) => previous?.competitive === observation.competitive
      && previous.competitor_price_isk === observation.competitor_price_isk;
    if (unchanged(saved) || saved?.checked_at >= observation.checked_at) return saved;
    return this.transaction(() => {
      if ((this.get('auth:epoch') ?? 0) !== epoch) return null;
      const current = this.get(key);
      if (unchanged(current) || current?.checked_at >= observation.checked_at) return current;
      const state = { ...observation, since_at: current?.competitive === observation.competitive
        ? current.since_at ?? current.checked_at : observation.checked_at };
      this.set(key, state, Date.now() + 120 * time.day);
      if (current && current.competitive !== observation.competitive) this.retain(owner, 'competition', [[
        `${observation.order_id}:${observation.checked_at}:${observation.competitive}`, observation,
      ]]);
      if (current?.competitor_price_isk != null && observation.competitor_price_isk != null
          && current.competitor_price_isk !== observation.competitor_price_isk) {
        this.retain(owner, 'quote_observation', [[`${observation.order_id}:${observation.checked_at}`, {
          ...observation, previous_competitor_price_isk: current.competitor_price_isk,
        }]]);
      }
      return state;
    });
  }

  observeInventory(owner, groups, checkedAt, epoch, ownership) {
    if (!checkedAt) return;
    const key = `private:inventory-observation:${owner}:${ownership}`;
    if (this.get(key)?.checked_at >= checkedAt) return;
    this.transaction(() => {
      if ((this.get('auth:epoch') ?? 0) !== epoch) return;
      const prior = this.get(key);
      if (prior?.checked_at >= checkedAt) return;
      const hash = ({ type_id, location_id, ownership }) => `${type_id}:${location_id}:${ownership}`;
      if (prior) {
        const amounts = new Map(prior.groups.map((group) => [hash(group), group.quantity]));
        this.retain(owner, 'inventory_observation', groups.map((group) => [hash(group), group])
          .filter(([id, group]) => group.quantity > (amounts.get(id) ?? 0))
          .map(([id, group]) => [`${checkedAt}:${id}`, { ...group, quantity: group.quantity - (amounts.get(id) ?? 0), checked_at: checkedAt }]));
      }
      this.set(key, { checked_at: checkedAt, groups }, Date.now() + 120 * time.day);
    });
  }

  clearCharacter() {
    this.transaction(() => {
      this.set('auth:epoch', (this.get('auth:epoch') || 0) + 1);
      this.remove('character');
      this.db.exec(`DELETE FROM state WHERE key GLOB 'private:scan-cursor:*' OR key GLOB 'private:event-cursor:*'
        OR key GLOB 'private:competition:*' OR key GLOB 'private:inventory-observation:*'
        OR key GLOB 'private:order-observations:*' OR key GLOB 'private:ledger-source:*'`);
      this.db.exec("DELETE FROM state WHERE key GLOB 'auth:*:*'; DELETE FROM trade_history; DELETE FROM trading_event_stream;");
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
      try {
        if (acquire.run(owner, now + time.minute, now).changes) break;
      } catch (error) {
        if (!isStateBusy(error)) throw error;
      }
      if (Date.now() >= deadline) throw new UserError('Another state operation is still in progress.',
        { code: 'STATE_BUSY', retryAt: Date.now() + time.second });
      await sleep(100);
    }
    try {
      return await work();
    } finally {
      this.db.prepare("UPDATE lease SET owner = '', expires = 0 WHERE id = 1 AND owner = ?").run(owner);
    }
  }
}
