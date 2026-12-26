import { setTimeout as sleep } from 'node:timers/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import { compatibilityDate, corporationAssetsScope, corporationOrdersScope, corporationWalletScope, time, UserError } from './config.js';
import { retryDelay } from './sso.js';
import { esiStartInterval } from './state.js';

const origin = 'https://esi.evetech.net';
const maxPages = 20;
const marketOrders = /^\/markets\/\d+\/orders\/$/;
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
  return (expires || maxAge) && Number.isSafeInteger(expiry) && expiry > 0 ? expiry : now + fallback;
}

export class Esi {
  constructor(config, store, sso, fetcher = fetch, metrics, hotPath) {
    this.config = config;
    this.store = store;
    this.sso = sso;
    this.fetcher = fetcher;
    this.metrics = metrics;
    this.hotPath = hotPath;
    this.scheduler = hotPath ?? store;
    this.inflight = new Map();
    this.rateBuckets = new Map();
  }

  pause(until, reason, context = {}) {
    this.store.transaction(() => {
      const saved = this.store.get('guard:esi');
      if (saved && (saved.until === null || (until !== null && saved.until >= until))) return;
      this.store.set('guard:esi', { until, reason, context }, until || 0);
      this.store.recordOperation('backoff', { until, reason, ...context });
    });
  }

  checkAccess(allowCached = false) {
    const pause = this.store.get('guard:esi');
    if (pause?.until === null) throw new UserError(pause.reason, { code: 'ESI_ACCESS_REFUSED' });
    if (!allowCached && pause?.until > Date.now()) {
      throw new UserError(`${pause.reason} ESI requests resume after ${new Date(pause.until).toISOString()}.`,
        { code: /^ESI returned HTTP 5/.test(pause.reason) ? 'ESI_UPSTREAM' : 'ESI_BACKOFF', retryAt: pause.until,
          context: { reason: pause.reason, ...pause.context } });
    }
  }

  observeLimits(response, path) {
    const now = Date.now();
    const headers = response.headers;
    const errors = integerHeader(headers, 'X-ESI-Error-Limit-Remain');
    const errorReset = integerHeader(headers, 'X-ESI-Error-Limit-Reset');
    const remaining = integerHeader(headers, 'X-Ratelimit-Remaining');
    const bucket = /^(\d+)\/(\d+)([mh])$/i.exec(headers.get('X-Ratelimit-Limit') || '');
    const window = bucket ? Number(bucket[2]) * time[bucket[3].toLowerCase() === 'm' ? 'minute' : 'hour'] : 15 * time.minute;
    const retry = (fallback) => retryDelay(headers.get('Retry-After'), now, fallback);
    this.lastLimits = { status: response.status, error_budget_remaining: errors, bucket_remaining: remaining,
      bucket_limit: bucket ? Number(bucket[1]) : null, bucket_group: headers.get('X-Ratelimit-Group'),
      tokens_used: integerHeader(headers, 'X-Ratelimit-Used'), observed_at: new Date(now).toISOString() };
    if (this.lastLimits.bucket_group && remaining !== null) this.rateBuckets.set(this.lastLimits.bucket_group, this.lastLimits);
    this.metrics?.observeEsiLimits?.(this.lastLimits);
    const context = { http_status: response.status, bucket_group: this.lastLimits.bucket_group };
    if (marketOrders.test(path ?? '') && remaining !== null
        && (now - (this.lastMarketBudgetWrite ?? 0) >= 10 * time.second || response.status === 429)) {
      this.lastMarketBudgetWrite = now;
      this.store.set('public:esi-market-order-budget', this.lastLimits, now + 15 * time.minute);
    }

    if (response.status === 420 || (errors !== null && errors <= 16)) {
      this.metrics?.count('esi_error_budget_backoff');
      const delay = Math.max((errorReset ?? 60) * time.second + time.second, retry(0));
      this.pause(now + delay, 'ESI’s error budget is low or exhausted.', context);
    }
    if (response.status === 429) {
      this.metrics?.count('esi_http_429');
      this.pause(now + retry(bucket ? window : time.minute), 'ESI rate limited the app.', context);
    } else if (remaining !== null && remaining <= Math.max(40, Math.ceil(Number(bucket?.[1] || 0) * 0.02))) {
      this.metrics?.count('esi_token_budget_backoff');
      this.pause(now + window, 'ESI’s request budget is low.', context);
    }
    if (response.status >= 500) {
      this.metrics?.count('esi_upstream_backoff');
      this.pause(now + Math.max(time.minute, retry(time.minute)), `ESI returned HTTP ${response.status}.`, context);
    }
  }

  async read(path, query, { fallback, characterId, requiredScope, post, history = false, background = priority.getStore() === true,
    regional = false, deadline, onTiming, signal }) {
    signal?.throwIfAborted();
    const url = new URL(path, origin);
    url.search = new URLSearchParams(query);
    const access = characterId ? `private:${this.config.clientId}:${characterId}` : 'public';
    let suffix = '';
    if (post) {
      const lookup = Array.isArray(post) && post.length === 1 && typeof post[0] === 'string' ? post[0].toLowerCase() : JSON.stringify(post);
      suffix = `:${encodeURIComponent(lookup)}`;
    }
    const key = `${access}:${compatibilityDate}:${url.pathname}${url.search}${suffix}`;
    const orders = !characterId && !post && marketOrders.test(url.pathname) ? this.hotPath : null;

    const cachedResponse = async (seed = false) => {
      this.checkAccess(true);
      if (characterId && this.sso.session(requiredScope, characterId).id !== characterId) {
        throw new UserError('The authorized EVE character changed. Run the tool again.', { code: 'AUTHORIZATION_CHANGED' });
      }
      const now = Date.now();
      const read = (cacheKey) => orders ? orders.order(cacheKey, { freshAt: now,
        legacy: seed ? (legacyKey) => this.store.get(legacyKey) : undefined }) : this.store.getFresh(cacheKey, now);
      const cached = await read(key);
      if (cached) {
        if (cached.discarded) throw new UserError(`Your local order data was cleared. ESI can be checked after ${new Date(cached.expires).toISOString()}.`,
          { code: 'ESI_BACKOFF', retryAt: cached.expires });
        return cached;
      }
      this.checkAccess();
      const failed = await read(`${key}:failure`);
      if (failed) throw new UserError(failed.message, { code: failed.code ?? 'ESI_CACHED_FAILURE',
        retryAt: failed.expires, retryable: !['MISSING_PERMISSION', 'ESI_NOT_FOUND'].includes(failed.code),
        context: { path: url.pathname, cached: true, http_status: failed.status } });
      return null;
    };
    const lookupStarted = performance.now();
    const immediate = await cachedResponse(true);
    this.metrics?.record('esi_cache_lookup', lookupStarted);
    if (this.metrics) this.metrics.cache.esi[immediate ? 'hits' : 'misses'] += 1;
    if (immediate) return immediate;
    this.metrics?.dependencyMiss();

    const authEpoch = this.store.get('auth:epoch') || 0;
    const flightKey = characterId ? `${key}:${authEpoch}` : key;
    let flight = this.inflight.get(flightKey);
    if (flight) {
      this.metrics?.count('esi_inflight_deduplicated');
      if (!background && flight.background) {
        flight.background = false;
        if (flight.ticket !== undefined) await this.scheduler.promoteEsi(flight.ticket);
      }
    } else {
      flight = { background };
      flight.promise = this.request(url, key, cachedResponse, flight,
        { fallback, characterId, requiredScope, post, history, authEpoch, regional, deadline, onTiming, signal, orders })
        .finally(() => this.inflight.delete(flightKey));
      this.inflight.set(flightKey, flight);
    }
    const result = await flight.promise;
    if (characterId) {
      this.sso.session(requiredScope, characterId);
      if ((this.store.get('auth:epoch') || 0) !== authEpoch) {
        throw new UserError('The saved EVE authorization changed. Run the tool again.', { code: 'AUTHORIZATION_CHANGED' });
      }
    }
    return result;
  }

  async request(url, key, cachedResponse, flight, { fallback, characterId, requiredScope, post, history, authEpoch, regional, deadline, onTiming, signal, orders }) {
    const token = characterId ? await this.sso.access(characterId, requiredScope) : null;
    const queueStarted = performance.now();
    const background = flight.background;
    const wait = background ? 30 * time.second : 12 * time.second;
    const ticket = await this.scheduler.enqueueEsi(key, background, history, Date.now() + wait, regional);
    flight.ticket = ticket;
    let active = false;
    let servedAt;
    try {
      if (background && !flight.background) await this.scheduler.promoteEsi(ticket);
      while (true) {
        signal?.throwIfAborted();
        const cached = await cachedResponse();
        if (cached) {
          this.metrics?.count('esi_queue_cache_reuse');
          return cached;
        }
        if (deadline && Date.now() >= deadline) {
          throw new UserError('The regional cache window ended while a page was queued.',
            { code: 'ESI_SNAPSHOT_EXPIRED', retryAt: deadline });
        }
        if (flight.background && history && this.store.regionalActive()) {
          this.metrics?.count('esi_history_deferred_for_snapshot');
          throw new UserError('Market history enrichment will resume after regional collection.',
            { code: 'ESI_BACKGROUND_DEFERRED', retryable: true });
        }
        if (performance.now() - queueStarted >= wait) {
          const pace = await this.scheduler.esiPace();
          const retryAt = Math.max(Date.now() + time.second, pace.global_at, history ? pace.history_at : 0);
          this.metrics?.count('esi_queue_timeout');
          throw new UserError(`ESI request queue is busy. Retry after ${new Date(retryAt).toISOString()}.`,
            { code: 'ESI_BUSY', retryAt, context: { path: url.pathname, priority: flight.background ? 'background' : 'foreground' } });
        }
        active = await this.scheduler.claimEsi(ticket, Date.now());
        if (active) break;
        await sleep(40);
      }
      this.metrics?.record(flight.background ? 'esi_background_queue' : 'esi_foreground_queue', queueStarted);
      if (regional) this.metrics?.record('esi_regional_queue', queueStarted);
      const completed = await cachedResponse();
      if (completed) return completed;
      const cached = orders ? await orders.order(key) : this.store.get(key);
      this.checkAccess();
      if (characterId && (this.store.get('auth:epoch') || 0) !== authEpoch) {
        throw new UserError('The saved EVE authorization changed. Run the tool again.', { code: 'AUTHORIZATION_CHANGED' });
      }

      const headers = {
        Accept: 'application/json', 'Accept-Language': 'en',
        'User-Agent': this.config.userAgent, 'X-Compatibility-Date': compatibilityDate,
      };
      if (token) headers.Authorization = `Bearer ${token}`;
      if (cached?.etag && !post) headers['If-None-Match'] = cached.etag;
      if (this.hotPath) await this.hotPath.validateEsi(ticket);
      signal?.throwIfAborted();
      if (deadline && Date.now() >= deadline) {
        throw new UserError('The regional cache window ended before the page could be sent.',
          { code: 'ESI_SNAPSHOT_EXPIRED', retryAt: deadline });
      }
      const requestTimeout = AbortSignal.timeout(7 * time.second);
      const options = { headers, signal: signal ? AbortSignal.any([signal, requestTimeout]) : requestTimeout, redirect: 'manual' };
      if (post) {
        options.method = 'POST';
        headers['Content-Type'] = 'application/json';
        options.body = JSON.stringify(post);
      }
      let response;
      this.metrics?.count('esi_requests_sent');
      this.metrics?.count(flight.background ? 'esi_background_requests_sent' : 'esi_foreground_requests_sent');
      const networkStarted = performance.now();
      servedAt = networkStarted;
      try {
        response = await this.fetcher(url, options);
      } catch {
        signal?.throwIfAborted();
        const retryAt = Date.now() + time.minute;
        this.pause(retryAt, 'ESI could not be reached.');
        throw new UserError(`ESI could not be reached. Retry after ${new Date(retryAt).toISOString()}.`,
          { code: 'ESI_TIMEOUT', retryAt, context: { path: url.pathname } });
      } finally {
        this.metrics?.record('esi_upstream', networkStarted);
      }

      this.observeLimits(response, url.pathname);
      this.metrics?.count(`esi_http_${response.status}_responses`);
      const checked = Date.now();
      if (response.status !== 200 && !(response.status === 304 && cached)) {
        const historyRejection = response.status === 400 && history && /^\/markets\/\d+\/history\/$/.test(url.pathname);
        const nonTradable = historyRejection
          && (await response.json().catch(() => null))?.error === 'Type not tradable on market!';
        let body = '';
        if (response.status === 403 || response.status === 420) body = await response.text().catch(() => '');
        else if (!historyRejection) await response.body?.cancel().catch(() => {});
        if ((response.status === 403 && !token) || /support\.eveonline\.com|\bbanned\b/i.test(body)) {
          this.pause(null, 'ESI access was refused. Check CCP’s response or contact EVE Support before resuming the app.');
        }
        this.checkAccess();
        const roleHint = response.status === 403 ? corporationRoleHints.get(requiredScope) : null;
        const cooldown = (response.status < 500 ? 15 : 1) * time.minute;
        const expires = checked + Math.max(cooldown, retryDelay(response.headers.get('Retry-After'), checked, 0));
        let message = response.status === 404
          ? `ESI found no resource at ${url.pathname}. Check the item, region, or character.`
          : `ESI returned HTTP ${response.status}.${[401, 403].includes(response.status) ? ' Check your EVE authorization.' : ''}`;
        if (roleHint) {
          const reason = corporationRefusal(body, token);
          const detail = reason ? `CCP reported “${reason}”.` : roleHint;
          message = `ESI returned HTTP 403 for ${url.pathname}. ${detail} Another request can be sent after ${new Date(expires).toISOString()}.`;
        }
        if (nonTradable) message = 'ESI reports this item type is not tradable on the regional market.';
        const code = response.status === 404 || nonTradable ? 'ESI_NOT_FOUND'
          : [401, 403].includes(response.status) ? 'MISSING_PERMISSION' : 'ESI_UPSTREAM';
        this.metrics?.error(code);
        const failure = { message, expires, code, status: response.status };
        if (orders) await orders.saveOrder(`${key}:failure`, failure);
        else this.store.set(`${key}:failure`, failure, expires);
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
        boundary: epoch(response.headers.get('Expires')) || expires,
        etag: response.headers.get('ETag') || (response.status === 304 ? cached.etag : null),
        modified: epoch(response.headers.get('Last-Modified')) || (response.status === 304 ? cached.modified : 0),
        pages: integerHeader(response.headers, 'X-Pages') ?? (response.status === 304 ? cached.pages : null),
      };
      entry.cacheable = !/\bno-store\b/i.test(response.headers.get('Cache-Control') || '');
      const refusal = { message: 'ESI marked this data as unavailable for local caching. Wait for the next cache window.',
        expires, code: 'ESI_BACKOFF' };
      if (orders) {
        if (entry.cacheable) await orders.saveOrder(key, entry);
        else {
          this.store.remove(key);
          await orders.discardOrder(key, refusal);
        }
        return entry;
      }
      const save = () => {
        if (characterId) {
          this.sso.session(requiredScope, characterId);
          if ((this.store.get('auth:epoch') || 0) !== authEpoch) {
            throw new UserError('The saved EVE authorization changed. Run the tool again.', { code: 'AUTHORIZATION_CHANGED' });
          }
        }
        if (entry.cacheable) this.store.set(key, entry, expires);
        else {
          this.store.remove(key);
          this.store.set(`${key}:failure`, refusal, expires);
        }
      };
      if (characterId || !entry.cacheable) this.store.transaction(save);
      else save();
      return entry;
    } finally {
      try {
        if (active) await this.scheduler.releaseEsi(ticket);
        else await this.scheduler.dequeueEsi(ticket);
      } catch (error) {
        if (!this.hotPath) throw error;
        // A lost connection leaves a short lease that the shared queue expires.
      }
      if (onTiming && servedAt !== undefined) onTiming({ queue_ms: servedAt - queueStarted, service_ms: performance.now() - servedAt });
    }
  }

  async array(path, query, options) {
    const first = await this.read(path, options.paginated ? { ...query, page: 1 } : query, options);
    const count = first.pages ?? 1;
    const maximum = options.maxPages ?? maxPages;
    if (count > maximum) throw new UserError(`ESI reported more than ${maximum} pages. This tool cannot return a complete snapshot.`);
    if (!Array.isArray(first.body)) throw new UserError('ESI did not return the expected list.');
    // A full market page without X-Pages could be the first of a larger book.
    if (options.parallel && (first.pages === 0 || (first.pages == null && first.body.length >= 1000))) {
      throw new UserError('ESI did not provide a valid regional page count.',
        { code: 'ESI_SNAPSHOT_HEADERS', retryAt: first.expires, context: { received_pages: first.pages } });
    }
    options.onProgress?.(1, count, { generation: first.modified || null, boundary: first.boundary ?? first.expires });
    if (count <= 1) return this.snapshot(options.parallel ? { ...first, expires: Math.min(first.expires, first.boundary ?? first.expires) } : first, first.body);
    if (!options.paginated || !first.modified) throw new UserError('ESI did not provide enough information to verify all pages.');

    const boundary = (entry) => Math.min(entry.expires, entry.boundary ?? entry.expires);
    const estimated = options.planCollection?.(count, boundary(first)) ?? (count - 1) * (esiStartInterval + 40) + 8 * time.second;
    if (options.parallel && boundary(first) - Date.now() < estimated) {
      throw new UserError('Too little time remains in the current ESI cache window to collect the region.',
        { code: 'ESI_SNAPSHOT_WINDOW', retryAt: first.expires,
          context: { pages_total: count, estimated_duration_ms: estimated,
            remaining_window_ms: boundary(first) - Date.now(), cache_boundary: new Date(boundary(first)).toISOString() } });
    }
    const rows = [first.body];
    const ids = new Set();
    const idField = options.idField || 'order_id';
    const checkIds = (data, page, retryAt) => {
      for (const row of data) {
        const id = row?.[idField];
        if (id == null || ids.has(id)) throw new UserError('ESI returned a missing or duplicate entry ID across pages.',
          { code: 'ESI_SNAPSHOT_IDS', retryAt, context: { page, id_field: idField } });
        ids.add(id);
      }
    };
    checkIds(first.body, 1, first.expires);
    const metadata = { ...first };
    let completed = 1;
    let nextPage = 2;
    let failure;
    const expired = () => new UserError('The ESI snapshot expired mid-read.',
      { code: 'ESI_SNAPSHOT_EXPIRED', retryAt: first.expires, context: { pages_completed: completed, pages_total: count } });
    const collectPage = async (page) => {
      try {
        if (boundary(metadata) <= Date.now()) throw expired();
        const next = await this.read(path, { ...query, page }, options.regional ? { ...options, deadline: boundary(metadata) } : options);
        if (!Array.isArray(next.body) || first.modified !== next.modified || next.pages !== first.pages) {
          const retryAt = Math.max(first.expires, next.expires);
          throw new UserError(`ESI pages belong to different snapshots. Try again after ${new Date(retryAt).toISOString()}.`,
            { code: 'ESI_SNAPSHOT_CHANGED', retryAt, context: { page, expected_last_modified: new Date(first.modified).toISOString(),
              received_last_modified: next.modified ? new Date(next.modified).toISOString() : null,
              expected_pages: first.pages, received_pages: next.pages } });
        }
        checkIds(next.body, page, Math.max(first.expires, next.expires));
        rows[page - 1] = next.body;
        metadata.boundary = Math.min(boundary(metadata), boundary(next));
        metadata.expires = Math.min(metadata.expires, next.expires);
        if (metadata.boundary <= Date.now()) throw expired();
        metadata.checked = Math.min(metadata.checked, next.checked);
        metadata.fetched = Math.min(metadata.fetched ?? first.checked, next.fetched ?? next.checked);
        metadata.cacheable = metadata.cacheable !== false && next.cacheable !== false;
        options.onProgress?.(++completed, count);
      } catch (error) {
        options.onPageFailure?.(error);
        failure ??= error;
        if (error.retryAt > (failure.retryAt ?? 0)) failure.retryAt = error.retryAt;
      }
    };
    const active = new Set();
    while ((!failure && nextPage <= count) || active.size) {
      const parallel = options.collectionConcurrency?.() ?? options.parallel ?? 1;
      while (!failure && nextPage <= count && active.size < parallel) {
        const page = nextPage++;
        const task = collectPage(page).finally(() => active.delete(task));
        active.add(task);
      }
      if (active.size) await Promise.race(active);
    }
    if (failure) throw failure;
    if (options.parallel) metadata.expires = boundary(metadata);
    return this.snapshot(metadata, rows.flat());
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
