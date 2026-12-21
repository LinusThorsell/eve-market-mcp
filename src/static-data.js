import { time, UserError } from './config.js';
import { cacheUntil } from './esi.js';
import { retryDelay } from './sso.js';

const origin = 'https://sde.evetech.net/tranquility/latest/';

export class StaticData {
  constructor(config, store, fetcher = fetch) {
    Object.assign(this, { config, store, fetcher });
  }

  async read(table, id, { allowMissing = false } = {}) {
    if (!Number.isSafeInteger(id) || id <= 0) throw new UserError('Missing or invalid static data ID.');
    const path = `${table}/${id}.json`;
    const key = `sde:${path}`;
    return this.store.exclusive(async () => {
      const cached = this.store.get(key);
      if (cached?.expires > Date.now()) {
        if (allowMissing && cached.status === 404) return null;
        if (cached.error) throw new UserError(cached.error);
        return cached;
      }
      const headers = { Accept: 'application/json', 'User-Agent': this.config.userAgent };
      if (cached?.etag) headers['If-None-Match'] = cached.etag;
      let response;
      try {
        response = await this.fetcher(new URL(path, origin), { headers, signal: AbortSignal.timeout(7 * time.second) });
      } catch {
        throw new UserError(`CCP static data could not be reached for ${path}.`);
      }
      const checked = Date.now();
      const unchanged = response.status === 304 && cached?.body !== undefined;
      if (response.status !== 200 && !unchanged) {
        await response.body?.cancel().catch(() => {});
        const error = response.status === 404 ? `CCP static data has no record for ${path}.`
          : `CCP static data returned HTTP ${response.status} for ${path}.`;
        const backoff = response.status === 404 ? time.hour : time.minute;
        const expires = checked + retryDelay(response.headers.get('Retry-After'), checked, backoff);
        this.store.set(key, { error, status: response.status, expires }, expires);
        if (allowMissing && response.status === 404) return null;
        throw new UserError(error);
      }
      // The record may be immutable at its release URL. The latest release can still change.
      const expires = Math.min(cacheUntil(response.headers, checked, time.hour), checked + time.hour);
      let body;
      try {
        body = unchanged ? cached.body : await response.json();
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
      } catch {
        throw new UserError(`CCP static data returned an unreadable record for ${path}.`);
      }
      const entry = { body, checked, expires, fetched: unchanged ? cached.fetched : checked,
        etag: response.headers.get('ETag') ?? (unchanged ? cached.etag : null),
        modified: Date.parse(response.headers.get('Last-Modified')) || (unchanged ? cached.modified : 0) };
      if (/\bno-store\b/i.test(response.headers.get('Cache-Control') || '')) this.store.remove(key);
      else this.store.set(key, entry, expires);
      return entry;
    });
  }
}
