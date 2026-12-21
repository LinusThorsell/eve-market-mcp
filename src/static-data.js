import { time, UserError } from './config.js';
import { cacheUntil } from './esi.js';
import { retryDelay } from './sso.js';

const origin = 'https://sde.evetech.net/tranquility/latest/';
const manifestKey = 'sde:release-manifest';
const validRelease = /^\d{8}T\d{6}Z$/;

export class StaticData {
  constructor(config, store, fetcher = fetch, metrics) {
    Object.assign(this, { config, store, fetcher, metrics });
    this.inflight = new Map();
    this.release = store.get(manifestKey)?.release ?? null;
  }

  async manifest() {
    const cached = this.store.get(manifestKey);
    if (cached?.expires > Date.now()) return cached;
    if (!this.inflight.has(manifestKey)) {
      const task = this.store.staticExclusive(manifestKey, () => {
        const shared = this.store.get(manifestKey);
        if (shared?.expires > Date.now()) {
          this.metrics?.count('static_shared_cache_reuse');
          return shared;
        }
        return this.fetchManifest(shared ?? cached);
      }).finally(() => this.inflight.delete(manifestKey));
      this.inflight.set(manifestKey, task);
    } else this.metrics?.count('static_inflight_deduplicated');
    return this.inflight.get(manifestKey);
  }

  async fetchManifest(cached) {
    const headers = { Accept: 'application/json', 'User-Agent': this.config.userAgent };
    if (cached?.etag) headers['If-None-Match'] = cached.etag;
    const started = performance.now();
    const response = await this.fetcher(new URL(origin), { headers, signal: AbortSignal.timeout(7 * time.second) }).catch(() => null);
    this.metrics?.record('static_manifest_upstream', started);
    const checked = Date.now();
    const noStore = /\bno-store\b/i.test(response?.headers.get('Cache-Control') || '');
    const expires = response ? Math.min(cacheUntil(response.headers, checked, time.hour), checked + time.hour) : checked + time.minute;
    let entry;
    if (response?.status === 304 && cached?.release) {
      entry = { ...cached, expires, checked };
    } else if (response?.ok) {
      const body = await response.json().catch(() => null);
      if (validRelease.test(body?.release ?? '') && Array.isArray(body?.tables)) {
        const tables = {};
        for (const resource of body.tables) {
          const table = /\/([a-zA-Z0-9_]+)\.jsonl(?:\?.*)?$/.exec(resource?.jsonl?.url ?? '')?.[1];
          if (table && ['string', 'number'].includes(typeof resource.version)) tables[table] = resource.version;
        }
        entry = { release: body.release, tables, expires, checked, etag: response.headers.get('ETag') };
      }
    } else {
      await response?.body?.cancel().catch(() => {});
    }
    if (!entry) {
      const retryAfter = response?.headers.get('Retry-After');
      const blocked = response?.status === 429 || Boolean(retryAfter);
      entry = { expires: checked + retryDelay(retryAfter, checked, time.minute), blocked };
    }
    if (noStore) this.store.remove(manifestKey);
    else this.store.set(manifestKey, entry, entry.expires);
    return entry;
  }

  async read(table, id, { allowMissing = false } = {}) {
    if (!Number.isSafeInteger(id) || id <= 0) throw new UserError('Missing or invalid static data ID.');
    const path = `${table}/${id}.json`;
    const key = `sde:${path}`;
    const started = performance.now();
    const cached = this.store.get(key);
    const now = Date.now();
    let manifest = this.store.get(manifestKey);
    const versionMatches = () => manifest?.release && cached?.body
      && (cached.release === manifest.release || (cached.table_version != null && cached.table_version === manifest.tables[table]));
    const reuse = () => ({ ...cached, expires: manifest.expires, checked: manifest.checked, release: manifest.release });
    const fresh = cached?.expires > now || (manifest?.expires > now && versionMatches());
    this.metrics?.record('static_cache_lookup', started);
    if (this.metrics) this.metrics.cache.static[fresh ? 'hits' : 'misses'] += 1;
    let entry = fresh && manifest?.expires > now && versionMatches() ? reuse() : cached;
    if (!fresh) {
      this.metrics?.dependencyMiss();
      if (!this.inflight.has(key)) {
        const lookup = async () => {
          if (cached?.release && !(manifest?.expires > now)) manifest = await this.manifest();
          if (manifest?.expires > Date.now() && manifest.blocked) {
            throw new UserError('CCP static data asked the app to wait before retrying.', { code: 'STATIC_UPSTREAM', retryAt: manifest.expires });
          }
          if (manifest?.expires > Date.now() && versionMatches()) {
            this.metrics?.count('static_records_revalidated_by_manifest');
            if (cached.table_version == null && manifest.tables[table] != null) {
              this.store.set(key, { ...cached, table_version: manifest.tables[table] });
            }
            return reuse();
          }
          return this.store.staticExclusive(key, () => {
            const shared = this.store.get(key);
            if (shared?.expires > Date.now()) {
              this.metrics?.count('static_shared_cache_reuse');
              return shared;
            }
            const selected = this.store.get(manifestKey);
            const active = selected?.expires > Date.now() ? selected : manifest?.expires > Date.now() ? manifest : null;
            if (active?.blocked) throw new UserError('CCP static data asked the app to wait before retrying.',
              { code: 'STATIC_UPSTREAM', retryAt: active.expires });
            return this.fetchRecord(path, key, shared ?? cached, active, table);
          });
        };
        this.inflight.set(key, lookup().finally(() => this.inflight.delete(key)));
      } else this.metrics?.count('static_inflight_deduplicated');
      entry = await this.inflight.get(key);
    }
    if (allowMissing && entry.status === 404) return null;
    if (entry.error) throw new UserError(entry.error, { code: entry.status === 404 ? 'STATIC_NOT_FOUND' : 'STATIC_UPSTREAM',
      retryAt: entry.expires, context: { path, http_status: entry.status } });
    if (entry.release) this.release = this.store.get(manifestKey)?.release ?? entry.release;
    return entry;
  }

  async fetchRecord(path, key, cached, manifest, table) {
    const started = performance.now();
    const headers = { Accept: 'application/json', 'User-Agent': this.config.userAgent };
    if (cached?.etag) headers['If-None-Match'] = cached.etag;
    let response;
    try {
      const base = manifest?.release ? new URL(`../${manifest.release}/`, origin) : origin;
      response = await this.fetcher(new URL(path, base), { headers, signal: AbortSignal.timeout(7 * time.second) });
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
      if (response.status === 429 || response.headers.get('Retry-After')) {
        this.store.set(manifestKey, { expires, blocked: true }, expires);
      }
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
    const release = /\/tranquility\/(\d{8}T\d{6}Z)\//.exec(response.url)?.[1] ?? manifest?.release ?? (unchanged ? cached.release : null);
    const entry = { body, checked, expires, fetched: unchanged ? cached.fetched : checked, release,
      ...(release && manifest?.release === release ? { table_version: manifest.tables[table] ?? null } : {}),
      etag: response.headers.get('ETag') ?? (unchanged ? cached.etag : null),
      modified: Date.parse(response.headers.get('Last-Modified')) || (unchanged ? cached.modified : 0) };
    if (/\bno-store\b/i.test(response.headers.get('Cache-Control') || '')) this.store.remove(key);
    else this.store.set(key, entry);
    return entry;
  }
}
