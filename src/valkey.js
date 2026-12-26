import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import Valkey from 'iovalkey';
import { time, UserError } from './config.js';
import { backgroundConcurrency, esiConcurrency, esiStartInterval } from './state.js';

const queueScript = readFileSync(new URL('./esi-queue.lua', import.meta.url), 'utf8');
const readFresh = `
  local value = redis.call('GET', KEYS[1])
  if value and tonumber(string.match(value, '^%d+')) <= tonumber(ARGV[1]) then return '' end
  return value
`;
const encode = (entry) => `${entry.expires}:${JSON.stringify(entry)}`;
const retention = (key) => key.endsWith(':failure') ? 0 : time.hour;

function unavailable() {
  return new UserError('The Valkey market cache and ESI queue are temporarily unavailable.',
    { code: 'ESI_CACHE_UNAVAILABLE', retryAt: Date.now() + 8 * time.second });
}

export class ValkeyHotPath {
  constructor(url, metrics) {
    this.metrics = metrics;
    this.pending = 0;
    this.client = new Valkey(url, {
      lazyConnect: true, connectTimeout: 1_000, commandTimeout: 1_000,
      enableOfflineQueue: false, enableReadyCheck: false, autoResendUnfulfilledCommands: false, retryStrategy: () => null,
    });
    this.client.defineCommand('esiQueue', { numberOfKeys: 1, lua: queueScript });
    this.client.defineCommand('freshOrder', { numberOfKeys: 1, lua: readFresh });
    // Commands report connection failures without logging endpoint details.
    this.client.on('error', () => {});
  }

  close() {
    this.client.disconnect();
  }

  async command(work) {
    const started = performance.now();
    this.pending++;
    try {
      if (this.client.status !== 'ready') {
        this.connecting ??= this.client.connect().finally(() => { this.connecting = null; });
        await this.connecting;
      }
      this.client.stream.ref();
      return await work(this.client);
    } catch {
      this.metrics?.count('esi_valkey_errors');
      throw unavailable();
    } finally {
      if (--this.pending === 0) this.client.stream?.unref();
      this.metrics?.record('esi_valkey_command', started);
    }
  }

  async order(key, { freshAt, legacy } = {}) {
    const cacheKey = `eve-market-mcp:${key}`;
    const read = (client) => freshAt === undefined ? client.get(cacheKey) : client.freshOrder(cacheKey, freshAt);
    let value = await this.command(read);
    if (value === null && legacy) {
      const saved = legacy(key);
      const ttl = saved?.expires + retention(key) - Date.now();
      if (ttl > 0) {
        const inserted = await this.command((client) => client.set(cacheKey, encode(saved), 'PX', ttl, 'NX'));
        if (!inserted) value = await this.command(read);
        else return freshAt === undefined || saved.expires > freshAt ? saved : null;
      }
    }
    return value ? JSON.parse(value.slice(value.indexOf(':') + 1)) : null;
  }

  async saveOrder(key, entry) {
    const ttl = entry.expires + retention(key) - Date.now();
    if (ttl > 0) await this.command((client) => client.set(`eve-market-mcp:${key}`, encode(entry), 'PX', ttl));
  }

  discardOrder(key, failure) {
    const cacheKey = `eve-market-mcp:${key}`;
    return this.command(async (client) => {
      const commands = await client.multi()
        .set(`${cacheKey}:failure`, encode(failure), 'PX', Math.max(1, failure.expires - Date.now()))
        .del(cacheKey).exec();
      for (const [error] of commands) if (error) throw error;
    });
  }

  queue(operation, id = '', ...args) {
    return this.command((client) => client.esiQueue('eve-market-mcp:esi-queue:v1', operation, id, ...args));
  }

  async enqueueEsi(key, background, history, expires, regional) {
    const id = randomUUID();
    const request = createHash('sha256').update(key).digest('hex');
    await this.queue('enqueue', id, request, Number(background), Number(history), Number(regional),
      Math.max(1, expires - Date.now()));
    return id;
  }

  promoteEsi(id) { return this.queue('promote', id); }
  dequeueEsi(id) { return this.queue('dequeue', id); }
  releaseEsi(id) { return this.queue('release', id); }

  async claimEsi(id) {
    const result = await this.queue('claim', id, esiConcurrency, backgroundConcurrency, esiStartInterval);
    if (result === -1) throw unavailable();
    return result === 1;
  }

  async validateEsi(id) {
    if (await this.queue('validate', id) !== 1) throw unavailable();
  }

  async esiPace() {
    const [global_at, history_at] = await this.queue('pace');
    return { global_at, history_at };
  }

  async queueLengths() {
    const [foreground, background, in_flight_foreground, in_flight_background, waiting_regional, oldest] = await this.queue('status');
    return { foreground, background, in_flight_foreground, in_flight_background,
      max_in_flight: esiConcurrency, max_in_flight_background: backgroundConcurrency, waiting_regional,
      oldest_queued_at: oldest ? new Date(oldest).toISOString() : null };
  }
}
