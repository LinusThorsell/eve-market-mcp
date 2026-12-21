import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const [tree = '.', mode = 'regional', pageOption = '24'] = process.argv.slice(2);
const load = (name) => import(pathToFileURL(resolve(tree, 'src', name + '.js')));
const [{ State }, { Esi }, { Market }, { Metrics }, { Portfolio }] =
  await Promise.all(['state', 'esi', 'market', 'metrics', 'portfolio'].map(load));

function p95(samples) {
  const values = [...samples].sort((a, b) => a - b);
  return +values[Math.ceil(values.length * .95) - 1].toFixed(3);
}

async function regional(pages) {
  const directory = mkdtempSync(join(tmpdir(), 'eve-mcp-benchmark-'));
  const metrics = new Metrics();
  const store = new State(directory, metrics);
  try {
    const modified = new Date().toUTCString();
    const expires = new Date(Date.now() + 300_000).toUTCString();
    const esi = new Esi({ userAgent: 'offline-benchmark' }, store, {}, async (url) => {
      await sleep(600);
      const page = Number(url.searchParams.get('page'));
      return Response.json(Array.from({ length: 1_000 }, (_, i) => ({
        order_id: page * 1000 + i, type_id: i + 1, price: 99.9, system_id: 30000142,
        location_id: 60003760, issued: '2026-12-20T14:00:00Z', duration: 90, min_volume: 1,
        range: 'region', volume_remain: 100, is_buy_order: false,
      })), { headers: { 'X-Pages': pages, 'Last-Modified': modified, Expires: expires } });
    }, metrics);
    const market = new Market(esi, {}, {}, store);
    const started = performance.now();
    const snapshot = await market.regional.start(10000002);
    const elapsed = performance.now() - started;
    if (snapshot?.data.length !== pages * 1000) throw new Error(JSON.stringify(market.scanStatus(10000002)));
    const samples = [];
    for (let i = 0; i < 128; i++) {
      const lookup = performance.now();
      await market.regionBook(34, 10000002);
      samples.push(performance.now() - lookup);
    }
    return {
      pages, orders: snapshot.data.length, collect_ms: Math.round(elapsed),
      pages_per_second: +(pages / elapsed * 1000).toFixed(2), warm_book_p95_ms: p95(samples),
      database_modes: store.databaseModes?.(), peak_rss_mib: Math.round(process.resourceUsage().maxRSS / 1024),
      ...metrics.report(),
    };
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function composite(withBrief = false) {
  const account = { id: '123', name: 'Benchmark', corporation_id: 90000001, wallet_division: 5 };
  const venue = { location_id: '60003760', region_id: 10000002, system_id: 30000142 };
  const freshness = { fetched_at: new Date().toISOString() };
  const active = Array.from({ length: 12 }, (_, i) => ({ ...venue, type_id: i + 1, order_id: String(100 + i),
    volume_remain: 5, volume_total: 5, price: 1000, issued: freshness.fetched_at, is_buy_order: false }));
  const records = { transactions: withBrief ? active.map((row, i) => ({ transaction_id: String(1000 + i),
    type_id: row.type_id, date: freshness.fetched_at, is_buy: true, is_personal: true, quantity: 5, unit_price: 400 })) : [], journal: [] };
  const wait = async (result) => {
    await sleep(20);
    return result;
  };
  const universe = {
    station: () => wait(venue),
    itemNames: (ids) => wait({ names: new Map(ids.map((id) => [id, String(id)])), error: null }),
    withItemNames: (rows) => wait({ rows, error: null }),
    get: () => wait({ data: [], freshness }),
  };
  const market = new Market(null, null, universe, null);
  market.characterOrders = (who) => wait({ data: who.corporation_id ? active : [], freshness });
  market.history = () => wait({ average_daily_regional_volume: 1000, days_requested: 30, freshness });
  market.regionBook = (type) => wait({ data: [active[type - 1], { ...active[type - 1], order_id: '999', price: 990 }], freshness });
  const wallet = {
    usesCorporation: () => true, account: (input) => wait(input.wallet === 'personal' ? { id: account.id } : account),
    sso: { session: () => account }, store: { history: () => [], get: () => null, observeInventory() {}, hasHistory: () => true },
    records: () => records, personalRecords: () => null,
    accountBalance: () => wait({ available_isk: 10_000, freshness }),
    syncTransactions: () => wait({ freshness, next_from_id: null }), syncJournal: () => wait(freshness),
    list: () => wait({ transactions: records.transactions.slice(0, 8), freshness }),
  };
  const character = {
    fetchTradingAssets: () => wait({ data: [], freshness }),
    fees: () => wait({ sales_tax_percent: 5, broker_percent: 2, relist_discount_percent: 50 }),
    skills: () => wait({ market_order_slots: { used: 12, maximum: 31, available: 19 } }),
  };
  const portfolio = new Portfolio(wallet, market, character, universe);
  if (withBrief) {
    const { TradingWorkflow } = await load('trading-workflow');
    const opportunities = active.slice(0, 4).map(({ type_id }) => ({ type_id, name: String(type_id), suggested_quantity: 5,
      maximum_total_committed_isk: 2200, net_profit_isk: 100, warnings: [], scenarios: { pessimistic: { net_profit_isk: 30 } } }));
    const scanner = { market, scan: () => wait({ status: 'complete', market_freshness: freshness,
      items: opportunities }) };
    const workflow = new TradingWorkflow(portfolio, scanner, wallet, character);
    workflow.allocate = () => wait({ status: 'validated', market_freshness: freshness, total_committed_isk: 8800, discovery_only: [], watchlist: [],
      validations: [], selected: opportunities.map(({ type_id, name }) => ({ type_id, name, quantity: 5, total_committed_isk: 2200,
        scenario_prices_and_profit: { pessimistic: { net_profit_isk: 30 }, base: { net_profit_isk: 100 }, optimistic: { net_profit_isk: 200 } },
        validation: { validation_status: 'freshly_validated', freshness }, warnings: [] })) });
    const started = performance.now();
    const brief = await workflow.brief();
    if (brief.warnings.length) throw new Error(JSON.stringify(brief.warnings));
    return { active_orders: active.length, brief_bytes: Buffer.byteLength(JSON.stringify(brief)),
      brief_ms: +(performance.now() - started).toFixed(2) };
  }
  const variants = {
    review_orders: () => portfolio.reviewOrders({ limit: 12, include_profitability: true, include_market_history: true }),
    trading_positions: () => portfolio.positions({ limit: 12 }),
    trading_performance: () => portfolio.performance({}),
  };
  const results = {};
  for (const [name, run] of Object.entries(variants)) {
    const samples = [];
    for (let i = 0; i < 12; i++) {
      const started = performance.now();
      const result = await run();
      if (result.reviews?.length !== undefined && result.reviews.length !== 12) throw new Error('Review did not finish.');
      if (result.positions?.length !== undefined && result.positions.length !== 12) throw new Error('Positions did not finish.');
      samples.push(performance.now() - started);
    }
    const full = await variants[name]();
    const detail = await load('detail');
    const compactKey = { review_orders: 'reviews', trading_positions: 'positions', trading_performance: 'performance' }[name];
    results[name] = { calls: samples.length, p95_ms: p95(samples), standard_bytes: Buffer.byteLength(JSON.stringify(full)),
      summary_bytes: Buffer.byteLength(JSON.stringify(detail.compact(compactKey, full, 'summary'))) };
  }
  return results;
}

console.log(JSON.stringify(mode === 'composite' || mode === 'brief'
  ? await composite(mode === 'brief') : await regional(Number(pageOption)), null, 2));
