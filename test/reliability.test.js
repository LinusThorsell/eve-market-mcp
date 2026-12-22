import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { time } from '../src/config.js';
import { compact } from '../src/detail.js';
import { Esi } from '../src/esi.js';
import { Market } from '../src/market.js';
import { Metrics } from '../src/metrics.js';
import { recordTask, sampleWorker, soakReport, workerState } from '../src/operations.js';
import { Portfolio } from '../src/portfolio.js';
import { RegionalSnapshots } from '../src/regional-snapshots.js';
import { liquiditySizing, opportunityScenarios, Scanner } from '../src/scanner.js';
import { State } from '../src/state.js';
import { TradingEvents } from '../src/trading-events.js';
import { allocateCandidates, TradingWorkflow } from '../src/trading-workflow.js';
import { orderHistoryOwner } from '../src/wallet.js';

const iso = (ms) => new Date(ms).toISOString();
const region = 10000002;
const venue = { location_id: '60003760', system_id: 30000142, region_id: region };
const universe = { itemNames: async (ids) => ({ names: new Map(ids.map((id) => [id, String(id)])) }) };
const account = { id: '123', clientId: 'test-app', name: 'Trader' };
const contact = 'eve-market-mcp/test (test@example.org)';

function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), 'eve-mcp-reliability-'));
  const state = new State(directory);
  t.after(() => {
    state.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, state };
}

test('continuous history enrichment advances across restarts without a market scan and retains known empty histories', async (t) => {
  const { directory, state } = setup(t);
  const freshness = { expires_at: iso(Date.now() + time.day), fetched_at: iso(Date.now()) };
  const book = { snapshot_id: 'retained-region', data: Array.from({ length: 60 }, (_, i) => ({
    type_id: i + 1, volume_remain: i + 1, is_buy_order: false,
  })) };
  state.set(`market-scan:snapshot:${region}`, { id: book.snapshot_id });
  const calls = [];
  const create = (store) => {
    const market = new Market({}, null, universe, store);
    market.regional.load = async () => book;
    market.history = async ({ type_id }) => {
      calls.push(type_id);
      return { daily: type_id === 60 ? [] : [{ date: iso(Date.now() - time.day).slice(0, 10), average: 100, volume: 5 }], freshness };
    };
    return new Scanner(market, null, null, universe).index;
  };
  state.prioritizeMarketHistory(region, [59], 3);
  const first = create(state);
  await first.maintain([region]);
  assert.equal(first.status(region).universe.examined, 48);
  assert.equal(first.status(region).universe.unexamined, 12);
  assert.ok(calls.slice(0, 3).includes(59));
  assert.ok(calls.slice(0, 3).includes(1));
  assert.equal(new Set(calls).size, 48);
  const reopened = new State(directory);
  try {
    const second = create(reopened);
    await second.maintain([region]);
    const coverage = second.status(region).universe;
    assert.equal(coverage.examined, 60);
    assert.equal(coverage.no_usable_history, 1);
    assert.equal(coverage.fresh, 59);
    await second.maintain([region]);
    assert.equal(calls.length, 60);
    assert.equal(new Set(calls).size, 60);
    assert.equal(coverage.snapshot_id, 'retained-region');
  } finally { reopened.close(); }
});

test('worker progress watchdog abandons a frozen refresh, preserves the old book and recovers an expired lease', async (t) => {
  const { state } = setup(t);
  const now = Date.now();
  const snapshot = { id: 'existing', completed_at: iso(now), freshness: { expires_at: iso(now - 1) },
    retain_until: now + time.hour, order_count: 7 };
  state.set(`market-scan:snapshot:${region}`, snapshot);
  state.set(`market-scan:job:${region}`, { id: 'dead', state: 'collecting', started_at: iso(now - time.minute),
    lease_until: now - 1, pages_completed: 4 });
  let signal;
  const watchdog = new RegionalSnapshots(state, async (id, onProgress, plan) => {
    signal = plan.signal;
    await sleep(55);
  }, { scheduledRegions: [region], progressTimeout: 15, checkpointInterval: 5 });
  assert.equal(await watchdog.start(region, { automatic: true }), null);
  assert.equal(signal.aborted, true);
  assert.equal(watchdog.status(region).last_error.error_code, 'SCAN_WATCHDOG_TIMEOUT');
  assert.equal(watchdog.status(region).snapshot_stale, true);
  assert.equal(watchdog.status(region).snapshot_order_count, 7);
  assert.equal(soakReport(state, 1).lease_recoveries, 1);
  for (const timer of watchdog.retries.values()) clearTimeout(timer);
});

test('soak samples survive a restart and separate stale data, cache wait and abandoned work', async (t) => {
  const { directory, state } = setup(t);
  const now = Date.now();
  const minute = time.minute;
  const snapshot = { id: 'prior', freshness: { expires_at: iso(now + minute / 2) },
    completed_at: iso(now), retain_until: now + time.hour };
  state.set(`market-scan:snapshot:${region}`, snapshot);
  state.set('market-maintenance:heartbeat', { at: iso(now), regions: [region] });
  assert.equal(workerState(state, [region], now).state, 'waiting_for_cache_boundary');
  state.set(`market-index:job:${region}`, { started_at: iso(now - minute), lease_until: now - 1 });
  assert.equal(workerState(state, [region], now).state, 'stalled_or_abandoned');
  state.remove(`market-index:job:${region}`);
  sampleWorker(state, [region], null, now);
  recordTask(state, 'regional', now - 4000, { at: now, outcome: 'success', region_id: region });
  recordTask(state, 'history', now, { at: now + 20_000, outcome: 'failure', region_id: region, error_code: 'ESI_UPSTREAM' });
  state.recordOperation('backoff', { until: now + 40_000 }, now + 20_000);
  const metrics = new Metrics();
  metrics.count('esi_requests_sent');
  await metrics.measureTool('test', async () => {});
  metrics.flushOperations(state);
  const reopened = new State(directory);
  try {
    sampleWorker(reopened, [region], now, now + minute);
    const report = soakReport(reopened, 1, now + minute);
    assert.equal(report.market[0].fresh_fraction, .5);
    assert.equal(report.market[0].stale_fraction, .5);
    assert.equal(report.task_outcomes.regional.success, 1);
    assert.equal(report.task_failure_reasons['history:ESI_UPSTREAM'], 1);
    assert.equal(report.esi.observed_backoff_ms, 20_000);
    assert.equal(report.esi.request_and_rate_counters.esi_requests_sent, 1);
    assert.equal(report.foreground_server_latency_ms.samples, 1);
  } finally { reopened.close(); }
});

test('opening a v0.7.0 database adds soak storage without dropping the queue or private archive', () => {
  const directory = mkdtempSync(join(tmpdir(), 'eve-mcp-operations-migration-'));
  try {
    const seed = new State(directory);
    seed.set(`market-scan:snapshot:${region}`, { id: 'existing' });
    seed.retain('owner', 'transaction', [['5', { transaction_id: '5' }]]);
    seed.enqueueEsi('existing-request', false, false, Date.now() + time.minute);
    seed.close();
    const cache = new DatabaseSync(join(directory, 'public-cache.sqlite'));
    cache.exec('ALTER TABLE request_queue DROP COLUMN queued_at');
    cache.close();
    const ledger = new DatabaseSync(join(directory, 'state.sqlite'));
    ledger.exec('DROP TABLE operations_log');
    ledger.close();
    const reopened = new State(directory);
    try {
      assert.equal(reopened.queueLengths(Date.now()).foreground, 1);
      assert.equal(reopened.queueLengths(Date.now()).oldest_queued_at, null);
      reopened.enqueueEsi('new-request', true, true, Date.now() + time.minute);
      assert.ok(reopened.queueLengths(Date.now()).oldest_queued_at);
      assert.equal(reopened.get(`market-scan:snapshot:${region}`).id, 'existing');
      assert.equal(reopened.history('owner', 'transaction')[0].transaction_id, '5');
      recordTask(reopened, 'history', Date.now(), { outcome: 'success' });
      assert.equal(soakReport(reopened, 1).task_outcomes.history.success, 1);
    } finally { reopened.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('stdio initialization and skills-only login can start while both initialized databases have writers', (t) => {
  const { directory, state } = setup(t);
  const entrypoint = fileURLToPath(new URL('../src/index.js', import.meta.url));
  const env = { ...process.env, EVE_STATE_DIR: directory, EVE_ESI_CONTACT: 'test@example.org',
    EVE_CLIENT_ID: 'test-client', EVE_TRADE_TRACKING: 'false' };
  const input = join(directory, 'rpc.in');
  const output = join(directory, 'rpc.out');
  const errors = join(directory, 'rpc.err');
  const run = (args, data) => {
    writeFileSync(input, data);
    const stdin = openSync(input, 'r');
    const stdout = openSync(output, 'w');
    const stderr = openSync(errors, 'w');
    let result;
    try {
      result = spawnSync(process.execPath, [entrypoint, ...args],
        { env, stdio: [stdin, stdout, stderr], timeout: 5000 });
    } finally {
      closeSync(stdin);
      closeSync(stdout);
      closeSync(stderr);
    }
    return { status: result.status, stderr: readFileSync(errors, 'utf8') };
  };
  state.db.exec('BEGIN IMMEDIATE');
  state.cacheDb.exec('BEGIN IMMEDIATE');
  try {
    const initialize = {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'startup-test', version: '1' } },
    };
    const peer = run([], `${JSON.stringify(initialize)}\n`);
    assert.equal(peer.status, 0, peer.stderr);
    assert.equal(JSON.parse(readFileSync(output, 'utf8')).result.serverInfo.name, 'eve-market-mcp');
    const login = run(['login', '--manual', '--skills-only'], 'not-a-callback\n');
    assert.equal(login.status, 1, login.stderr);
    assert.match(login.stderr, /scope=esi-skills\.read_skills\.v1\+esi-skills\.read_skillqueue\.v1/);
    assert.match(login.stderr, /Paste the complete EVE callback URL/);
  } finally {
    state.cacheDb.exec('ROLLBACK');
    state.db.exec('ROLLBACK');
  }
});

test('budget plans preserve cash, future fees, concentration and slots across sizes and risk profiles', () => {
  const history = { median_daily_price_isk: 3100, lower_quartile_daily_price_isk: 2900, latest_daily_average_isk: 3000,
    average_daily_regional_volume: 10_000, days_with_activity: 14, freshness: { stale: false } };
  for (const profile of ['conservative', 'balanced', 'aggressive']) {
    for (let i = 0; i < 80; i++) {
      const available = (i * 1939) % 70_000;
      const budget = (i * 1381) % 50_000;
      const reserve = (i * 937) % 15_000;
      const share = (i % 5 + 1) / 5;
      const slots = i % 12;
      const rates = { buy_broker_percent: 1 + i % 4, sell_broker_percent: 2 + i % 4, sales_tax_percent: 5,
        buy_mode: 'listing', sell_mode: 'listing' };
      const book = Array.from({ length: 10 }, (_, j) => {
        const buy = 1700 + 60 * j;
        const sell = 3500 + 25 * j;
        const quantity = 1 + (i + j) % 40;
        return { type_id: j + 1, proposed_buy_isk: buy, proposed_sell_isk: sell, history, suggested_quantity: quantity,
          ranking_score: i + j, scenarios: opportunityScenarios(buy, sell, quantity, history, rates) };
      });
      const plan = allocateCandidates(book, { available, budget, reserve, share, slots, minimum: .1, profile, rates });
      assert.ok(plan.order_slots_required <= slots);
      assert.ok(plan.total_committed_isk <= Math.max(0, Math.min(available, budget) - reserve));
      const cents = (isk) => Math.round(100 * isk);
      assert.equal(cents(plan.total_committed_isk), cents(plan.initial_cash_required_isk) + cents(plan.future_listing_fee_reserve_isk));
      for (const row of plan.selected) {
        assert.ok(Number.isInteger(row.quantity) && row.quantity > 0 && row.quantity <= book[row.type_id - 1].suggested_quantity);
        assert.ok(row.total_committed_isk <= plan.per_item_cap_isk);
        assert.ok(row.future_listing_fee_reserve_isk >= 100);
      }
    }
  }
});

test('allocation removes early quotes that expire during later batches and summarizes validated replacements', async (t) => {
  const now = Date.parse('2026-04-04T12:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const freshness = { expires_at: iso(now + time.minute), stale: false };
  const skill = { skill_id: 3443, trained_skill_level: 5, active_skill_level: 5 };
  const history = { median_daily_price_isk: 3000, lower_quartile_daily_price_isk: 2700, latest_daily_average_isk: 2900,
    average_daily_regional_volume: 10_000, median_reported_day_volume: 8000, days_requested: 14, days_with_activity: 14,
    recent_average_daily_volume: 5000, freshness };
  const available_isk = 8_000_000;
  const market = { itemBook: async (id) => {
    if (id === 4) t.mock.timers.tick(2 * time.second);
    return { data: [{ order_id: 'buy', price: 1800, volume_remain: 80, is_buy_order: true },
      { order_id: 'sell', price: 3200, volume_remain: 100, is_buy_order: false }],
    freshness: id <= 3 ? { expires_at: iso(now + 1800), stale: false } : freshness };
  }, eligibleOrders: async (orders) => ({ orders, unresolved: 0 }) };
  const candidates = Array.from({ length: 12 }, (_, i) => ({ type_id: i + 1, proposed_buy_isk: 1700,
    proposed_sell_isk: 3200, name: String(i + 1), history, warnings: [],
    ranking_components: { coverage_weight: 1, volatility_penalty: 1, concentration_penalty: 1 } }));
  const scanner = Object.assign(Object.create(Scanner.prototype), { market, universe: { station: async () => venue },
    scan: async () => ({ status: 'complete', items: candidates }),
    tradingContext: async () => ({ account, venue, exposure: new Map(), own: new Set(), reconciliation: { freshness },
      assets: { freshness }, fees: { broker_percent: 2, sales_tax_percent: 5, freshness } }),
  });
  const workflow = new TradingWorkflow(null, scanner, {
    account: async () => account, accountBalance: async () => ({ available_isk, freshness }),
  }, { fetchSkills: async () => ({ data: { skills: [skill] }, freshness }) });
  const plan = await workflow.allocate({ budget: available_isk, max_new_orders: 16, validation_limit: 12 });
  const summary = compact('allocation', plan, 'summary');
  assert.equal(plan.status, 'validated');
  assert.equal(plan.selected.length, 8);
  assert.deepEqual(plan.validations.slice(0, 3).map(({ validation_status }) => validation_status), ['stale', 'stale', 'stale']);
  assert.equal(plan.recommendation_expires_at, freshness.expires_at);
  assert.ok(plan.selected.every((row) => row.type_id >= 4
    && row.sizing.estimated_regional_participation === row.quantity / (5000 * row.sizing.holding_period_days)));
  assert.equal(plan.total_committed_isk, summary.total_committed_isk);
  assert.equal(summary.selected.length, plan.selected.length);
  const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
  assert.ok(bytes(summary) < 15_000);
  if (process.env.EVE_MCP_REPORT) console.log({ allocation_standard_bytes: bytes(plan), allocation_summary_bytes: bytes(summary) });
});

test('liquidity sizing uses only retained sale days at the selected station and preserves the regional cap', (t) => {
  const { state } = setup(t);
  const owner = 'test:wallet';
  const sale = { type_id: 35, is_buy: false, location_id: 60003760 };
  state.retain(owner, 'transaction', [1, 2, 4, 5, 800].map((quantity, i) => [String(i), {
    ...sale, date: `2026-04-0${i + 1}T12:00:00Z`, quantity,
  }]).concat([['other', { ...sale, date: '2026-04-05T12:00:00Z', location_id: 60003759, quantity: 800 }],
    ['buy', { ...sale, date: '2026-04-03T12:00:00Z', is_buy: true, quantity: 800 }]]));
  const rows = state.recentSalesByDay(owner, '60003760', '2026-04-01T00:00:00Z');
  assert.deepEqual(rows.map(({ units }) => units), [1, 2, 4, 5, 800]);
  const history = { average_daily_regional_volume: 10_000, median_reported_day_volume: 8000, days_requested: 14, days_with_activity: 14 };
  assert.equal(liquiditySizing(history, { observedSales: rows.map(({ units }) => units) }).liquidity_cap_quantity, 8);
  assert.equal(liquiditySizing(history, { observedSales: rows.map(({ units }) => units), participation: .0005 }).liquidity_cap_quantity, 4);
});

test('a mid-collection expiry keeps the previous generation and recovers after a transient ESI error', async (t) => {
  const start = Date.parse('2026-04-04T12:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { state } = setup(t);
  let expirePage = false;
  let fail = false;
  const horizon = 5 * time.minute;
  const fetcher = async (url) => {
    const now = Date.now();
    const generation = Math.floor((now - start) / horizon);
    const page = Number(url.searchParams.get('page'));
    if (fail) {
      fail = false;
      return new Response(null, { status: 503, headers: { 'Retry-After': '60' } });
    }
    t.mock.timers.tick(300);
    if (expirePage && page === 2) {
      expirePage = false;
      t.mock.timers.tick(horizon);
    }
    return Response.json([{ order_id: generation * 10 + page }], { headers: {
      'X-Pages': '4', 'Last-Modified': new Date(start + generation * horizon).toUTCString(),
      Expires: new Date(start + (generation + 1) * horizon).toUTCString(),
    } });
  };
  const esi = new Esi({ userAgent: contact }, state, null, fetcher);
  const market = new Market(esi, null, universe, state, { scheduledRegions: [region] });
  const stopRetries = () => { for (const timer of market.regional.retries.values()) clearTimeout(timer); };
  t.after(stopRetries);
  const refresh = async () => {
    market.regional.maintain();
    return market.regional.jobs.get(region);
  };
  const first = await refresh();
  assert.equal(first.data.length, 4);
  t.mock.timers.tick(start + horizon + 1 - Date.now());
  expirePage = true;
  assert.equal(await refresh(), null);
  const stateAfterExpiry = market.scanStatus(region);
  assert.equal(stateAfterExpiry.last_refresh_failure.error_code, 'ESI_SNAPSHOT_EXPIRED');
  assert.equal(stateAfterExpiry.snapshot_stale, true);
  assert.equal(stateAfterExpiry.snapshot_order_count, 4);
  assert.equal((await market.regional.load(region)).snapshot_id, first.snapshot_id);
  t.mock.timers.tick(2 * time.second);
  fail = true;
  assert.equal(await refresh(), null);
  assert.equal(market.scanStatus(region).last_refresh_failure.error_code, 'ESI_UPSTREAM');
  assert.equal(await refresh(), undefined);
  t.mock.timers.tick(61 * time.second);
  const recovered = await refresh();
  assert.ok(recovered?.snapshot_id !== first.snapshot_id);
  assert.equal(recovered.data.length, 4);
  assert.equal(market.scanStatus(region).consecutive_refresh_failures, 0);
});

test('validation excludes a changed quote, rejects unresolved better bids and resizes against fresh eligible books', async (t) => {
  const { state } = setup(t);
  const market = new Market({}, null, universe, state);
  const freshness = { expires_at: iso(Date.now() + time.minute), fetched_at: iso(Date.now()) };
  market.itemBook = async (type) => ({ freshness, data: [
    { ...venue, type_id: type, order_id: '11', is_buy_order: true, price: type === 34 ? 1700 : 1000, volume_remain: 80, min_volume: 4 },
    { ...venue, type_id: type, order_id: '12', is_buy_order: false, price: 2500, volume_remain: 40 },
    { ...venue, type_id: type, order_id: 'own', is_buy_order: true, price: 2400, volume_remain: 1 },
    ...(type === 36 ? [{ location_id: '60000001', system_id: 30000143, range: '3', type_id: type,
      order_id: '13', is_buy_order: true, price: 2000, volume_remain: 50 }] : []),
  ] });
  market.universe = { route: async () => { throw Object.assign(new Error('Unresolved route'), { code: 'ESI_NOT_FOUND' }); } };
  const baseEligible = market.eligibleOrders.bind(market);
  market.eligibleOrders = async (...params) => {
    if (params[0].some((row) => row.order_id === '13')) {
      const unresolved = params[0].find((row) => row.order_id === '13');
      return { orders: params[0].filter((row) => row !== unresolved), unresolved: 1, unresolved_orders: [unresolved] };
    }
    return baseEligible(...params);
  };
  const scanner = new Scanner(market, null, null, universe);
  const candidate = { proposed_buy_isk: 900, proposed_sell_isk: 2400,
    ranking_components: { coverage_weight: 1, volatility_penalty: 1, concentration_penalty: .8 },
    history: { average_daily_regional_volume: 1000, median_reported_day_volume: 1000, days_with_activity: 14, days_requested: 14,
      median_daily_price_isk: 1600, latest_daily_average_isk: 1550, lower_quartile_daily_price_isk: 1400 } };
  const context = { venue, account, own: new Set(['own']), exposure: new Map() };
  const constraints = { cap: 20_000, minPrice: 1, maxPrice: 5000, minProfit: 0, minRoi: .12, participation: .05, holdingDays: 1 };
  const rates = { buy_broker_percent: 2, sell_broker_percent: 2, sales_tax_percent: 5, buy_mode: 'listing', sell_mode: 'listing' };
  const [moved, valid, unresolved] = await Promise.all([34, 35, 36].map((type_id) =>
    scanner.validate({ ...candidate, type_id }, context, rates, constraints, new Map())));
  assert.equal(moved.reason, 'validated_profit_below_threshold');
  assert.equal(moved.price_changed, true);
  assert.equal(unresolved.reason, 'competitive_buy_range_unverified');
  assert.equal(valid.validation_status, 'freshly_validated');
  assert.equal(valid.best_bid_minimum_quantity, 4);
  assert.equal(valid.validated_buy_price_isk, 1001);
  assert.ok(valid.candidate.suggested_quantity < 20);
  const plan = allocateCandidates([valid.candidate], { available: 30_000, budget: 25_000, reserve: 5000, share: .75,
    slots: 2, minimum: .12, profile: 'balanced', rates });
  assert.equal(plan.selected.length, 1);
  assert.ok(plan.selected[0].total_committed_isk <= 15_000);
  assert.equal(plan.order_slots_required, 2);
  assert.ok(plan.future_listing_fee_reserve_isk > 0);
});

test('event cursors preserve sequence across restarts, equal timestamps and a late-arriving execution', async (t) => {
  const { state, directory } = setup(t);
  const at = iso(Date.now() - time.minute);
  const trades = [{ transaction_id: '99', date: at, first_observed_at: at, type_id: 34, is_buy: true, quantity: 1 }];
  const create = (store) => {
    const wallet = { store, account: async (input) => ({ ...account, id: input.character_id ?? account.id }),
      syncTransactions: async () => ({}), records: () => ({ transactions: trades }) };
    return new TradingEvents(wallet, { characterOrders: async () => ({ data: [] }) }, universe);
  };
  state.retain(orderHistoryOwner(account), 'terminal_orders', [[
    '23', { type_id: 34, order_id: '23', state: 'expired', volume_remain: 0, first_observed_at: at },
  ]]);
  const first = await create(state).list({ since: at, limit: 1 });
  assert.ok(first.has_more);
  assert.equal(first.events[0].classification, 'order_expired');
  assert.equal(first.events[0].evidence.confirmed_executed_quantity, null);
  const reopened = new State(directory);
  try {
    trades.push({ transaction_id: '3', date: iso(Date.now() - time.day), type_id: 34, is_buy: false, quantity: 1 });
    const second = await create(reopened).list({ cursor: first.next_cursor, limit: 1 });
    assert.equal(second.events[0].transaction_id, '99');
    assert.ok(second.has_more);
    const third = await create(reopened).list({ cursor: second.next_cursor });
    assert.equal(third.events[0].transaction_id, '3');
    assert.equal(third.events[0].first_observed_at, null);
    assert.equal(third.has_more, false);
    assert.deepEqual((await create(reopened).list({ cursor: third.next_cursor })).events, []);
    await assert.rejects(() => create(reopened).list({ cursor: first.next_cursor, character_id: '999' }), { code: 'EVENT_CURSOR_INVALID' });
    reopened.remove(`private:event-cursor:${first.next_cursor}`);
    await assert.rejects(() => create(reopened).list({ cursor: first.next_cursor }), { code: 'EVENT_CURSOR_INVALID' });
  } finally { reopened.close(); }
});

test('matching a personal purchase to a corporate order yields a possible attribution and keeps confirmed basis unknown', (t) => {
  const { state } = setup(t);
  const corporation = { ...account, corporation_id: 90000001, wallet_division: 5 };
  const purchase = { transaction_id: '100', type_id: 34, location_id: venue.location_id,
    is_buy: true, quantity: 8, unit_price: 1000, date: iso(Date.now() - time.hour) };
  const wallet = { store: state, owner: (character) => String(character.id),
    records: () => ({ transactions: [], journal: [] }), personalRecords: () => ({ transactions: [purchase], journal: [] }) };
  const portfolio = new Portfolio(wallet, null, null, null);
  const active = [{ ...venue, order_id: '200', type_id: 34, is_buy_order: false, volume_remain: 8, issued: iso(Date.now()) }];
  const ledger = portfolio.ledger(corporation, iso(Date.now() - time.day), active, false);
  assert.equal(ledger.byOrder.get('200').fifo_cost_isk, null);
  assert.equal(ledger.candidates.get('200').capital_isk, 8000);
  assert.equal(ledger.candidates.get('200').confidence, 'possible_only');
  assert.equal(portfolio.ledger(corporation, iso(Date.now() - time.day), [
    ...active, { ...active[0], order_id: '201' },
  ], false).candidates.size, 0);
});
