export class Metrics {
  constructor() {
    this.samples = new Map();
    this.errors = new Map();
    this.cache = { esi: { hits: 0, misses: 0 }, static: { hits: 0, misses: 0 } };
  }

  record(stage, started) {
    const values = this.samples.get(stage) ?? [];
    values.push(performance.now() - started);
    if (values.length > 128) values.shift();
    this.samples.set(stage, values);
  }

  error(code, traceId) {
    this.errors.set(code, { count: (this.errors.get(code)?.count ?? 0) + 1,
      last_at: new Date().toISOString(), ...(traceId ? { trace_id: traceId } : {}) });
  }

  report() {
    return {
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
