import { setTimeout as sleep } from 'node:timers/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import { compatibilityDate, corporationAssetsScope, corporationOrdersScope, corporationWalletScope, time, UserError } from './config.js';
import { retryDelay } from './sso.js';

const origin = 'https://esi.evetech.net';
const maxPages = 20;
const priority = new AsyncLocalStorage();
export const backgroundRequests = (work) => priority.run(true, work);
const exactIds = new Set(['order_id', 'location_id', 'item_id', 'transaction_id', 'journal_ref_id', 'context_id']);
const corporationRoleHints = new Map([
  [corporationWalletScope, 'Corporation wallet access requires the Accountant or Junior Accountant role on the authorized EVE character.'],
  [corporationOrdersScope, 'Corporation order access requires the Accountant or Trader role on the authorized EVE character.'],
  [corporationAssetsScope, 'Corporation asset access requires the Director role on the authorized EVE character.'],
]);

function corporationRefusal(body, token) {
  try {
    const { error } = JSON.parse(body);
    if (typeof error !== 'string') return null;
    const detail = error.replaceAll(token, '[redacted]')
      .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
      .replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 400);
    return detail && !/^(?:forbidden|permission denied|access denied)[.!]?$/i.test(detail) ? detail : null;
  } catch {
    return null;
  }
}

function epoch(value) {
  return Date.parse(value) || 0;
}

function integerHeader(headers, name) {
  const raw = headers.get(name);
  if (!raw || !/^\d+$/.test(raw)) return null;
  const number = Number(raw);
  return Number.isSafeInteger(number) ? number : null;
}

export function cacheUntil(headers, now, fallback) {
  const expires = epoch(headers.get('Expires'));
  const date = epoch(headers.get('Date'));
  const age = integerHeader(headers, 'Age') || 0;
  const maxAge = /(?:^|,)\s*max-age=(\d+)(?:\s*,|$)/i.exec(headers.get('Cache-Control') || '');
  const localExpiry = date && expires ? now + expires - date - age * time.second : expires;
  const maxAgeExpiry = maxAge ? now + (Number(maxAge[1]) - age) * time.second : 0;
  const expiry = Math.max(expires, localExpiry, maxAgeExpiry);
  return Number.isSafeInteger(expiry) && expiry > now ? expiry : now + fallback;
}

export class Esi {
  constructor(config, store, sso, fetcher = fetch, metrics) {
    this.config = config;
    this.store = store;
    this.sso = sso;
    this.fetcher = fetcher;
    this.metrics = metrics;
  }

  pause(until, reason) {
    const saved = this.store.get('guard:esi');
    if (saved && (saved.until === null || (until !== null && saved.until > until))) return;
    this.store.set('guard:esi', { until, reason }, until || 0);
  }

  checkAccess(allowCached = false) {
    const pause = this.store.get('guard:esi');
    if (pause?.until === null) throw new UserError(pause.reason, { code: 'ESI_ACCESS_REFUSED' });
    if (!allowCached && pause?.until > Date.now()) {
      throw new UserError(`${pause.reason} ESI requests resume after ${new Date(pause.until).toISOString()}.`,
        { code: /^ESI returned HTTP 5/.test(pause.reason) ? 'ESI_UPSTREAM' : 'ESI_BACKOFF', retryAt: pause.until });
    }
  }

  observeLimits(response) {
    const now = Date.now();
    const headers = response.headers;
    const errors = integerHeader(headers, 'X-ESI-Error-Limit-Remain');
    const errorReset = integerHeader(headers, 'X-ESI-Error-Limit-Reset');
    const remaining = integerHeader(headers, 'X-Ratelimit-Remaining');
    const bucket = /^(\d+)\/(\d+)([mh])$/i.exec(headers.get('X-Ratelimit-Limit') || '');
    const window = bucket ? Number(bucket[2]) * time[bucket[3].toLowerCase() === 'm' ? 'minute' : 'hour'] : 15 * time.minute;
    const retry = (fallback) => retryDelay(headers.get('Retry-After'), now, fallback);
    this.lastLimits = { status: response.status, error_budget_remaining: errors, bucket_remaining: remaining,
      bucket_limit: bucket ? Number(bucket[1]) : null, observed_at: new Date(now).toISOString() };

    if (response.status === 420 || (errors !== null && errors <= 10)) {
      const delay = Math.max((errorReset ?? 60) * time.second + time.second, retry(0));
      this.pause(now + delay, 'ESI’s error budget is low or exhausted.');
    }
    if (response.status === 429) {
      this.pause(now + retry(bucket ? window : time.minute), 'ESI rate limited the app.');
    } else if (remaining !== null && remaining <= Math.max(10, Math.ceil(Number(bucket?.[1] || 0) * 0.02))) {
      this.pause(now + window, 'ESI’s request budget is low.');
    }
    if (response.status >= 500) {
      this.pause(now + Math.max(time.minute, retry(time.minute)), `ESI returned HTTP ${response.status}.`);
    }
  }

  async read(path, query, { fallback, characterId, requiredScope, post, history = false, background = priority.getStore() === true }) {
    const url = new URL(path, origin);
    url.search = new URLSearchParams(query);
    const access = characterId ? `private:${this.config.clientId}:${characterId}` : 'public';
    let suffix = '';
    if (post) {
      const lookup = Array.isArray(post) && post.length === 1 && typeof post[0] === 'string' ? post[0].toLowerCase() : JSON.stringify(post);
      suffix = `:${encodeURIComponent(lookup)}`;
    }
    const key = `${access}:${compatibilityDate}:${url.pathname}${url.search}${suffix}`;

    const cachedResponse = () => {
      this.checkAccess(true);
      if (characterId && this.sso.session(requiredScope, characterId).id !== characterId) {
        throw new UserError('The authorized EVE character changed. Run the tool again.', { code: 'AUTHORIZATION_CHANGED' });
      }
      const cached = this.store.get(key);
      if (cached?.expires > Date.now()) {
        if (cached.discarded) throw new UserError(`Your local order data was cleared. ESI can be checked after ${new Date(cached.expires).toISOString()}.`,
          { code: 'ESI_BACKOFF', retryAt: cached.expires });
        return cached;
      }
      this.checkAccess();
      const failed = this.store.get(`${key}:failure`);
      if (failed?.expires > Date.now()) throw new UserError(failed.message, { code: failed.code ?? 'ESI_CACHED_FAILURE',
        retryAt: failed.expires, retryable: !['MISSING_PERMISSION', 'ESI_NOT_FOUND'].includes(failed.code),
        context: { path: url.pathname, cached: true, http_status: failed.status } });
      return null;
    };
    const lookupStarted = performance.now();
    const immediate = cachedResponse();
    this.metrics?.record('esi_cache_lookup', lookupStarted);
    if (this.metrics) this.metrics.cache.esi[immediate ? 'hits' : 'misses'] += 1;
    if (immediate) return immediate;

    const authEpoch = this.store.get('auth:epoch') || 0;
    const token = characterId ? await this.sso.access(characterId, requiredScope) : null;
    const queueStarted = performance.now();
    const wait = background ? 30 * time.second : 12 * time.second;
    const ticket = this.store.enqueueEsi(background, history, Date.now() + wait);
    let active = false;
    try {
      while (true) {
        const cached = cachedResponse();
        if (cached) return cached;
        if (performance.now() - queueStarted >= wait) {
          const retryAt = Math.max(Date.now() + time.second, this.store.get('pace:esi') || 0,
            history ? this.store.get('pace:history') || 0 : 0);
          throw new UserError(`ESI request queue is busy. Retry after ${new Date(retryAt).toISOString()}.`,
            { code: 'ESI_BUSY', retryAt, context: { path: url.pathname, priority: background ? 'background' : 'foreground' } });
        }
        active = this.store.claimEsi(ticket, Date.now());
        if (active) break;
        await sleep(40);
      }
      this.metrics?.record(background ? 'esi_background_queue' : 'esi_foreground_queue', queueStarted);
      const completed = cachedResponse();
      if (completed) return completed;
      const cached = this.store.get(key);
      if (characterId && (this.store.get('auth:epoch') || 0) !== authEpoch) {
        throw new UserError('The saved EVE authorization changed. Run the tool again.', { code: 'AUTHORIZATION_CHANGED' });
      }

      const headers = {
        Accept: 'application/json', 'Accept-Language': 'en',
        'User-Agent': this.config.userAgent, 'X-Compatibility-Date': compatibilityDate,
      };
      if (token) headers.Authorization = `Bearer ${token}`;
      if (cached?.etag && !post) headers['If-None-Match'] = cached.etag;
      const options = { headers, signal: AbortSignal.timeout(7 * time.second), redirect: 'manual' };
      if (post) {
        options.method = 'POST';
        headers['Content-Type'] = 'application/json';
        options.body = JSON.stringify(post);
      }
      let response;
      const networkStarted = performance.now();
      try {
        response = await this.fetcher(url, options);
      } catch {
        const retryAt = Date.now() + time.minute;
        this.pause(retryAt, 'ESI could not be reached.');
        throw new UserError(`ESI could not be reached. Retry after ${new Date(retryAt).toISOString()}.`,
          { code: 'ESI_TIMEOUT', retryAt, context: { path: url.pathname } });
      } finally {
        this.metrics?.record('esi_upstream', networkStarted);
      }

      this.observeLimits(response);
      const checked = Date.now();
      if (response.status !== 200 && !(response.status === 304 && cached)) {
        let body = '';
        if (response.status === 403 || response.status === 420) body = await response.text().catch(() => '');
        else await response.body?.cancel().catch(() => {});
        if ((response.status === 403 && !token) || /support\.eveonline\.com|\bbanned\b/i.test(body)) {
          this.pause(null, 'ESI access was refused. Check CCP’s response or contact EVE Support before resuming the app.');
        }
        this.checkAccess();
        const roleHint = response.status === 403 ? corporationRoleHints.get(requiredScope) : null;
        const expires = checked + (response.status < 500 ? 15 : 1) * time.minute;
        let message = response.status === 404
          ? `ESI found no resource at ${url.pathname}. Check the item, region, or character.`
          : `ESI returned HTTP ${response.status}.${[401, 403].includes(response.status) ? ' Check your EVE authorization.' : ''}`;
        if (roleHint) {
          const reason = corporationRefusal(body, token);
          const detail = reason ? `CCP reported “${reason}”.` : roleHint;
          message = `ESI returned HTTP 403 for ${url.pathname}. ${detail} Another request can be sent after ${new Date(expires).toISOString()}.`;
        }
        const code = response.status === 404 ? 'ESI_NOT_FOUND'
          : [401, 403].includes(response.status) ? 'MISSING_PERMISSION' : 'ESI_UPSTREAM';
        this.metrics?.error(code);
        this.store.set(`${key}:failure`, { message, expires, code, status: response.status }, expires);
        throw new UserError(message, { code, retryAt: expires, retryable: code === 'ESI_UPSTREAM',
          context: { path: url.pathname, http_status: response.status, cached: false } });
      }

      let body = cached?.body;
      if (response.status === 200) {
        const bodyStarted = performance.now();
        try {
          body = JSON.parse(await response.text(), (field, value, context) => (
            typeof value === 'number' && (exactIds.has(field) || (field === 'id' && !Number.isSafeInteger(value))) ? context.source : value
          ));
        } catch {
          const retryAt = Date.now() + time.minute;
          this.pause(retryAt, 'ESI returned unreadable data.');
          throw new UserError('ESI returned unreadable data.', { code: 'ESI_PARSE_ERROR', retryAt, context: { path: url.pathname } });
        } finally {
          this.metrics?.record('esi_body_and_parse', bodyStarted);
        }
      }
      const expires = cacheUntil(response.headers, checked, fallback);
      const entry = {
        body, checked, expires, fetched: response.status === 304 ? cached.fetched ?? cached.checked : checked,
        etag: response.headers.get('ETag') || (response.status === 304 ? cached.etag : null),
        modified: epoch(response.headers.get('Last-Modified')) || (response.status === 304 ? cached.modified : 0),
        pages: integerHeader(response.headers, 'X-Pages') ?? (response.status === 304 ? cached.pages : null),
      };
      entry.cacheable = !/\bno-store\b/i.test(response.headers.get('Cache-Control') || '');
      this.store.transaction(() => {
        if (characterId) {
          this.sso.session(requiredScope, characterId);
          if ((this.store.get('auth:epoch') || 0) !== authEpoch) {
            throw new UserError('The saved EVE authorization changed. Run the tool again.', { code: 'AUTHORIZATION_CHANGED' });
          }
        }
        if (entry.cacheable) this.store.set(key, entry, expires);
        else {
          this.store.remove(key);
          const message = 'ESI marked this data as unavailable for local caching. Wait for the next cache window.';
          this.store.set(`${key}:failure`, { message, expires, code: 'ESI_BACKOFF' }, expires);
        }
      });
      return entry;
    } finally {
      if (active) this.store.releaseEsi(ticket);
      else this.store.dequeueEsi(ticket);
    }
  }

  async array(path, query, options) {
    const first = await this.read(path, options.paginated ? { ...query, page: 1 } : query, options);
    const count = first.pages ?? 1;
    const maximum = options.maxPages ?? maxPages;
    if (count > maximum) throw new UserError(`ESI reported more than ${maximum} pages. This tool cannot return a complete snapshot.`);
    if (!Array.isArray(first.body)) throw new UserError('ESI did not return the expected list.');
    options.onProgress?.(1, count);
    if (count <= 1) return this.snapshot(first, first.body);
    if (!options.paginated || !first.modified) throw new UserError('ESI did not provide enough information to verify all pages.');

    const rows = [...first.body];
    const metadata = { ...first };
    for (let page = 2; page <= count; page += 1) {
      if (metadata.expires <= Date.now()) throw new UserError('The ESI snapshot expired mid-read.', { code: 'ESI_SNAPSHOT_EXPIRED', retryAt: Date.now() + time.second });
      const next = await this.read(path, { ...query, page }, options);
      if (!Array.isArray(next.body) || first.modified !== next.modified || next.pages !== first.pages) {
        const retryAt = Math.max(first.expires, next.expires);
        throw new UserError(`ESI pages belong to different snapshots. Try again after ${new Date(retryAt).toISOString()}.`,
          { code: 'ESI_SNAPSHOT_CHANGED', retryAt });
      }
      rows.push(...next.body);
      metadata.expires = Math.min(metadata.expires, next.expires);
      metadata.checked = Math.min(metadata.checked, next.checked);
      metadata.fetched = Math.min(metadata.fetched ?? first.checked, next.fetched ?? next.checked);
      metadata.cacheable = metadata.cacheable !== false && next.cacheable !== false;
      options.onProgress?.(page, count);
    }
    const idField = options.idField || 'order_id';
    if (new Set(rows.map((row) => row[idField])).size !== rows.length) {
      throw new UserError('ESI returned duplicate entries across pages. Try again after the cache refreshes.');
    }
    return this.snapshot(metadata, rows);
  }

  snapshot(entry, data) {
    return {
      data,
      ...(entry.cacheable === false ? { cacheable: false } : {}),
      freshness: {
        last_modified: entry.modified ? new Date(entry.modified).toISOString() : null,
        last_checked: new Date(entry.checked).toISOString(),
        next_check_at: new Date(entry.expires).toISOString(),
        fetched_at: new Date(entry.fetched ?? entry.checked).toISOString(),
        expires_at: new Date(entry.expires).toISOString(),
        stale: entry.expires <= Date.now(),
      },
    };
  }
}
