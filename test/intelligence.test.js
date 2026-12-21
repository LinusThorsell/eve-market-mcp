import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { time, UserError } from '../src/config.js';
import { compact } from '../src/detail.js';
import { Market } from '../src/market.js';
import { Metrics } from '../src/metrics.js';
import { classifyReview } from '../src/portfolio.js';
import { opportunityScenarios, Scanner } from '../src/scanner.js';
import { State } from '../src/state.js';
import { allocateCandidates, TradingWorkflow } from '../src/trading-workflow.js';
import { profileCash, reconcileScope, tradingProfiles } from '../src/trading-scope.js';

const region = 10000002;
const venue = { location_id: '60003760', system_id: 30000142, region_id: region };
const iso = (ms) => new Date(ms).toISOString();
const dated = (rows) => rows.map(([average, volume], i) => ({ average, volume, date: iso(Date.now() - (i + 1) * time.day).slice(0, 10) }));
const stable = (price, volume = 1000) => dated(Array.from({ length: 14 }, () => [price, volume]));
const blast = dated([[35100, 3300], [41880, 29900], ...Array.from({ length: 12 }, () => [41880, 3300])]);
const pair = (type_id, bid, ask) => [bid, ask].map((price, i) => ({ ...venue, type_id, is_buy_order: i === 0,
  price, order_id: String(100 * type_id + i), range: 'station', volume_remain: 300, min_volume: i ? 1 : 5 }));

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'eve-intelligence-'));
  const state = new State(directory);
  t.after(() => {
    state.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const universe = { station: async () => venue,
    itemNames: async (ids) => ({ names: new Map(ids.map((id) => [id, String(id)])), error: null }),
  };
  const character = { fetchTradingAssets: async () => ({ data: [] }), fees: async () => ({ broker_percent: 2.1, sales_tax_percent: 5.025 }) };
  const wallet = { account: async () => ({ id: '123', clientId: 'test' }), sso: { session() {} },
    accountBalance: async () => ({ wallet: { mode: 'personal' }, available_isk: 8_000_000 }),
  };
  const freshness = { expires_at: iso(Date.now() + time.hour), fetched_at: iso(Date.now()), stale: false };
  const metrics = new Metrics();
  const base = (store, options) => {
    const market = new Market({ metrics }, null, universe, store);
    market.bulkRegion = async () => options.book;
    market.scanStatus = () => ({ status: 'ready', snapshot_complete: true });
    market.characterOrders = async () => ({ data: [] });
    market.history = options.history ?? (async () => { throw new UserError('Missing history.', { code: 'ESI_NOT_FOUND' }); });
    return new Scanner(market, character, wallet, universe);
  };
  return { state, directory, freshness, base, metrics };
}

test('historical ranking rejects inflated asks, thin history and volatility on the initial page', async (t) => {
  const { state, freshness, base } = fixture(t);
  const book = { snapshot_id: 'generation-a', freshness, data: [
    ...pair(54779, 35390, 96890), ...pair(34, 900, 2000), ...pair(35, 1000, 3600),
    ...pair(36, 100, 550), ...pair(37, 100, 5000), ...pair(38, 300, 4900),
  ] };
  const scanner = base(state, { book });
  for (const [type, daily] of [[54779, blast], [34, stable(1800)], [35, stable(2300)], [36, dated([[500, 3000]])],
    [37, dated(Array.from({ length: 14 }, (_, i) => [i % 2 ? 200 : 4000, 1000]))]]) {
    scanner.index.record(region, type, { daily, freshness });
  }
  const input = { budget: 8_000_000, min_net_roi: .12, min_daily_volume: 10, max_price_volatility_percent: 35, limit: 3 };
  const result = await scanner.scan(input);
  await scanner.index.jobs.get(region)?.done;
  assert.deepEqual(result.items.map(({ type_id }) => type_id).sort(), [34, 35]);
  const rejected = result.rejected_examples.find(({ type_id }) => type_id === 54779);
  assert.equal(rejected.reason, 'base_case_profitability');
  assert.equal(rejected.historical_median_isk, 41880);
  assert.ok(rejected.ask_deviation_percent > 100);
  assert.ok(rejected.warnings.includes('concentrated_trading_volume'));
  assert.ok(rejected.pessimistic_profit_isk < 0);
  assert.ok(rejected.optimistic_profit_isk > 10 * rejected.base_profit_isk);
  assert.equal(result.watchlist_total, 1);
  const [watched] = result.watchlist;
  assert.equal(watched.type_id, 54779);
  assert.equal(watched.name, '54779');
  assert.equal(watched.reason, 'base_case_profitability');
  assert.equal(watched.quantity_assumed, 165);
  assert.equal(watched.optimistic_profit_isk, rejected.optimistic_profit_isk);
  assert.ok(watched.base_net_roi < .12);
  const strict = await scanner.scan({ ...input, max_history_deviation_percent: 100 });
  assert.ok(!strict.items.some(({ type_id }) => type_id === 54779));
  assert.equal(strict.watchlist[0].reason, 'historical_price_deviation');
  if (process.env.EVE_MCP_REPORT) console.log({ blastshot: rejected, first_page_types: result.items.map(({ type_id }) => type_id) });
  assert.equal(result.rejection_counts.historical_liquidity, 1);
  assert.equal(result.rejection_counts.historical_volatility, 1);
  assert.equal((result.rejection_counts.missing_history ?? 0) + (result.rejection_counts.no_reported_history ?? 0), 1);
  for (const item of result.items) {
    assert.ok(item.maximum_total_committed_isk <= 8_000_000);
    assert.ok(item.scenarios.base.net_profit_isk > 0);
    assert.ok(item.scenarios.immediate_liquidation.quantity_uncovered === 0);
  }
  const samples = [];
  for (let i = 0; i < 16; i++) {
    const at = performance.now();
    await scanner.scan(input);
    samples.push(performance.now() - at);
  }
  if (process.env.EVE_MCP_REPORT) console.log({ warm_scanner_p95_ms: Math.max(...samples).toFixed(2), warm_samples: samples.length });
});

test('eight opportunities fit a compact page and independently paged anomalies survive newer snapshots', async (t) => {
  const { state, directory, freshness, base } = fixture(t);
  const supported = Array.from({ length: 10 }, (_, i) => 200 + i);
  const anomalies = Array.from({ length: 11 }, (_, i) => 500 + i);
  const book = { snapshot_id: 'summary-generation', freshness, data: [
    ...supported.flatMap((id) => pair(id, 900, 2000)),
    ...anomalies.flatMap((id) => pair(id, 35390, 96890)),
  ] };
  const scanner = base(state, { book });
  for (const id of supported) scanner.index.record(region, id, { daily: stable(1750), freshness });
  for (const id of anomalies) scanner.index.record(region, id, { daily: blast, freshness });
  const page = await scanner.scan({ limit: 8, min_net_roi: .12, watchlist_limit: 5 });
  const summary = compact('scan', page, 'summary');
  const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
  assert.equal(page.items.length, 8);
  assert.equal(summary.items.length, page.items.length);
  assert.equal(summary.items[0].net_profit_isk, page.items[0].net_profit_isk);
  assert.ok(page.items[0].fill_evidence.acquisition_fill_penalty < 1);
  assert.ok(page.items[0].warnings.includes('low_bid_relative_to_regional_trades'));
  assert.equal(page.watchlist_total, 11);
  assert.equal(summary.next_watchlist_cursor, page.next_watchlist_cursor);
  assert.ok(bytes(summary) < 15_000);
  const reopened = new State(directory);
  try {
    const later = base(reopened, { book: { ...book, snapshot_id: 'later-generation', data: [] } });
    const watch = await later.scan({ watchlist_cursor: page.next_watchlist_cursor, watchlist_limit: 6 });
    assert.equal(watch.snapshot_id, page.snapshot_id);
    assert.equal(watch.items.length, 0);
    assert.equal(watch.next_watchlist_cursor, null);
    assert.equal(new Set([...page.watchlist, ...watch.watchlist].map(({ type_id }) => type_id)).size, 11);
  } finally { reopened.close(); }
  if (process.env.EVE_MCP_REPORT) console.log({ scan_standard_bytes: bytes(page), scan_summary_bytes: bytes(summary) });
});

test('ranking cursors pin results across a new snapshot, index updates and a database reopen', async (t) => {
  const { state, directory, freshness, base } = fixture(t);
  const options = { book: { snapshot_id: 'first', freshness, data: [...pair(34, 900, 2700), ...pair(35, 1000, 2600)] } };
  const scanner = base(state, options);
  scanner.index.record(region, 34, { daily: stable(2200), freshness });
  scanner.index.record(region, 35, { daily: stable(1750), freshness });
  const page = await scanner.scan({ limit: 1 });
  assert.equal(page.items[0].type_id, 34);
  assert.ok(page.next_cursor);
  scanner.index.record(region, 35, { daily: stable(2500), freshness: { ...freshness, expires_at: iso(Date.now() + 2 * time.hour) } });
  options.book = { ...options.book, snapshot_id: 'second', data: options.book.data.reverse() };
  const reopened = new State(directory);
  try {
    const after = await base(reopened, options).scan({ limit: 1, cursor: page.next_cursor });
    assert.equal(after.snapshot_id, 'first');
    assert.equal(after.ranking_generation, page.ranking_generation);
    assert.equal(after.items[0].type_id, 35);
    assert.equal(after.next_cursor, null);
    assert.ok(after.pinned_ranking);
    await assert.rejects(() => base(reopened, options).scan({ cursor: '00000000-0000-0000-0000-000000000000.1' }),
      { code: 'SCAN_CURSOR_INVALID' });
  } finally { reopened.close(); }
});

test('cold enrichment shares work and retained history serves warm scans without upstream history calls', async (t) => {
  const { state, base, freshness } = fixture(t);
  let histories = 0;
  const book = { snapshot_id: 'complete', freshness, data: pair(34, 900, 2300) };
  const scanner = base(state, { book, history: async () => {
    histories++;
    await new Promise((resolve) => setTimeout(resolve, 40));
    return { daily: stable(2000), freshness };
  } });
  const begin = performance.now();
  const [cold, peer] = await Promise.all([scanner.scan({}), scanner.scan({})]);
  const coldMs = performance.now() - begin;
  await scanner.index.jobs.get(region)?.done;
  assert.equal(cold.items[0].type_id, 34);
  assert.equal(peer.items[0].type_id, 34);
  assert.equal(histories, 1);
  assert.ok(state.marketHistoryEntry(region, 34));
  assert.equal((await scanner.scan({})).items[0].type_id, 34);
  assert.equal(histories, 1);
  if (process.env.EVE_MCP_REPORT) console.log({ cold_scanner_ms: coldMs.toFixed(2), mock_history_ms: 40 });
});

test('upgrading a v0.5-style state imports cached history and preserves private archive rows', async (t) => {
  const { state, directory, base, freshness } = fixture(t);
  state.cacheDb.exec('DROP TABLE market_history_index');
  state.set('private:test:previous-state', { known: true });
  state.retain('test:123', 'transaction', [['99', { transaction_id: '99' }]]);
  const expires = Date.parse(freshness.expires_at);
  state.set('public:2026-12-20:/markets/10000002/history/?type_id=34', {
    body: stable(1500), expires, fetched: Date.parse(freshness.fetched_at), checked: Date.parse(freshness.fetched_at),
  }, expires);
  const reopened = new State(directory);
  try {
    const scanner = base(reopened, { book: { snapshot_id: 'persisted', freshness, data: pair(34, 900, 2000) } });
    scanner.market.esi.snapshot = () => ({ freshness });
    const result = await scanner.scan({});
    assert.equal(result.items[0].type_id, 34);
    assert.equal(reopened.marketHistoryEntry(region, 34).status, 'available');
    assert.equal(reopened.get('private:test:previous-state').known, true);
    assert.equal(reopened.history('test:123', 'transaction')[0].transaction_id, '99');
  } finally { reopened.close(); }
});

test('economic classification keeps fees and unprofitable repricing visible', () => {
  const review = { price_competitive: false, profitability: { current: { net_profit_isk: 800 }, repriced: { net_profit_isk: -100 } } };
  const result = classifyReview(review, iso(Date.now() - time.day), { average_daily_regional_volume: 50 });
  assert.equal(result.classification, 'margin_at_risk');
  assert.equal(result.profit_change_isk, -900);
  assert.equal(result.remaining_profit_lost_percent, 112.5);
  review.profitability.repriced = { net_profit_isk: 700 };
  assert.equal(classifyReview(review, iso(Date.now() - time.minute), { average_daily_regional_volume: 50 }).classification, 'wait');
});

test('budget plans resize orders to share cash, reserve sell fees and enforce observed slots', () => {
  const rates = { buy_broker_percent: 2.1, sell_broker_percent: 2.1, sales_tax_percent: 5, buy_mode: 'listing', sell_mode: 'listing' };
  const history = { median_daily_price_isk: 2000, latest_daily_average_isk: 1950, lower_quartile_daily_price_isk: 1900, days_with_activity: 14 };
  const candidates = Array.from({ length: 8 }, (_, i) => ({ type_id: i + 1, ranking_score: 8000 - i, history,
    suggested_quantity: 1800, proposed_buy_isk: 1000, proposed_sell_isk: 3000,
    scenarios: opportunityScenarios(1000, 3000, 1800, history, rates) }));
  const plan = allocateCandidates(candidates, { available: 9_000_000, budget: 8_000_000, reserve: 2_000_000,
    share: .25, slots: 5, minimum: .15, profile: 'balanced', rates });
  assert.equal(plan.deployable_isk, 6_000_000);
  assert.equal(plan.selected.length, 2);
  assert.equal(plan.order_slots_required, 4);
  assert.ok(plan.selected.every((row) => row.quantity < 1800 && row.total_committed_isk <= 1_500_000));
  assert.ok(plan.future_listing_fee_reserve_isk > 0);
  assert.ok(plan.remaining_cash_isk >= 2_000_000);
  assert.equal(plan.total_committed_isk, plan.initial_cash_required_isk + plan.future_listing_fee_reserve_isk);
  for (const row of plan.selected) {
    const base = row.scenario_prices_and_profit.base;
    assert.equal(base.net_roi_on_initial_capital, base.net_profit_isk / row.initial_cash_isk);
    assert.equal(base.net_roi_on_reserved_capital, base.net_profit_isk / row.total_committed_isk);
    assert.ok(base.net_roi_on_initial_capital > base.net_roi_on_committed_capital);
    assert.ok(base.net_roi_on_committed_capital > base.net_roi_on_reserved_capital);
  }
});

test('brief returns cash and its other sections when a portfolio dependency fails', async () => {
  const wallet = {
    account: async () => ({ id: '123' }), accountBalance: async () => ({ available_isk: 10 }),
    list: async () => ({ transactions: [] }),
  };
  const portfolio = { summarize: async () => { throw new UserError('Blocked', { code: 'ESI_BACKOFF' }); },
    reviewOrders: async () => ({ reviews: [] }) };
  const workflow = new TradingWorkflow(portfolio, {}, wallet, { skills: async () => ({ market_order_slots: { available: 4 } }) });
  workflow.allocate = async () => ({ status: 'enriching_index', selected: [],
    watchlist: [{ type_id: 54779, name: 'BlastShot', reason: 'base_case_profitability' }] });
  const brief = await workflow.brief();
  assert.equal(brief.available_cash_isk, 10);
  assert.equal(brief.order_slots.available, 4);
  assert.equal(brief.portfolio, null);
  assert.deepEqual(brief.warnings.map(({ section, code }) => [section, code]),
    [['portfolio', 'ESI_BACKOFF'], ['opportunities', 'ENRICHING_INDEX']]);
  assert.equal(brief.opportunities.status, 'enriching_index');
  assert.deepEqual(brief.opportunities.items, []);
  assert.equal(brief.opportunities.watchlist[0].type_id, 54779);
  assert.ok(brief.partial);
});

test('brief withdraws recommendations whose validation expires while waiting for portfolio data', async (t) => {
  const start = Date.parse('2026-04-04T12:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const wallet = {
    account: async () => ({ id: '123' }), accountBalance: async () => ({ available_isk: 10 }),
    list: async () => ({ transactions: [] }),
  };
  const portfolio = { summarize: async () => {
    await Promise.resolve();
    t.mock.timers.tick(2 * time.second);
    throw new UserError('Delayed portfolio.', { code: 'ESI_UPSTREAM' });
  } };
  const workflow = new TradingWorkflow(portfolio, {}, wallet, { skills: async () => ({ market_order_slots: { available: 4 } }) });
  workflow.allocate = async () => ({ status: 'validated', selected: [{ type_id: 35 }],
    recommendation_expires_at: iso(start + time.second) });
  const brief = await workflow.brief({ include_order_review: false });
  assert.equal(brief.available_cash_isk, 10);
  assert.equal(brief.opportunities.status, 'stale_validation');
  assert.deepEqual(brief.opportunities.items, []);
  assert.ok(brief.warnings.some(({ code }) => code === 'STALE_VALIDATION'));
});

test('named scopes deduplicate executions, share FIFO only by policy, and keep funding and unknown costs distinct', () => {
  const profile = tradingProfiles(JSON.stringify({ jita: { character_ids: [123], corporation_wallet_divisions: [5],
    shared_fifo: true, funding_type_ids: [44992], journal_classifications: { player_donation: 'external_contribution' } } })).jita;
  const date = (hour) => `2026-04-04T${String(hour).padStart(2, '0')}:00:00.000Z`;
  const trade = (transaction_id, hour, type_id, is_buy, quantity, unit_price) => ({
    transaction_id, date: date(hour), type_id, is_buy, quantity, unit_price, location_id: venue.location_id,
  });
  const corporateSale = trade('200', 4, 34, false, 2, 500);
  const corp = { wallet: { mode: 'corporation', division: 5 }, characterId: '123', orders: [],
    transactions: [corporateSale, trade('201', 5, 35, false, 1, 2000)],
    journal: [{ id: '90', date: date(5), ref_type: 'transaction_tax', context_id_type: 'market_transaction_id', context_id: '201', amount: -90 }] };
  const personal = { wallet: { mode: 'personal', character_id: '123' }, characterId: '123', orders: [],
    transactions: [trade('100', 1, 34, true, 5, 100), trade('101', 2, 34, false, 3, 300),
      trade('102', 3, 44992, false, 1, 51790000), corporateSale],
    journal: [{ id: '91', ref_type: 'player_donation', date: date(3), amount: 10000 }] };
  const unified = reconcileScope([personal, corp], profile, date(0));
  assert.equal(unified.duplicates_deduplicated, 1);
  assert.equal(unified.recent.filter((row) => row.transaction_id === '200').length, 1);
  assert.equal(unified.realized.gross_realized_profit_isk, 1400);
  assert.equal(unified.recent.find((row) => row.transaction_id === '102').classification, 'funding_market_activity_by_policy');
  const unknown = unified.recent.find((row) => row.transaction_id === '201');
  assert.equal(unknown.classification, 'unknown_origin_inventory_sale');
  assert.equal(unknown.realized.observed_transaction_tax_isk, 90);
  assert.equal(unknown.realized.net_after_allocated_fees_isk, null);
  assert.equal(unified.capital.explicit_external_contributions_isk, 10000);
  const disjoint = reconcileScope([personal, corp], { ...profile, shared_fifo: false }, date(0));
  assert.equal(disjoint.realized.gross_realized_profit_isk, 600);
  const balances = [{ balance_isk: 500, coverage: { wallet_freshness: { last_modified: date(2) } } },
    { balance_isk: 1500, coverage: { wallet_freshness: { last_modified: date(4) } } }];
  assert.equal(profileCash(balances, true, []).combined_available_cash_isk, 2000);
  const overlap = profileCash(balances, true, [{ date: date(3), classification: 'internal_transfer' }]);
  assert.equal(overlap.combined_available_cash_isk, null);
  assert.equal(overlap.cash_aggregation.status, 'unresolved_transfer_between_balance_snapshots');
});
