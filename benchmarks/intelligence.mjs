import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const [tree = '.'] = process.argv.slice(2);
const load = (name) => import(pathToFileURL(resolve(tree, 'src', name + '.js')));
const [{ Scanner }, { State }, { Market }] = await Promise.all(['scanner', 'state', 'market'].map(load));
const now = Date.now();
const iso = (value) => new Date(value).toISOString();
const venue = { location_id: '60003760', system_id: 30000142, region_id: 10000002 };
const pair = (type_id, bid, ask, volume_remain = 300) => [bid, ask].map((price, i) => ({
  ...venue, type_id, is_buy_order: i === 0, order_id: String(100 * type_id + i), price, volume_remain, range: 'station',
}));
const days = (samples) => samples.map(([average, volume], i) => ({ average, volume, date: iso(now - (i + 1) * 86400000).slice(0, 10) }));
const noTrades = days([]);
const histories = new Map([
  [54779, days([[35100, 3300], [41880, 29900], ...Array.from({ length: 12 }, () => [41880, 3300])])],
  [34, days(Array.from({ length: 14 }, () => [1800, 1000]))], [35, days(Array.from({ length: 14 }, () => [2300, 1000]))],
]);
const fixtures = {
  extreme_ask: [...pair(54779, 35390, 96890), ...pair(34, 900, 2000), ...pair(35, 1000, 3600)],
  thin_high_spreads: [...Array.from({ length: 50 }, (_, i) => pair(1000 + i, 1000, 50000, 4)).flat(),
    ...pair(34, 900, 2000), ...pair(35, 1000, 3600)],
};

const results = {};
for (const [fixture, book] of Object.entries(fixtures)) {
  const directory = mkdtempSync(join(tmpdir(), 'eve-intelligence-benchmark-'));
  const state = new State(directory);
  const dependencyCache = new Set();
  const freshness = { expires_at: iso(now + 3_600_000), fetched_at: iso(now), stale: false };
  const universe = { station: async () => venue, itemNames: async () => ({ names: new Map(), error: null }) };
  const market = new Market({}, null, universe, state);
  market.bulkRegion = async () => ({ data: book, freshness, snapshot_id: fixture });
  market.scanStatus = () => ({ status: 'ready' });
  market.characterOrders = async () => ({ data: [] });
  market.history = async ({ type_id }) => {
    if (!dependencyCache.has(type_id)) await sleep(40);
    dependencyCache.add(type_id);
    const daily = histories.get(type_id) ?? noTrades;
    return { daily, freshness, average_daily_regional_volume: daily.reduce((sum, { volume }) => sum + volume, 0) / 14 };
  };
  const wallet = { account: async () => ({ id: '123', clientId: 'offline' }), sso: { session() {} },
    accountBalance: async () => ({ available_isk: 8_000_000 }),
  };
  const character = { fetchTradingAssets: async () => ({ data: [] }), fees: async () => ({ broker_percent: 2.1, sales_tax_percent: 5.025 }) };
  const scanner = new Scanner(market, character, wallet, universe);
  const input = { budget: 8_000_000, min_net_roi: .12, min_daily_volume: 10, limit: 3 };
  try {
    const started = performance.now();
    const cold = await scanner.scan(input);
    const cold_ms = +(performance.now() - started).toFixed(2);
    await scanner.index?.jobs.get(venue.region_id)?.done;
    // Finish the bounded second batch for the long-tail fixture before measuring warm calls.
    if (scanner.index) {
      await scanner.scan(input);
      await scanner.index.jobs.get(venue.region_id)?.done;
    }
    const warm = [];
    let last;
    for (let i = 0; i < 16; i++) {
      const sample = performance.now();
      last = await scanner.scan(input);
      warm.push(performance.now() - sample);
    }
    const show = ({ items }) => items.map(({ type_id, net_profit_isk, proposed_sell_isk }) => ({ type_id, net_profit_isk, proposed_sell_isk }));
    results[fixture] = { cold_ms, warm_p95_ms: +Math.max(...warm).toFixed(2), history_types_requested: dependencyCache.size,
      cold: show(cold), warm: show(last), blastshot_warning: last.rejected_examples?.find(({ type_id }) => type_id === 54779) };
  } finally {
    await scanner.index?.jobs.get(venue.region_id)?.done;
    state.close();
    rmSync(directory, { recursive: true, force: true });
  }
}
console.log(JSON.stringify(results, null, 2));
