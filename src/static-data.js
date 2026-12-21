import { time, UserError } from './config.js';
import { cacheUntil } from './esi.js';
import { retryDelay } from './sso.js';

const origin = 'https://sde.evetech.net/tranquility/latest/';

export class StaticData {
  constructor(config, store, fetcher = fetch, metrics) {
    Object.assign(this, { config, store, fetcher, metrics });
    this.inflight = new Map();
  }

  async read(table, id, { allowMissing = false } = {}) {
    if (!Number.isSafeInteger(id) || id <= 0) throw new UserError('Missing or invalid static data ID.');
    const path = `${table}/${id}.json`;
    const key = `sde:${path}`;
    const started = performance.now();
    const cached = this.store.get(key);
    const fresh = cached?.expires > Date.now();
    this.metrics?.record('static_cache_lookup', started);
    if (this.metrics) this.metrics.cache.static[fresh ? 'hits' : 'misses'] += 1;
    let entry = cached;
    if (!fresh) {
      if (!this.inflight.has(key)) {
        this.inflight.set(key, this.fetchRecord(path, key, cached).finally(() => this.inflight.delete(key)));
      }
      entry = await this.inflight.get(key);
    }
    if (allowMissing && entry.status === 404) return null;
    if (entry.error) throw new UserError(entry.error, { code: entry.status === 404 ? 'STATIC_NOT_FOUND' : 'STATIC_UPSTREAM',
      retryAt: entry.expires, context: { path, http_status: entry.status } });
    if (entry.release) this.release = entry.release;
    return entry;
  }

  async fetchRecord(path, key, cached) {
    const started = performance.now();
    const headers = { Accept: 'application/json', 'User-Agent': this.config.userAgent };
    if (cached?.etag) headers['If-None-Match'] = cached.etag;
    let response;
    try {
      response = await this.fetcher(new URL(path, origin), { headers, signal: AbortSignal.timeout(7 * time.second) });
    } catch {
      throw new UserError(`CCP static data could not be reached for ${path}.`, { code: 'STATIC_TIMEOUT', retryable: true });
    } finally {
      this.metrics?.record('static_upstream', started);
    }
    const checked = Date.now();
    const unchanged = response.status === 304 && cached?.body !== undefined;
    if (response.status !== 200 && !unchanged) {
      await response.body?.cancel().catch(() => {});
      const error = response.status === 404 ? `CCP static data has no record for ${path}.`
        : `CCP static data returned HTTP ${response.status} for ${path}.`;
      const backoff = response.status === 404 ? time.hour : time.minute;
      const expires = checked + retryDelay(response.headers.get('Retry-After'), checked, backoff);
      const entry = { error, status: response.status, expires };
      this.store.set(key, entry, expires);
      return entry;
    }
    // The record may be immutable at its release URL. The latest release can still change.
    const expires = Math.min(cacheUntil(response.headers, checked, time.hour), checked + time.hour);
    let body;
    try {
      body = unchanged ? cached.body : await response.json();
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    } catch {
      throw new UserError(`CCP static data returned an unreadable record for ${path}.`, { code: 'STATIC_PARSE_ERROR' });
    }
    const release = /\/tranquility\/(\d{8}T\d{6}Z)\//.exec(response.url)?.[1] ?? cached?.release ?? null;
    const entry = { body, checked, expires, fetched: unchanged ? cached.fetched : checked, release,
      etag: response.headers.get('ETag') ?? (unchanged ? cached.etag : null),
      modified: Date.parse(response.headers.get('Last-Modified')) || (unchanged ? cached.modified : 0) };
    if (/\bno-store\b/i.test(response.headers.get('Cache-Control') || '')) this.store.remove(key);
    else this.store.set(key, entry, expires);
    return entry;
  }
}
