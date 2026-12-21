import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';
import { time, UserError } from './config.js';

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const retention = time.hour;
const lease = 45 * time.second;
const iso = (ms) => new Date(ms).toISOString();

export class RegionalSnapshots {
  constructor(store, collect) {
    Object.assign(this, { store, collect });
    this.snapshots = new Map();
    this.jobs = new Map();
    this.loads = new Map();
  }

  key(region, kind) {
    return `market-scan:${kind}:${region}`;
  }

  status(region) {
    const now = Date.now();
    const snapshot = this.store.get(this.key(region, 'snapshot'));
    const available = snapshot?.retain_until > now;
    const stale = available && Date.parse(snapshot.freshness.expires_at) <= now;
    const job = this.store.get(this.key(region, 'job'));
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
    return {
      region_id: region, status: collecting ? 'collecting' : (available && !stale) ? 'ready' : lastError ? 'failed' : available ? 'stale' : 'idle',
      job_id: job?.id ?? null, pages_completed: job?.pages_completed ?? 0, pages_total: job?.pages_total ?? null,
      progress_percent: job?.pages_total ? Math.round(10000 * job.pages_completed / job.pages_total) / 100 : null,
      started_at: job?.started_at ?? null, last_progress_at: job?.last_progress_at ?? null,
      next_poll_at: retry > now ? iso(retry) : collecting || otherRegion ? iso(now + 3 * time.second) : null,
      waiting_for_region_id: otherRegion,
      snapshot_available: Boolean(available), snapshot_complete: Boolean(available), snapshot_stale: Boolean(stale),
      snapshot_freshness: available ? { ...snapshot.freshness, stale } : null, last_error: lastError,
    };
  }

  cached(region) {
    const current = this.snapshots.get(region);
    return current && Date.parse(current.freshness.expires_at) > Date.now() ? current : null;
  }

  async load(region) {
    const meta = this.store.get(this.key(region, 'snapshot'));
    if (!meta || meta.retain_until <= Date.now()) return null;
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

  start(region) {
    if (this.jobs.has(region)) return this.jobs.get(region);
    const now = Date.now();
    const key = this.key(region, 'job');
    const job = this.store.transaction(() => {
      const previous = this.store.get(key);
      if (previous?.lease_until > now || previous?.retry_at > now) return null;
      const guard = this.store.get('guard:esi');
      if (guard?.until === null || guard?.until > now) return null;
      if (this.store.get('market-scan:active')?.until > now) return null;
      const next = { id: randomUUID(), state: 'collecting', started_at: iso(now), last_progress_at: iso(now),
        pages_completed: 0, pages_total: null, lease_until: now + lease };
      this.store.set(key, next, now + retention);
      this.store.set('market-scan:active', { id: next.id, region, until: next.lease_until }, next.lease_until);
      return next;
    });
    if (!job) return null;
    const update = (patch, write) => this.store.transaction(() => {
      if (this.store.get(key)?.id !== job.id) return false;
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
      try {
        const snapshot = await this.collect(region, (completed, total) => {
          const at = Date.now();
          if (!update({ pages_completed: completed, pages_total: total, last_progress_at: iso(at), lease_until: at + lease })) {
            throw new UserError('This regional snapshot job has been replaced.', { code: 'SCAN_INTERRUPTED', retryable: true });
          }
        });
        if (snapshot.cacheable === false) throw new UserError('ESI did not permit caching a page in the regional snapshot.',
          { code: 'ESI_BACKOFF', retryAt: Date.parse(snapshot.freshness.expires_at) });
        const payload = (await compress(JSON.stringify(snapshot.data))).toString('base64');
        const retainUntil = Date.parse(snapshot.freshness.expires_at) + retention;
        const installed = update({ state: 'ready', lease_until: 0 }, () => {
          this.store.pruneRegionalSnapshots(Date.now());
          this.store.set(this.key(region, 'snapshot-data'), { id: job.id, payload }, retainUntil);
          this.store.set(this.key(region, 'snapshot'), { id: job.id, freshness: snapshot.freshness, retain_until: retainUntil }, retainUntil);
        });
        if (!installed) return null;
        const complete = { ...snapshot, snapshot_id: job.id };
        this.snapshots.clear();
        this.snapshots.set(region, complete);
        return complete;
      } catch (error) {
        const retryAt = Math.max(Date.now() + 10 * time.second, error.retryAt ?? 0);
        update({ state: 'failed', lease_until: 0, retry_at: retryAt, error: {
          error_code: error instanceof UserError ? error.code : 'SCAN_FAILED', retryable: true,
          retry_at: iso(retryAt), message: error instanceof UserError ? error.message : 'The regional market snapshot could not be collected.',
        } });
        return null;
      }
    })().finally(() => this.jobs.delete(region));
    this.jobs.set(region, task);
    return task;
  }

  async read(region) {
    const snapshot = this.cached(region) ?? await this.load(region);
    if (snapshot && Date.parse(snapshot.freshness.expires_at) > Date.now()) return snapshot;
    const job = this.start(region);
    if (snapshot) return { ...snapshot, freshness: { ...snapshot.freshness, stale: true } };
    return job ? Promise.race([job, sleep(1_500, null, { ref: false })]) : null;
  }
}
