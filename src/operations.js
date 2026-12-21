import { time } from './config.js';
import { foregroundBuckets } from './metrics.js';

const iso = (value) => value == null ? null : new Date(value).toISOString();
const retained = 14 * time.day;

export function recordTask(store, kind, started, { outcome, at = Date.now(), ...details }) {
  const key = `operations:task:${kind}`;
  store.transaction(() => {
    const previous = store.get(key) ?? { success: 0, failure: 0, deferred: 0, recovered: 0, durations: [] };
    const elapsed = Math.max(0, at - started);
    const consecutive = outcome === 'success' || outcome === 'failure'
      ? (previous.last_outcome === outcome ? previous.consecutive : 0) + 1 : previous.consecutive;
    store.set(key, { ...previous, [outcome]: previous[outcome] + 1, consecutive,
      last_outcome: outcome === 'success' || outcome === 'failure' ? outcome : previous.last_outcome,
      last_success_at: outcome === 'success' ? iso(at) : previous.last_success_at ?? null,
      last_finished_at: iso(at), durations: [...previous.durations.slice(-127), elapsed] });
    store.recordOperation(kind, { outcome, duration_ms: elapsed, ...details }, at);
  });
}

function percentile(samples, fraction) {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1] ?? null;
}

function taskStatus(store) {
  return Object.fromEntries(['regional', 'history', 'trading'].flatMap((kind) => {
    const row = store.get(`operations:task:${kind}`);
    if (!row) return [];
    const { durations, ...totals } = row;
    return [[kind, { ...totals, consecutive_successes: row.last_outcome === 'success' ? row.consecutive : 0,
      consecutive_failures: row.last_outcome === 'failure' ? row.consecutive : 0,
      duration_ms: { samples: durations.length, p50: percentile(durations, .5), p95: percentile(durations, .95) } }]];
  }));
}

export function workerState(store, regions, now = Date.now()) {
  const heartbeat = store.get('market-maintenance:heartbeat');
  const tasks = [];
  for (const region of regions) {
    const collector = store.get(`market-scan:job:${region}`);
    const indexing = store.get(`market-index:job:${region}`);
    if (collector?.state === 'collecting') tasks.push({ task: 'regional', region_id: region, since: collector.started_at,
      last_progress_at: collector.last_progress_at, lease_until: iso(collector.lease_until) });
    if (indexing?.lease_until > now || (indexing?.lease_until && !indexing.finished_at)) tasks.push({
      task: 'history', region_id: region, since: indexing.started_at,
      last_progress_at: indexing.last_progress_at, lease_until: iso(indexing.lease_until),
    });
  }
  const trading = store.get('trade-tracking:status');
  if (trading?.state === 'running') tasks.push({ task: 'trading', since: trading.started_at, last_progress_at: trading.last_progress_at });
  const fresh = Date.parse(heartbeat?.at) > now - 75 * time.second;
  const stalled = tasks.some((task) => (task.lease_until && Date.parse(task.lease_until) <= now)
    || (task.task === 'trading' && Date.parse(task.last_progress_at ?? task.since) < now - 10 * time.minute));
  const guard = store.get('guard:esi');
  const boundary = regions.map((id) => Date.parse(store.get(`market-scan:snapshot:${id}`)?.freshness.expires_at))
    .filter((at) => at > now).sort((a, b) => a - b)[0];
  return { heartbeat: heartbeat ?? null, state: !fresh ? 'heartbeat_missing_or_stale' : stalled ? 'stalled_or_abandoned'
    : tasks.length ? 'working' : guard?.until === null ? 'esi_access_refused' : guard?.until > now ? 'waiting_for_esi_backoff'
      : boundary ? 'waiting_for_cache_boundary' : 'idle',
  tasks, next_known_cache_boundary_at: iso(boundary), task_totals: taskStatus(store) };
}

export function sampleWorker(store, regions, previous, now = Date.now()) {
  const interval = previous ? Math.min(75 * time.second, Math.max(0, now - previous)) : 0;
  const records = regions.map((region_id) => {
    const snapshot = store.get(`market-scan:snapshot:${region_id}`);
    const indexing = store.get(`market-index:job:${region_id}`);
    const paused = store.regionalActive(now);
    const active = indexing?.lease_until > now && !paused;
    const counters = store.get(`market-index:duty:${region_id}`) ?? { active_ms: 0, paused_ms: 0 };
    if (active || paused) store.set(`market-index:duty:${region_id}`,
      { active_ms: counters.active_ms + (active ? interval : 0), paused_ms: counters.paused_ms + (paused ? interval : 0) });
    const coverage = store.marketUniverseCoverage(region_id, now);
    return { region_id, snapshot_id: snapshot?.id ?? null, expires_at: snapshot?.freshness.expires_at ?? null,
      published_at: snapshot?.completed_at ?? null, retained_until: iso(snapshot?.retain_until),
      examined: coverage.examined, eligible: coverage.eligible, paused, history_active: Boolean(active) };
  });
  store.recordOperation('sample', { regions: records, rss_bytes: process.memoryUsage.rss(), database_bytes: store.databaseSizes(),
    market_bucket: store.getFresh('public:esi-market-order-budget', now) ?? null }, now);
  store.db.prepare('DELETE FROM operations_log WHERE at < ?').run(now - retained);
}

export function soakReport(store, hours, now = Date.now()) {
  const since = now - hours * time.hour;
  const records = store.operationsSince(since);
  const metrics = { counters: {}, foreground: Array(foregroundBuckets.length + 1).fill(0) };
  const regions = new Map();
  const outcomes = {};
  const failures = {};
  const backoffs = [];
  const priorBackoff = store.latestOperationBefore('backoff', since);
  if (priorBackoff && (priorBackoff.until === null || priorBackoff.until > since)) backoffs.push(priorBackoff);
  const reasons = {};
  const tradingQuality = {};
  const marketServed = {};
  const lowestBuckets = Object.create(null);
  let lowestErrorBudget = null;
  let restarts = 0;
  let leaseRecoveries = 0;
  let first;
  let last;
  let previous;
  let peakRss = 0;
  for (const { at, kind, value } of records) {
    if (kind === 'worker_started') restarts++;
    else if (kind === 'backoff') backoffs.push({ at, until: value.until });
    else if (kind === 'requests') {
      for (const [key, count] of Object.entries(value.counters)) {
        const totals = key.startsWith('esi_') ? metrics.counters : key.startsWith('regional_snapshot_') ? marketServed : tradingQuality;
        totals[key] = (totals[key] ?? 0) + count;
      }
      if (value.lowest_esi_error_budget != null) lowestErrorBudget = Math.min(lowestErrorBudget ?? Infinity, value.lowest_esi_error_budget);
      for (const [key, fraction] of Object.entries(value.lowest_esi_bucket_fractions ?? {})) {
        lowestBuckets[key] = Math.min(lowestBuckets[key] ?? 1, fraction);
      }
      value.foreground.forEach((count, i) => { metrics.foreground[i] += count; });
    } else if (kind === 'sample') {
      first ??= { at, ...value };
      last = { at, ...value };
      peakRss = Math.max(peakRss, value.rss_bytes);
      for (const region of value.regions) {
        const totals = regions.get(region.region_id) ?? { first_examined: region.examined, fresh_ms: 0, stale_ms: 0, unavailable_ms: 0,
          history_active_ms: 0, history_paused_ms: 0, lowest_market_budget_fraction: null };
        const old = previous?.regions.find((entry) => entry.region_id === region.region_id);
        if (old && at - previous.at <= 75 * time.second) {
          const elapsed = at - previous.at;
          const addFreshness = (reading, from, to) => {
            const endFresh = Date.parse(reading.expires_at) || from;
            const endRetained = Date.parse(reading.retained_until) || from;
            const fresh = reading.snapshot_id ? Math.max(0, Math.min(to, endFresh) - from) : 0;
            const stale = reading.snapshot_id ? Math.max(0, Math.min(to, endRetained) - Math.max(from, endFresh)) : 0;
            totals.fresh_ms += fresh;
            totals.stale_ms += stale;
            totals.unavailable_ms += to - from - fresh - stale;
          };
          const published = Date.parse(region.published_at);
          if (region.snapshot_id !== old.snapshot_id && published > previous.at && published < at) {
            addFreshness(old, previous.at, published);
            addFreshness(region, published, at);
          } else addFreshness(old, previous.at, at);
          if (old.paused) totals.history_paused_ms += elapsed;
          else if (old.history_active) totals.history_active_ms += elapsed;
        }
        const bucket = value.market_bucket;
        if (bucket?.bucket_limit > 0) totals.lowest_market_budget_fraction =
          Math.min(totals.lowest_market_budget_fraction ?? 1, bucket.bucket_remaining / bucket.bucket_limit);
        regions.set(region.region_id, { ...totals, last_examined: region.examined, eligible: region.eligible,
          published_at: region.published_at, expires_at: region.expires_at });
      }
      previous = last;
    } else {
      const task = outcomes[kind] ??= {};
      task[value.outcome] = (task[value.outcome] ?? 0) + 1;
      if (value.outcome === 'recovered') leaseRecoveries++;
      if (value.error_code) {
        const key = `${kind}:${value.error_code}`;
        reasons[key] = (reasons[key] ?? 0) + 1;
      }
      if (value.outcome === 'failure') failures[kind] = { at: iso(at), error_code: value.error_code ?? null };
    }
  }
  const foregroundCount = metrics.foreground.reduce((sum, count) => sum + count, 0);
  const latency = (fraction) => {
    let seen = 0;
    const point = metrics.foreground.findIndex((count) => (seen += count) >= foregroundCount * fraction);
    return foregroundCount ? foregroundBuckets[point] ?? null : null;
  };
  const cutoff = Math.max(since, store.get('operations:started_at') ?? since);
  let blockedUntil = cutoff;
  let blockedMs = 0;
  for (const { at, until } of backoffs) {
    const end = Math.min(now, until ?? now);
    blockedMs += Math.max(0, end - Math.max(blockedUntil, at));
    blockedUntil = Math.max(blockedUntil, end);
  }
  return { since: iso(since), observed_from: iso(first?.at), observed_until: iso(last?.at), worker_starts: restarts, lease_recoveries: leaseRecoveries,
    task_outcomes: outcomes, task_failure_reasons: reasons, last_task_failures: failures,
    market: [...regions].map(([region_id, row]) => {
      const observed = row.fresh_ms + row.stale_ms + row.unavailable_ms;
      return { region_id, ...row, examined_growth: row.last_examined - row.first_examined,
        observed_ms: observed, fresh_fraction: observed ? row.fresh_ms / observed : null,
        stale_fraction: observed ? row.stale_ms / observed : null };
    }),
    esi: { request_and_rate_counters: metrics.counters, backoff_events: backoffs.filter(({ at }) => at >= since).length, observed_backoff_ms: blockedMs,
      lowest_error_budget_remaining: lowestErrorBudget, lowest_bucket_fractions_remaining: lowestBuckets },
    trading_data_quality_counts: tradingQuality,
    regional_snapshot_reads: marketServed,
    foreground_server_latency_ms: { samples: foregroundCount, p50_upper_bound: latency(.5), p95_upper_bound: latency(.95) },
    resources: first && last ? { start_database_bytes: first.database_bytes, end_database_bytes: last.database_bytes,
      start_worker_rss_bytes: first.rss_bytes, end_worker_rss_bytes: last.rss_bytes, peak_sampled_worker_rss_bytes: peakRss } : null,
    freshness_method: 'Uses consecutive worker samples and recorded cache expiries. Gaps over 75 seconds are excluded.' };
}
