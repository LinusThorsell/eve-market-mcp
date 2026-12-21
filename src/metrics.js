import { AsyncLocalStorage } from 'node:async_hooks';

export class Metrics {
  constructor() {
    this.samples = new Map();
    this.errors = new Map();
    this.counters = new Map();
    this.sizes = new Map();
    this.tool = new AsyncLocalStorage();
    this.cache = { esi: { hits: 0, misses: 0 }, static: { hits: 0, misses: 0 } };
  }

  count(event) {
    this.counters.set(event, (this.counters.get(event) ?? 0) + 1);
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
        this.record('tool_handler', started);
        this.record(tool.cold ? 'tool_handler_cold' : 'tool_handler_warm', started);
        this.record(`tool:${name}`, started);
      }
    });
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
