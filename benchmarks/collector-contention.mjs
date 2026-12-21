import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const [tree = '.', count = '48', rows = '1000'] = process.argv.slice(2);
const pages = Number(count);
const ordersPerPage = Number(rows);
const load = (name) => import(pathToFileURL(resolve(tree, 'src', name + '.js')));
const [{ State }, { Esi }, { Market }, { Metrics }] = await Promise.all(['state', 'esi', 'market', 'metrics'].map(load));
const directory = mkdtempSync(join(tmpdir(), 'eve-mcp-collector-bench-'));
const metrics = new Metrics();
const store = new State(directory, metrics);
const expires = new Date(Date.now() + 300_000).toUTCString();
const modified = new Date().toUTCString();
const service = { market: 600, history: 160, foreground: 55 };
const seen = { market: 0, history: 0, foreground: 0 };
const client = new Esi({ userAgent: 'offline-collector-benchmark' }, store, {}, async (url) => {
  const market = url.pathname.endsWith('/orders/');
  const lane = market ? 'market' : url.pathname.endsWith('/history/') ? 'history' : 'foreground';
  seen[lane]++;
  await sleep(service[lane]);
  if (!market) return Response.json([]);
  const page = Number(url.searchParams.get('page'));
  return Response.json(Array.from({ length: ordersPerPage }, (_, i) => ({
    order_id: page * ordersPerPage + i, type_id: i + 1, price: 99.9, system_id: 30000142,
    location_id: 60003760, issued: '2026-12-20T14:00:00Z', duration: 90, min_volume: 1,
    range: 'region', volume_remain: 100, is_buy_order: false,
  })), { headers: { 'X-Pages': pages, 'Last-Modified': modified, Expires: expires } });
}, metrics);
const market = new Market(client, {}, {}, store);
let running = true;
const foreground = [];
async function traffic(history) {
  let i = 0;
  while (running) {
    const started = performance.now();
    try {
      await client.read(history ? '/markets/10000002/history/' : '/markets/prices/', { type_id: ++i },
        { fallback: 60000, history, background: history });
      if (!history) foreground.push(performance.now() - started);
    } catch (error) {
      if (error.code !== 'ESI_BACKGROUND_DEFERRED') throw error;
    }
    await sleep(history ? 200 : 1800);
  }
}
try {
  const started = performance.now();
  const work = market.regional.start(10000002);
  const trafficTasks = [traffic(true), traffic(false)];
  const snapshot = await work;
  const elapsed = performance.now() - started;
  running = false;
  await Promise.all(trafficTasks);
  if (snapshot?.data.length !== pages * ordersPerPage) throw new Error(JSON.stringify(market.scanStatus(10000002)));
  foreground.sort((a, b) => a - b);
  console.log(JSON.stringify({ pages, orders: snapshot.data.length, elapsed_ms: Math.round(elapsed),
    effective_pages_per_second: +(pages * 1000 / elapsed).toFixed(2), request_count: seen,
    foreground_p95_ms: Math.round(foreground[Math.ceil(foreground.length * .95) - 1]),
    scheduler: metrics.report().counters, collection: market.scanStatus(10000002) }, null, 2));
} finally {
  running = false;
  store.close();
  rmSync(directory, { recursive: true, force: true });
}
