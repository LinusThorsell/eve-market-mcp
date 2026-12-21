import { AsyncLocalStorage } from 'node:async_hooks';

export const foregroundBuckets = [20, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000];
const operationalSamples = () => ({ counters: {}, foreground: Array(foregroundBuckets.length + 1).fill(0),
  lowest_esi_error_budget: null, lowest_esi_bucket_fractions: Object.create(null) });

export class Metrics {
  constructor() {
    this.samples = new Map();
    this.errors = new Map();
    this.counters = new Map();
    this.sizes = new Map();
    this.tool = new AsyncLocalStorage();
    this.cache = { esi: { hits: 0, misses: 0 }, static: { hits: 0, misses: 0 } };
    this.operational = operationalSamples();
  }

  count(event) {
    this.counters.set(event, (this.counters.get(event) ?? 0) + 1);
    if (event.startsWith('esi_') || event.startsWith('trading_quality_') || event.startsWith('regional_snapshot_')
        || event === 'wallet_reconciliation_warning') {
      this.operational.counters[event] = (this.operational.counters[event] ?? 0) + 1;
    }
  }

  observeEsiLimits({ error_budget_remaining, bucket_group, bucket_remaining, bucket_limit }) {
    if (error_budget_remaining !== null) {
      this.operational.lowest_esi_error_budget = Math.min(this.operational.lowest_esi_error_budget ?? Infinity, error_budget_remaining);
    }
    if (bucket_group && bucket_limit > 0 && bucket_remaining !== null) {
      const minima = this.operational.lowest_esi_bucket_fractions;
      minima[bucket_group] = Math.min(minima[bucket_group] ?? 1, bucket_remaining / bucket_limit);
    }
  }

  dependencyMiss() {
    const tool = this.tool.getStore();
    if (tool) tool.cold = true;
  }

  measureTool(name, work) {
    const started = performance.now();
    const tool = { cold: false };
    return this.tool.run(tool, async () => {
      try {
        return await work();
      } finally {
        const elapsed = performance.now() - started;
        const bucket = foregroundBuckets.findIndex((limit) => elapsed <= limit);
        this.operational.foreground[bucket < 0 ? foregroundBuckets.length : bucket]++;
        this.record('tool_handler', started);
        this.record(tool.cold ? 'tool_handler_cold' : 'tool_handler_warm', started);
        this.record(`tool:${name}`, started);
      }
    });
  }

  flushOperations(store) {
    const snapshot = this.operational;
    if (!Object.keys(snapshot.counters).length && !snapshot.foreground.some(Boolean)) return;
    store.recordOperation('requests', snapshot);
    this.operational = operationalSamples();
  }

  record(stage, started) {
    const values = this.samples.get(stage) ?? [];
    values.push(performance.now() - started);
    if (values.length > 128) values.shift();
    this.samples.set(stage, values);
  }

  responseSize(tool, detail, bytes) {
    const key = `${tool}:${detail}`;
    const previous = this.sizes.get(key) ?? { samples: 0, bytes: 0, max: 0 };
    this.sizes.set(key, { samples: previous.samples + 1, bytes: previous.bytes + bytes, max: Math.max(previous.max, bytes) });
  }

  error(code, traceId) {
    this.errors.set(code, { count: (this.errors.get(code)?.count ?? 0) + 1,
      last_at: new Date().toISOString(), ...(traceId ? { trace_id: traceId } : {}) });
  }

  report() {
    return {
      counters: Object.fromEntries(this.counters),
      response_bytes: Object.fromEntries([...this.sizes].map(([key, { samples, bytes, max }]) =>
        [key, { samples, mean: Math.round(bytes / samples), max }])),
      cache: Object.fromEntries(Object.entries(this.cache).map(([source, { hits, misses }]) =>
        [source, { hits, misses, hit_rate: hits + misses ? hits / (hits + misses) : null }])),
      latency_ms: Object.fromEntries([...this.samples].map(([stage, values]) => {
        const sorted = [...values].sort((a, b) => a - b);
        const percentile = (fraction) => Math.round(sorted[Math.ceil(sorted.length * fraction) - 1] * 100) / 100;
        return [stage, { samples: values.length, p50: percentile(0.5), p95: percentile(0.95) }];
      })),
      recent_error_categories: Object.fromEntries(this.errors),
    };
  }
}
