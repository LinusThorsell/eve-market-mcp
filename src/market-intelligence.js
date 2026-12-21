import { randomUUID } from 'node:crypto';
import { time, UserError } from './config.js';
import { backgroundRequests } from './esi.js';
import { historyStats, isk } from './trade-math.js';
import { recordTask } from './operations.js';

const iso = (ms) => new Date(ms).toISOString();
const day = (ms) => iso(ms).slice(0, 10);
const windowEnd = () => Date.parse(day(Date.now()));
const newest = (a, b) => b.date.localeCompare(a.date);
const quantile = (values, fraction) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  return sorted[lower] + (sorted[Math.ceil(position)] - sorted[lower]) * (position - lower);
};

export function summarizeHistory(rows, days, end = windowEnd()) {
  const cutoff = day(end - days * time.day);
  const recent = rows.filter((row) => row.date >= cutoff && row.date < day(end) && row.volume > 0 && row.average > 0).sort(newest);
  const volumes = recent.map(({ volume }) => volume);
  const prices = recent.map(({ average }) => average);
  const volume = volumes.reduce((sum, units) => sum + units, 0);
  const medianReported = quantile(volumes, .5);
  const trailing = Math.min(7, Math.floor(days / 2));
  const recentStart = day(end - trailing * time.day);
  const recentUnits = recent.filter(({ date }) => date >= recentStart).reduce((sum, row) => sum + row.volume, 0);
  const previous = trailing ? (volume - recentUnits) / (days - trailing) : null;
  const concentration = volume ? Math.max(...volumes) / volume : null;
  const latest = recent[0];
  const datePrices = new Map(recent.map(({ date, average }) => [date, average]));
  const change = (daysBack) => {
    const basis = latest && datePrices.get(day(Date.parse(latest.date) - daysBack * time.day));
    return basis ? isk(100 * (latest.average / basis - 1)) : null;
  };
  return { ...historyStats(recent, days),
    days_requested: days, days_with_activity: recent.length, median_daily_volume: quantile(
      volumes.concat(Array(Math.max(0, days - volumes.length)).fill(0)), .5),
    median_reported_day_volume: medianReported, latest_daily_average_isk: prices[0] ?? null,
    lower_quartile_daily_price_isk: quantile(prices, .25),
    volume_weighted_price_isk: volume ? isk(recent.reduce((sum, row) => sum + row.average * row.volume, 0) / volume) : null,
    recent_volume_days: trailing, recent_average_daily_volume: trailing ? recentUnits / trailing : null,
    earlier_average_daily_volume: previous, recent_volume_change_percent: previous ? 100 * (recentUnits / trailing / previous - 1) : null,
    recent_to_baseline_volume_ratio: previous ? recentUnits / trailing / previous : null,
    latest_reported_day: latest?.date ?? null,
    daily_price_change_1d_percent: change(1), daily_price_change_3d_percent: change(3), daily_price_change_7d_percent: change(7),
    largest_day_volume_share: concentration,
    anomalous_volume_days: recent.filter((row) => recent.length >= 4
      && (row.volume / volume >= .35 || row.volume >= 4 * medianReported))
      .map(({ date, volume: units }) => ({ date, units, share: units / volume })),
  };
}

export class MarketIntelligence {
  constructor(store, market, universe, metrics) {
    Object.assign(this, { store, market, universe, metrics });
    this.jobs = new Map();
    this.waiters = new Map();
    this.market.intelligence = this;
  }

  record(region, type, history) {
    if (history.cacheable === false || !Array.isArray(history.daily)) return;
    const expires = Date.parse(history.freshness?.expires_at);
    if (!Number.isFinite(expires)) return;
    const previous = this.store.marketHistoryEntry(region, type);
    if (previous?.metrics_version === 2 && previous.expires >= expires) return;
    const daily = history.daily.map(({ date, average, volume }) => ({ date, average, volume }));
    this.store.saveMarketHistory(region, type, {
      type_id: type, status: daily.some(({ average, volume }) => average > 0 && volume > 0) ? 'available' : 'empty',
      expires, daily, freshness: history.freshness,
      metrics_version: 2, metrics_as_of: day(windowEnd()), metrics: summarizeHistory(daily, 14),
    });
  }

  history(entry, days) {
    if (!entry || entry.status !== 'available') return null;
    const metrics = days === 14 && entry.metrics_version === 2 && entry.metrics_as_of === day(windowEnd()) ? entry.metrics : summarizeHistory(entry.daily, days);
    return { ...metrics, freshness: { ...entry.freshness, stale: Date.parse(entry.freshness?.expires_at) <= Date.now() } };
  }

  details(region, type) {
    const entry = this.store.get(`market-index:details:${region}:${type}`);
    if (entry && entry.expires > Date.now()) return { ...entry, stale: false };
    const record = this.store.get(`sde:types/${type}.json`);
    const group = record?.body?.groupID && this.store.get(`sde:groups/${record.body.groupID}.json`);
    if (group?.body?.categoryID != null) {
      const expires = Math.min(record.expires, group.expires);
      return { market_group_id: record.body.marketGroupID ?? null, category_id: group.body.categoryID,
        expires, stale: expires <= Date.now() };
    }
    return entry && { ...entry, stale: true };
  }

  status(region) {
    const coverage = this.store.marketHistoryCoverage(region);
    const now = Date.now();
    const job = this.store.get(`market-index:job:${region}`);
    const newest = Math.max(0, ...coverage.map(({ fresh_until }) => fresh_until));
    const retry = job?.retry_until > now ? job.retry_until : job?.lease_until > now ? now + 5 * time.second : null;
    const universe = this.store.marketUniverseCoverage(region, now);
    const examined = universe.examined;
    const productivity = this.store.get(`market-index:pace:${region}`);
    const duty = this.store.get(`market-index:duty:${region}`);
    const rate = productivity?.active_ms > 0 ? productivity.requests * time.second / productivity.active_ms : job?.products_per_second ?? null;
    const newRate = productivity?.active_ms > 0 ? productivity.first_checks * time.second / productivity.active_ms : rate;
    const eta = newRate > 0 ? Math.ceil((universe.eligible - examined) / newRate) : null;
    const availability = duty?.active_ms > 0 ? duty.active_ms / (duty.active_ms + duty.paused_ms) : null;
    return { region_id: region, enriched_products: coverage.filter(({ status }) => status === 'available').length,
      fresh_products: coverage.filter(({ status, fresh_until }) => status === 'available' && fresh_until > now).length,
      stale_products: coverage.filter(({ status, fresh_until }) => status === 'available' && fresh_until <= now).length,
      known_missing_products: coverage.filter(({ status, expires }) => status !== 'available' && expires > now).length,
      latest_history_expiry: newest ? iso(newest) : null, next_poll_at: retry ? iso(retry) : null,
      universe: { ...universe, unexamined: universe.eligible - examined,
        examined_fraction: universe.eligible ? examined / universe.eligible : null,
        enriched_fraction: universe.eligible ? (universe.fresh + universe.stale) / universe.eligible : null,
        initial_coverage_active_seconds: eta,
        initial_coverage_wall_seconds: eta === null || availability === null ? null : Math.ceil(eta / availability),
        snapshot_id: this.store.get(`market-index:universe:${region}`)?.generation ?? null },
      enrichment_products_per_active_second: rate,
      enrichment: { processing_active_ms: productivity?.active_ms ?? 0, sampled_paused_ms: duty?.paused_ms ?? 0,
        first_checks: productivity?.first_checks ?? 0, refreshes: productivity?.refreshes ?? 0, measured_active_fraction: availability,
        first_checks_per_active_second: newRate },
      paused_for_regional_collection: this.store.regionalActive(now),
      generation: job?.id ?? null, update: job ? { ...job, running: job.lease_until > now } : null,
    };
  }

  updateUniverse(region, snapshot) {
    if (!snapshot?.snapshot_id || this.store.get(`market-index:universe:${region}`)?.generation === snapshot.snapshot_id) return;
    const counts = new Map();
    for (const order of snapshot.data) {
      if (!Number.isSafeInteger(order.type_id) || order.volume_remain <= 0) continue;
      const count = counts.get(order.type_id) ?? { buy: 0, sell: 0, orders: 0, lowAsk: Infinity };
      count[order.is_buy_order ? 'buy' : 'sell'] += order.volume_remain;
      if (!order.is_buy_order) count.lowAsk = Math.min(count.lowAsk, order.price);
      count.orders++;
      counts.set(order.type_id, count);
    }
    this.store.saveMarketUniverse(region, snapshot.snapshot_id, new Map([...counts].map(([type, count]) => [
      type, Math.log1p(Math.min(100_000, count.buy, count.sell)) + Math.log1p(Math.min(100, count.orders))
        + (count.lowAsk <= 5_000_000 && Math.min(count.buy, count.sell) >= 10 ? 3 : 0),
    ])));
  }

  async maintain(regions) {
    if (this.store.regionalActive()) return;
    for (let i = 0; i < regions.length; i++) {
      const position = ((this.nextRegion ?? 0) + i) % regions.length;
      const region = regions[position];
      if (this.store.regionalActive()) return;
      if (this.jobs.has(region)) continue;
      const previous = this.store.get(`market-index:job:${region}`);
      if (previous?.retry_until > Date.now()) continue;
      this.importHistory(region);
      const complete = this.store.get(`market-scan:snapshot:${region}`);
      if (complete?.id && complete.id !== this.store.get(`market-index:universe:${region}`)?.generation) {
        this.updateUniverse(region, await this.market.regional.load(region));
      }
      const targets = this.store.marketHistoryWork(region, Date.now());
      if (targets.length && !this.store.regionalActive()) {
        this.nextRegion = (position + 1) % regions.length;
        this.start(region, targets, complete?.id ?? null);
        return this.jobs.get(region)?.done;
      }
    }
  }

  importHistory(region) {
    const marker = `market-index:import:${region}`;
    const position = this.store.get(marker);
    if (position?.complete) return;
    const keys = this.store.marketHistoryCacheKeys(region, position?.after);
    const minimum = day(windowEnd() - 90 * time.day);
    const today = day(windowEnd());
    for (const key of keys) {
      const source = this.store.get(key);
      if (!Array.isArray(source?.body) || source.cacheable === false || !(source.expires > Date.now() - 30 * time.day)) continue;
      const type = Number(key.slice(key.lastIndexOf('=') + 1));
      const daily = source.body.filter(({ date }) => date >= minimum && date < today);
      this.record(region, type, { daily, freshness: this.market.esi.snapshot(source, null).freshness });
    }
    this.store.set(marker, { after: keys.at(-1), complete: keys.length < 96 });
  }

  async work(region, priorities, snapshotId, categoryFilters) {
    const now = Date.now();
    const guard = this.store.get('guard:esi');
    if (guard?.until === null || guard?.until > now || this.store.regionalActive(now)) return;
    const indexed = new Map(this.store.marketHistoryCoverage(region).map((entry) => [entry.type_id, entry]));
    const targets = [];
    for (const item of priorities) {
      const { type_id } = item;
      const row = indexed.get(type_id);
      const details = categoryFilters ? this.details(region, type_id) : null;
      if (details && !details.stale && !categoryFilters(details)) continue;
      if (!row || row.expires <= now || (categoryFilters && (!details || details.stale))) targets.push(item);
      if (targets.length >= 48) break;
    }
    if (!targets.length) return;
    const job = { id: randomUUID(), snapshot_id: snapshotId, started_at: iso(now), lease_until: now + 90 * time.second,
      completed: 0, target: targets.length, requests_completed: 0, first_checks: 0, refreshes: 0, last_error: null };
    const previous = this.store.get(`market-index:job:${region}`);
    if (!this.store.marketIndexLease(region, job, now)) return;
    if (previous?.id && previous.lease_until > 0 && !previous.finished_at) recordTask(this.store, 'history',
      Date.parse(previous.started_at) || now, { outcome: 'recovered', region_id: region, error_code: 'HISTORY_LEASE_EXPIRED' });
    const key = `market-index:job:${region}`;
    const save = () => {
      if (this.store.get(key)?.id === job.id) this.store.set(key, job, Date.now() + time.day);
    };
    for (const { type_id } of targets) {
      if (this.store.get(key)?.id !== job.id) return;
      if (this.store.regionalActive()) { job.pause_reason = 'regional_collection'; break; }
      try {
        if (categoryFilters) {
          let details = this.details(region, type_id);
          if (!details || details.stale) {
            const type = await this.universe.itemType(type_id);
            const { body: group } = await this.universe.staticData.read('groups', type.group_id);
            details = { market_group_id: type.market_group_id, category_id: group.categoryID,
              expires: Date.now() + time.hour };
            this.store.set(`market-index:details:${region}:${type_id}`, details, details.expires + time.day);
          }
          if (!categoryFilters(details)) continue;
        }
        const current = this.store.marketHistoryEntry(region, type_id);
        if (!current || current.expires <= Date.now()) {
          const history = await this.market.history({ region_id: region, type_id, days: 90 });
          this.record(region, type_id, history);
          job.requests_completed++;
          if (current) job.refreshes++;
          else job.first_checks++;
        }
      } catch (error) {
        if (error instanceof UserError && error.code === 'ESI_NOT_FOUND') {
          const old = this.store.marketHistoryEntry(region, type_id);
          this.store.saveMarketHistory(region, type_id, {
            ...old, type_id, status: old?.status ?? 'missing', expires: Math.max(Date.now() + time.hour, error.retryAt ?? 0),
          });
          job.requests_completed++;
          if (old) job.refreshes++;
          else job.first_checks++;
        } else if (error instanceof UserError && error.code === 'ESI_BACKGROUND_DEFERRED') {
          job.pause_reason = 'regional_collection';
          break;
        } else if (error instanceof UserError && error.code === 'STATIC_NOT_FOUND') {
          this.store.set(`market-index:details:${region}:${type_id}`,
            { category_id: null, market_group_id: null, expires: error.retryAt ?? Date.now() + time.hour });
        } else {
          job.last_error = error instanceof UserError ? error.code : 'MARKET_INDEX_FAILED';
          job.retry_until = Math.max(Date.now() + time.minute, error.retryAt ?? 0);
          break;
        }
      } finally {
        job.completed++;
        job.last_progress_at = iso(Date.now());
        job.products_per_second = job.requests_completed > 1
          ? Number((job.requests_completed * time.second / Math.max(time.second, Date.now() - now)).toFixed(2)) : null;
        job.lease_until = Date.now() + 90 * time.second;
        save();
        if (this.store.marketHistoryEntry(region, type_id)?.status === 'available') this.waiters.get(region)?.();
      }
    }
    job.lease_until = 0;
    job.finished_at = iso(Date.now());
    save();
    if (this.store.get(key)?.id !== job.id) return;
    const paceKey = `market-index:pace:${region}`;
    const pace = this.store.get(paceKey) ?? { active_ms: 0, requests: 0, first_checks: 0, refreshes: 0 };
    this.store.set(paceKey, { active_ms: pace.active_ms + Math.max(1, Date.now() - now), requests: pace.requests + job.requests_completed,
      first_checks: pace.first_checks + job.first_checks, refreshes: pace.refreshes + job.refreshes });
    recordTask(this.store, 'history', now, { outcome: job.last_error ? 'failure' : job.pause_reason ? 'deferred' : 'success',
      region_id: region, error_code: job.last_error, first_checks: job.first_checks, refreshes: job.refreshes, products: job.requests_completed });
  }

  start(region, priorities, snapshotId, categoryFilters) {
    if (this.jobs.has(region)) return this.jobs.get(region).first;
    const first = Promise.withResolvers();
    this.waiters.set(region, first.resolve);
    const done = backgroundRequests(() => this.work(region, priorities, snapshotId, categoryFilters)).catch(() => {
      this.metrics?.count('market_index_background_error');
    }).finally(() => {
      first.resolve();
      this.waiters.delete(region);
      this.jobs.delete(region);
    });
    this.jobs.set(region, { first: first.promise, done });
    return first.promise;
  }
}
