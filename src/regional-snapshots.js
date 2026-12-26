import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';
import { time, UserError } from './config.js';
import { recordTask } from './operations.js';

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const retention = time.day;
const lease = 45 * time.second;
const checkpoint = 4 * time.second;
const maxAttempts = 4;
const initialPagePace = 500;
const minimumPagePace = 340;
const iso = (ms) => new Date(ms).toISOString();
const percentile = (samples, fraction) => samples.length
  ? Math.round([...samples].sort((a, b) => a - b)[Math.ceil(samples.length * fraction) - 1]) : null;

export class RegionalSnapshots {
  constructor(store, collect, { margin = 20 * time.second, scheduledRegions = [], progressTimeout = lease,
    checkpointInterval = checkpoint } = {}) {
    Object.assign(this, { store, collect, margin, scheduledRegions, progressTimeout, checkpointInterval });
    this.snapshots = new Map();
    this.jobs = new Map();
    this.loads = new Map();
    this.retries = new Map();
    this.progress = new Map();
    this.nextScheduledRegion = 0;
    for (const region of this.store.regionalJobIds()) {
      const job = this.store.get(this.key(region, 'job'));
      if (job?.state === 'failed' || job?.state === 'collecting') this.scheduleRetry(region, job);
    }
  }

  key(region, kind) {
    return `market-scan:${kind}:${region}`;
  }

  nextCollection(region, now = Date.now()) {
    const saved = this.store.get(this.key(region, 'job'));
    const snapshot = this.store.get(this.key(region, 'snapshot'));
    const guard = this.store.get('guard:esi');
    if (guard?.until === null || (saved?.state === 'failed' && saved.error?.retryable === false)) {
      return { at: null, reason: 'upstream_access_or_resource_unavailable' };
    }
    if (guard?.until > now) return { at: guard.until, reason: 'esi_backoff' };
    if (saved?.lease_until > now) return { at: saved.lease_until, reason: 'active_collection' };
    if (saved?.retry_at > now) return { at: saved.retry_at, reason: saved.error?.error_code === 'ESI_SNAPSHOT_WINDOW'
      ? 'wait_for_next_esi_cache_window' : 'retry_after_collection_failure' };
    const expires = Date.parse(snapshot?.freshness.expires_at);
    if (expires > now) return { at: expires + time.second, reason: 'current_snapshot_still_fresh' };
    const active = this.store.get('market-scan:active');
    if (active?.until > now) return { at: now + time.second, reason: 'another_region_collecting' };
    return { at: now, reason: 'ready_to_collect' };
  }

  maintain() {
    for (let offset = 0; offset < this.scheduledRegions.length; offset++) {
      const index = (this.nextScheduledRegion + offset) % this.scheduledRegions.length;
      const region = this.scheduledRegions[index];
      const { at } = this.nextCollection(region);
      if (at !== null && at <= Date.now() && !this.jobs.has(region)) {
        this.nextScheduledRegion = (index + 1) % this.scheduledRegions.length;
        this.start(region, { automatic: true });
        return;
      }
    }
  }

  status(region) {
    const now = Date.now();
    const snapshot = this.store.get(this.key(region, 'snapshot'));
    const available = snapshot?.retain_until > now;
    const stale = available && Date.parse(snapshot.freshness.expires_at) <= now;
    const saved = this.store.get(this.key(region, 'job'));
    const local = this.progress.get(region);
    const job = local && local.id === saved?.id ? local : saved;
    const collecting = job?.state === 'collecting' && job.lease_until > now;
    const failed = job?.state === 'failed';
    let lastError = failed ? job.error : job?.state === 'collecting' && !collecting
      ? { error_code: 'SCAN_INTERRUPTED', message: 'Regional snapshot collection was interrupted.', retryable: true } : null;
    const guard = this.store.get('guard:esi');
    if (!collecting && (guard?.until === null || guard?.until > now)) lastError = {
      error_code: guard.until === null ? 'ESI_ACCESS_REFUSED' : 'ESI_BACKOFF', message: guard.reason,
      retryable: guard.until !== null, retry_at: guard.until ? iso(guard.until) : null,
    };
    const active = this.store.get('market-scan:active');
    const otherRegion = active?.until > now && active.region !== region ? active.region : null;
    const retry = Math.max(job?.retry_at ?? 0, guard?.until ?? 0);
    const elapsed = (Date.parse(job?.last_progress_at) - Date.parse(job?.started_at)) / time.second;
    const throughput = elapsed > 0 && job.pages_completed > 1 ? (job.pages_completed - 1) / elapsed : null;
    const planned = this.scheduledRegions.includes(region) ? this.nextCollection(region, now) : null;
    return {
      region_id: region, status: collecting ? 'collecting' : (available && !stale) ? 'ready' : lastError ? 'failed' : available ? 'stale' : 'idle',
      job_id: job?.id ?? null, pages_completed: job?.pages_completed ?? 0, pages_total: job?.pages_total ?? null,
      progress_percent: job?.pages_total ? Math.round(10000 * job.pages_completed / job.pages_total) / 100 : null,
      started_at: job?.started_at ?? null, last_progress_at: job?.last_progress_at ?? null,
      pages_per_second: throughput === null ? null : +throughput.toFixed(2),
      estimated_remaining_seconds: collecting && throughput && job.pages_total
        ? Math.ceil((job.pages_total - job.pages_completed) / throughput) : null,
      collecting_cache_boundary: job?.boundary ? iso(job.boundary) : null,
      remaining_cache_window_seconds: collecting && job.boundary ? Math.max(0, Math.floor((job.boundary - now) / time.second)) : null,
      estimated_collection_seconds: job?.estimated_ms ? Math.ceil(job.estimated_ms / time.second) : null,
      active_collection_concurrency: collecting ? job?.concurrency ?? 1 : 0,
      page_service_p95_ms: job?.page_service_p95_ms ?? null, page_queue_p95_ms: job?.page_queue_p95_ms ?? null,
      page_request_samples: job?.page_request_samples ?? 0, page_failures: job?.page_failures ?? 0,
      page_inline_retries: 0, collection_attempt: job?.attempt ?? null,
      source_generation: job?.generation ? iso(job.generation) : null,
      consecutive_refresh_failures: job?.consecutive_failures ?? 0,
      consecutive_successful_refreshes: job?.consecutive_successes ?? 0,
      next_scheduled_collection_at: planned?.at != null && !collecting ? iso(planned.at) : null,
      scheduling_reason: planned?.reason ?? (retry > now ? 'retry_after_collection_failure' : null),
      refresh_failure_count: job?.failures ?? 0,
      last_refresh_failure: job?.last_failure ?? job?.error ?? null,
      last_successful_snapshot_at: snapshot?.completed_at ?? (snapshot ? snapshot.freshness.fetched_at : null),
      snapshot_age_seconds: available
        ? Math.max(0, Math.floor((now - Date.parse(snapshot.freshness.last_modified ?? snapshot.freshness.fetched_at)) / time.second)) : null,
      next_poll_at: retry > now ? iso(retry) : collecting || otherRegion ? iso(now + 3 * time.second) : null,
      waiting_for_region_id: otherRegion,
      snapshot_available: Boolean(available), snapshot_complete: Boolean(available), snapshot_stale: Boolean(stale),
      snapshot_order_count: available ? snapshot.order_count ?? null : null,
      snapshot_pages: available ? snapshot.pages ?? null : null,
      snapshot_freshness: available ? { ...snapshot.freshness, stale } : null, last_error: lastError,
    };
  }

  cached(region) {
    const current = this.snapshots.get(region);
    return current && Date.parse(current.freshness.expires_at) > Date.now() ? current : null;
  }

  async load(region, { freshOnly = false } = {}) {
    const meta = this.store.get(this.key(region, 'snapshot'));
    if (!meta || meta.retain_until <= Date.now()) return null;
    if (freshOnly && Date.parse(meta.freshness.expires_at) <= Date.now()) return null;
    const current = this.snapshots.get(region);
    if (current?.snapshot_id === meta.id) return current;
    if (!this.loads.has(region)) {
      const task = (async () => {
        const saved = this.store.get(this.key(region, 'snapshot-data'));
        if (saved?.id !== meta.id) return null;
        try {
          const data = JSON.parse((await decompress(Buffer.from(saved.payload, 'base64'))).toString());
          const snapshot = { data, freshness: meta.freshness, snapshot_id: meta.id };
          this.snapshots.clear();
          this.snapshots.set(region, snapshot);
          return snapshot;
        } catch {
          return null;
        }
      })().finally(() => this.loads.delete(region));
      this.loads.set(region, task);
    }
    return this.loads.get(region);
  }

  scheduleRetry(region, job) {
    if (this.retries.has(region) || job.error?.retryable === false) return;
    if ((job.attempt ?? 1) >= maxAttempts && job.error?.error_code !== 'ESI_SNAPSHOT_WINDOW') return;
    const guard = this.store.get('guard:esi');
    if (guard?.until === null) return;
    const at = Math.max(Date.now() + time.second, job.retry_at ?? 0, job.lease_until ?? 0,
      guard?.until ?? 0, this.store.get('market-scan:active')?.until ?? 0);
    // Avoid long Node timer overflow and let another process hold the same retry safely.
    const timer = setTimeout(() => {
      this.retries.delete(region);
      const current = this.store.get(this.key(region, 'job'));
      if (current?.id !== job.id || current.state === 'ready') return;
      if (!this.start(region, { automatic: true })) this.scheduleRetry(region, current);
    }, Math.min(at - Date.now(), 2_147_483_647));
    timer.unref();
    this.retries.set(region, timer);
  }

  start(region, { automatic = false } = {}) {
    if (this.jobs.has(region)) return this.jobs.get(region);
    const now = Date.now();
    const key = this.key(region, 'job');
    const current = this.store.get(key);
    if (current?.lease_until > now || current?.retry_at > now || this.store.get('market-scan:active')?.until > now) return null;
    const job = this.store.transaction(() => {
      const previous = this.store.get(key);
      if (previous?.lease_until > now || previous?.retry_at > now) return null;
      const guard = this.store.get('guard:esi');
      if (guard?.until === null || guard?.until > now) return null;
      if (this.store.get('market-scan:active')?.until > now) return null;
      const deferred = previous?.error?.error_code === 'ESI_SNAPSHOT_WINDOW';
      const pace = previous?.pace_per_page_ms ?? initialPagePace;
      // Lower an estimate that blocked admission. Page deadlines still enforce the ESI cache boundary.
      const nextPace = deferred ? Math.min(initialPagePace, Math.max(minimumPagePace, Math.round(pace * .75))) : pace;
      const continuing = automatic && previous?.state !== 'ready' && !previous?.restart_cycle_at && !deferred;
      const next = { id: randomUUID(), state: 'collecting', started_at: iso(now), last_progress_at: iso(now),
        pages_completed: 0, pages_total: null, lease_until: now + lease,
        failures: previous?.failures ?? 0, last_failure: previous?.last_failure ?? previous?.error ?? null,
        consecutive_failures: previous?.consecutive_failures ?? 0, consecutive_successes: previous?.consecutive_successes ?? 0,
        pace_per_page_ms: nextPace, attempt: continuing ? (previous?.attempt ?? 0) + 1 : 1 };
      if (previous?.state === 'collecting' && previous.lease_until <= now) {
        recordTask(this.store, 'regional', Date.parse(previous.started_at) || now,
          { outcome: 'recovered', region_id: region, error_code: 'SCAN_LEASE_EXPIRED', pages: previous.pages_completed });
      }
      this.store.set(key, next, now + retention);
      this.store.set('market-scan:active', { id: next.id, region, until: next.lease_until }, next.lease_until);
      return next;
    });
    if (!job) return null;
    clearTimeout(this.retries.get(region));
    this.retries.delete(region);
    this.progress.set(region, job);
    const update = (patch, write) => this.store.transaction(() => {
      if (this.store.get(key)?.id !== job.id || this.store.get('market-scan:active')?.id !== job.id) return false;
      write?.();
      Object.assign(job, patch);
      this.store.set(key, job, Date.now() + retention);
      if (this.store.get('market-scan:active')?.id === job.id) {
        if (job.lease_until) this.store.set('market-scan:active', { id: job.id, region, until: job.lease_until }, job.lease_until);
        else this.store.remove('market-scan:active');
      }
      return true;
    });
    const task = (async () => {
      let written = now;
      const cancellation = new AbortController();
      const interrupted = new Promise((resolve, reject) => cancellation.signal.addEventListener('abort',
        () => reject(cancellation.signal.reason), { once: true }));
      let firstPageAt;
      const services = [];
      const queues = [];
      const timing = ({ queue_ms, service_ms }) => {
        services.push(service_ms);
        queues.push(queue_ms);
        if (services.length > 64) { services.shift(); queues.shift(); }
        job.page_request_samples = (job.page_request_samples ?? 0) + 1;
      };
      const estimate = (total) => {
        job.estimated_ms = (total - 1) * Math.max(minimumPagePace, job.pace_per_page_ms) + this.margin;
        return job.estimated_ms;
      };
      const observe = () => {
        job.page_service_p95_ms = percentile(services, .95);
        job.page_queue_p95_ms = percentile(queues, .95);
      };
      const learn = () => {
        if (firstPageAt === undefined || job.pages_completed < 16) return;
        const observed = (Date.parse(job.last_progress_at) - firstPageAt) / (job.pages_completed - 1);
        job.pace_per_page_ms = Math.round(Math.max(observed, .75 * job.pace_per_page_ms + .25 * observed));
      };
      const renew = setInterval(() => {
        const at = Date.now();
        if (at - Date.parse(job.last_progress_at) >= this.progressTimeout) {
          cancellation.abort(new UserError('Regional collection stopped making progress.', { code: 'SCAN_WATCHDOG_TIMEOUT', retryable: true }));
          return;
        }
        if (at - written < checkpoint) return;
        try {
          observe();
          if (update({ lease_until: at + lease })) written = at;
        } catch {
          // A later checkpoint will retry. The final install still checks ownership.
        }
      }, this.checkpointInterval);
      renew.unref();
      try {
        const collection = this.collect(region, (completed, total, generation) => {
          cancellation.signal.throwIfAborted();
          const at = Date.now();
          if (completed === 1) firstPageAt = at;
          Object.assign(job, { pages_completed: completed, pages_total: total, last_progress_at: iso(at),
            ...(generation && { boundary: generation.boundary, generation: generation.generation }) });
          if (at - written >= checkpoint) observe();
          if ((completed === 1 || at - written >= checkpoint) && !update({ lease_until: at + lease })) {
            throw new UserError('This regional snapshot job has been replaced.', { code: 'SCAN_INTERRUPTED', retryable: true });
          }
          if (completed === 1 || at - written >= checkpoint) written = at;
        }, { planCollection: estimate, onTiming: timing, signal: cancellation.signal,
          onPageFailure: () => { job.page_failures = (job.page_failures ?? 0) + 1; }, collectionConcurrency: () => {
          job.concurrency = services.length < 8 ? 4 : Math.max(2, Math.min(4, Math.ceil(percentile(services, .8) / 300) + 1));
          return job.concurrency;
        } });
        const snapshot = await Promise.race([collection, interrupted]);
        if (snapshot.cacheable === false) throw new UserError('ESI did not permit caching a page in the regional snapshot.',
          { code: 'ESI_BACKOFF', retryAt: Date.parse(snapshot.freshness.expires_at) });
        const payload = (await compress(JSON.stringify(snapshot.data))).toString('base64');
        const retainUntil = Date.parse(snapshot.freshness.expires_at) + retention;
        observe();
        learn();
        const installed = update({ state: 'ready', lease_until: 0, consecutive_failures: 0,
          consecutive_successes: job.consecutive_successes + 1 }, () => {
          const current = this.store.get(this.key(region, 'snapshot'));
          if (current?.freshness.last_modified > snapshot.freshness.last_modified) {
            throw new UserError('ESI returned a regional generation older than the last complete snapshot.',
              { code: 'ESI_SNAPSHOT_CHANGED', retryAt: Date.parse(snapshot.freshness.expires_at) });
          }
          this.store.pruneRegionalSnapshots(Date.now());
          this.store.set(this.key(region, 'snapshot-data'), { id: job.id, payload }, retainUntil);
          this.store.set(this.key(region, 'snapshot'), { id: job.id, freshness: snapshot.freshness,
            pages: job.pages_total, order_count: snapshot.data.length, completed_at: iso(Date.now()), retain_until: retainUntil }, retainUntil);
          recordTask(this.store, 'regional', now, { outcome: 'success', region_id: region, pages: job.pages_total, orders: snapshot.data.length });
        });
        if (!installed) return null;
        const complete = { ...snapshot, snapshot_id: job.id };
        this.snapshots.clear();
        this.snapshots.set(region, complete);
        return complete;
      } catch (error) {
        observe();
        const deferred = error.code === 'ESI_SNAPSHOT_WINDOW';
        if (!deferred) job.page_failures ??= 1;
        const restartCycle = job.attempt >= maxAttempts && !deferred;
        const retryAt = Math.max(Date.now() + time.second, error.retryAt ?? Date.now() + 10 * time.second,
          restartCycle ? Date.now() + 5 * time.minute : 0);
        const retryable = !['ESI_ACCESS_REFUSED', 'ESI_NOT_FOUND', 'MISSING_PERMISSION'].includes(error?.code);
        const failure = {
          error_code: error instanceof UserError ? error.code : 'SCAN_FAILED', retryable,
          retry_at: iso(retryAt), message: error instanceof UserError ? error.message : 'The regional market snapshot could not be collected.',
          ...(error instanceof UserError && error.context ? { additional_context: error.context } : {}),
        };
        update({ state: 'failed', lease_until: 0, retry_at: retryAt, restart_cycle_at: restartCycle ? retryAt : null,
          failures: job.failures + 1, error: failure,
          consecutive_failures: job.consecutive_failures + Number(!deferred),
          consecutive_successes: deferred ? job.consecutive_successes : 0,
          last_failure: { ...failure, failed_at: iso(Date.now()) } }, () =>
          recordTask(this.store, 'regional', now, { outcome: deferred ? 'deferred' : 'failure', region_id: region,
            error_code: failure.error_code, retry_at: failure.retry_at, pages: job.pages_completed }));
        return null;
      } finally {
        clearInterval(renew);
      }
    })().finally(() => {
      this.jobs.delete(region);
      this.progress.delete(region);
      if (job.state === 'failed') this.scheduleRetry(region, job);
    });
    this.jobs.set(region, task);
    return task;
  }

  async read(region) {
    const snapshot = this.cached(region) ?? await this.load(region);
    if (snapshot && Date.parse(snapshot.freshness.expires_at) > Date.now()) {
      this.store.metrics?.count('regional_snapshot_fresh_served');
      return snapshot;
    }
    const job = this.start(region);
    if (snapshot) {
      this.store.metrics?.count('regional_snapshot_stale_served');
      return { ...snapshot, freshness: { ...snapshot.freshness, stale: true } };
    }
    return job ? Promise.race([job, sleep(1_500, null, { ref: false })]) : null;
  }
}
