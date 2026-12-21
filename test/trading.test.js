import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Character, sellToBids } from '../src/character.js';
import { characterScopes, corporationAssetsScope, corporationWalletScope, time, UserError, walletScope } from '../src/config.js';
import { Market } from '../src/market.js';
import { orderChanges, Portfolio, walletReconciliation } from '../src/portfolio.js';
import { reserveListingBasis, summarizeSales } from '../src/ledger.js';
import { Sso } from '../src/sso.js';
import { State } from '../src/state.js';
import { profitability, marketTick } from '../src/trade-math.js';
import { TradeTracking } from '../src/tracking.js';
import { inventoryBasis, reconcile, Wallet } from '../src/wallet.js';

const at = (day) => `2026-12-${String(day).padStart(2, '0')}T12:00:00Z`;

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'eve-mcp-trading-'));
  const state = new State(directory);
  t.after(() => {
    state.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return state;
}

test('FIFO uses earlier purchases, retains leftover lots, and reports unmatched sales separately', () => {
  const tx = (id, day, is_buy, quantity, unit_price) => ({
    transaction_id: String(id), type_id: 34, date: at(day), is_buy, quantity, unit_price,
  });
  const trades = [tx(1, 1, false, 4, 25), tx(2, 2, true, 10, 10), tx(3, 3, true, 20, 15), tx(4, 4, false, 15, 20), tx(5, 5, false, 20, 20)];
  const journal = [
    { date: at(2), ref_type: 'brokers_fee', amount: -10, context_id: '2', context_id_type: 'market_transaction_id' },
    { date: at(4), ref_type: 'transaction_tax', amount: -15, context_id: '4', context_id_type: 'market_transaction_id' },
    { date: at(4), ref_type: 'brokers_fee', description: 'Broker commission', amount: -100 },
    { date: at(4), ref_type: 'market_escrow', amount: -500 },
  ];
  const partial = reconcile(trades.slice(0, 4), journal, at(4));
  assert.equal(partial.products[0].matched_acquisition_cost_isk, 185);
  assert.equal(partial.products[0].realized_profit_on_matched_units_isk, 100);
  assert.deepEqual(inventoryBasis(partial.lots.get(34), 16), { fifo_matched_quantity: 15, unknown_basis_quantity: 1, fifo_cost_isk: 225 });

  const full = reconcile(trades, journal, at(4));
  assert.equal(full.products[0].unmatched_units, 5);
  assert.equal(full.products[0].realized_profit_on_matched_units_isk, 175);
  assert.equal(full.fees.broker_fees_isk, 100);
  assert.equal(full.fees.identified_relisting_fees_isk, 0);
  assert.equal(full.fees.net_escrow_movements_isk, -500);
});

test('shared FIFO consumes personal sales and matches fees only within the funding wallet', () => {
  const tx = (id, day, is_buy, quantity, unit_price) => ({
    transaction_id: String(id), journal_ref_id: '91', type_id: 34, date: at(day), is_buy, quantity, unit_price,
  });
  const fee = (day, amount) => ({ date: at(day), ref_type: 'brokers_fee', amount, context_id: '91', context_id_type: 'market_transaction_id' });
  const sale = tx(3, 3, false, 4, 20);
  const corporate = [sale, { ...tx(5, 5, true, 1, 21), journal_ref_id: '92' }];
  const personal = {
    transactions: [tx(1, 1, true, 8, 10), { ...tx(2, 2, false, 3, 15), journal_ref_id: '90' },
      { ...sale, is_personal: false }],
    journal: [fee(1, -8)],
  };
  const result = reconcile(corporate, [fee(3, -4)], at(1), personal);
  assert.equal(result.products[0].sold_units, 4);
  assert.equal(result.products[0].matched_acquisition_cost_isk, 44);
  assert.equal(result.products[0].matched_sales_fees_isk, 4);
  assert.equal(result.products[0].realized_profit_on_matched_units_isk, 32);
  assert.equal(result.fees.broker_fees_isk, 4);
  assert.deepEqual(inventoryBasis(result.lots.get(34), 3), { fifo_matched_quantity: 2, unknown_basis_quantity: 1, fifo_cost_isk: 32 });
});

test('allocates acquisition fees and an inferred listing fee and sales tax without double counting', () => {
  const characterId = '2124931369';
  const saleTime = '2026-12-21T10:57:25Z';
  const listingTime = '2026-12-21T09:10:00Z';
  const key = { type_id: 14082, location_id: '60003760' };
  const buy = { ...key, transaction_id: '10', journal_ref_id: '99', date: at(20), is_buy: true, quantity: 2, unit_price: 528700 };
  const sale = { ...key, transaction_id: '6940396450', journal_ref_id: '26409588660', date: saleTime, is_buy: false, quantity: 1, unit_price: 876000 };
  const acquisition = { id: '98', date: at(20), context_id: '10', context_id_type: 'market_transaction_id', ref_type: 'brokers_fee', amount: -22205.40 };
  const tax = { id: '26409588659', date: saleTime, ref_type: 'transaction_tax', amount: -44019 };
  const fee = { id: '26409373296', date: listingTime, ref_type: 'brokers_fee', amount: -18396, first_party_id: Number(characterId) };
  const order = { ...key, order_id: '50', issued: listingTime, duration: 30, price: 876000, volume_total: 1, volume_remain: 0 };
  const reconciled = reconcile([buy, sale, sale], [acquisition, fee, tax, tax], '2026-12-21T00:00:00Z', null, { orders: [order], characterId });
  const report = summarizeSales(reconciled.sales);
  assert.equal(report.gross_realized_profit_isk, 347300);
  assert.equal(report.allocated_acquisition_fees_isk, 11102.7);
  assert.equal(report.allocated_sale_fees_isk, 18396);
  assert.equal(report.sales_taxes_isk, 44019);
  assert.equal(report.net_realized_profit_isk, 273782.3);
  assert.equal(report.cost_basis_confidence, 'estimated');
  const active = [{ ...order, order_id: '51', volume_remain: 1 }];
  const reservations = reserveListingBasis(reconciled.lots, active);
  assert.equal(reservations.byOrder.get('51').fifo_cost_isk, 539802.7);
  assert.equal(inventoryBasis(reservations.rest.get(14082), 1).unknown_basis_quantity, 1);
  const withoutEvidence = reconcile([buy, sale], [acquisition, fee], '2026-12-21T00:00:00Z');
  assert.equal(withoutEvidence.products[0].net_realized_profit_isk, null);
  assert.equal(withoutEvidence.products[0].sales_taxes_isk, null);
  assert.equal(withoutEvidence.fees.unallocated_fees_isk, 18396);
});

test('wallet and journal timing differences stay pending with a signed discrepancy', () => {
  const balance = { available_isk: 17106785.25, freshness: { fetched_at: at(4) } };
  const recorded = { transactions: [{ date: at(2) }, { date: at(3) }], journal: [{ id: '1', date: at(2), balance: 17322556.05 }] };
  const response = walletReconciliation(balance, recorded, { freshness: { fetched_at: at(3) }, next_from_id: '1' }, { fetched_at: at(2) });
  assert.equal(response.difference_isk, -215770.8);
  assert.equal(response.status, 'pending_reconciliation');
  assert.equal(response.possible_reason, 'different_source_freshness');
  assert.equal(response.latest_transaction_at, at(3));
  assert.equal(response.missing_records_confirmed, false);
});

test('spreads order fees over partial fills and keeps unfilled cancellation costs separate', () => {
  const item = { type_id: 34, location_id: '60003760' };
  const opening = { ...item, date: at(1), transaction_id: '1', is_buy: true, quantity: 10, unit_price: 10 };
  const first = { ...item, date: at(3), transaction_id: '2', order_id: '50', is_buy: false, quantity: 2, unit_price: 50 };
  const last = { ...item, date: at(5), transaction_id: '3', order_id: '50', is_buy: false, quantity: 3, unit_price: 52 };
  const order = { ...item, order_id: '50', issued: at(2), is_buy_order: false, price: 50, volume_total: 10, volume_remain: 10 };
  const fee = { date: at(2), id: '90', ref_type: 'brokers_fee', context_id_type: 'market_order_id', context_id: '50', amount: -100 };
  const journal = [fee, { ...fee, id: '91', date: at(4), amount: -80, description: 'Order relisting' }];
  const orders = [order, { ...order, issued: at(4), price: 52, volume_remain: 8 },
    { ...order, issued: at(4), price: 52, volume_remain: 5, state: 'cancelled' }];
  const result = reconcile([opening, first, last], journal, at(1), null, { orders });
  assert.equal(result.sales[0].allocated_sale_fees_isk, 20);
  assert.equal(result.sales[0].allocated_relisting_fees_isk, 0);
  assert.equal(result.sales[1].allocated_sale_fees_isk, 30);
  assert.equal(result.sales[1].allocated_relisting_fees_isk, 30);
  assert.equal(result.fees.identified_relisting_fees_isk, 80);
  assert.equal(result.order_relisting_paid.get('50'), 80);
  assert.equal(result.fees.unrecovered_terminal_order_fees_isk, 100);
  assert.equal(result.products[0].net_realized_profit_isk, null);
});

test('one bulk review shares quotes and fees across eleven orders and survives one market failure', async () => {
  const account = { id: '123', name: 'Trader', clientId: 'test-app', corporation_id: 98851255, wallet_division: 5 };
  const base = { type_id: 34, location_id: '60003760', region_id: 10000002, is_buy_order: false,
    price: 10, issued: at(1), volume_total: 20, volume_remain: 20 };
  const active = Array.from({ length: 11 }, (_, i) => ({ ...base, order_id: String(100 + i),
    ...(i === 0 ? { price: 8 } : i === 10 ? { type_id: 35 } : {}) }));
  const universe = { itemNames: async () => ({ names: new Map([[34, 'Tritanium']]), error: null }) };
  const market = new Market(null, null, universe, null);
  const requests = [];
  market.characterOrders = async (character) => {
    requests.push(character.corporation_id ? 'corporation_orders' : 'personal_orders');
    return { data: character.corporation_id ? active : [], freshness: { fetched_at: at(4) } };
  };
  market.regionBook = async (type) => {
    requests.push(`book:${type}`);
    if (type !== 34) throw new UserError('Missing book.', { code: 'ESI_NOT_FOUND' });
    return { data: [...active.filter((row) => row.type_id === 34), { ...base, order_id: '200', price: 9 }], freshness: { fetched_at: at(4) } };
  };
  market.history = async ({ type_id }) => {
    requests.push(`history:${type_id}`);
    return { average_daily_regional_volume: 10, freshness: { fetched_at: at(4) } };
  };
  const wallet = { usesCorporation: () => true, account: async () => account, store: { history: () => [] },
    records: () => ({ transactions: [], journal: [] }), personalRecords: () => null };
  const character = { fees: async () => {
    requests.push('fees');
    return { sales_tax_percent: 5, broker_percent: 2, relist_discount_percent: 50 };
  } };
  const portfolio = new Portfolio(wallet, market, character, universe);
  const result = await portfolio.reviewOrders({
    include_market_history: true, include_profitability: true, limit: 50,
  });
  assert.equal(result.examined, 11);
  assert.equal(result.reviews.length, 11);
  assert.equal(result.partial, true);
  assert.ok(result.reviews[0].recommended_reprice_isk > 8);
  assert.equal(result.reviews.find((row) => row.order.order_id === '100').recommended_reprice_isk, null);
  assert.equal(result.reviews.find((row) => row.order.order_id === '110').error_code, 'ESI_NOT_FOUND');
  assert.deepEqual(requests, ['corporation_orders', 'personal_orders', 'book:34', 'fees', 'history:34', 'book:35']);
  const paged = [];
  let offset = 0;
  for (let page = 0; page < 3; page++) {
    const result = await portfolio.reviewOrders({ limit: 4, offset });
    paged.push(...result.reviews.map(({ order }) => order.order_id));
    offset = result.next_offset;
  }
  assert.equal(offset, null);
  assert.deepEqual(paged.sort(), active.map(({ order_id }) => order_id));
});

test('liquidation skips a bid below minimum volume, uses eligible depth, and reports what remains', () => {
  const result = sellToBids([
    { order_id: '10', price: 18, volume_remain: 100, min_volume: 40 },
    { order_id: '11', price: 16, volume_remain: 6, min_volume: 8 },
    { order_id: '12', price: 15, volume_remain: 5, min_volume: 1 },
  ], 20, 5);
  assert.equal(result.quantity_covered, 11);
  assert.equal(result.quantity_uncovered, 9);
  assert.equal(result.net_isk, 162.45);
  assert.deepEqual(result.fills_at_best_bids.map(({ order_id }) => order_id), ['11', '12']);
});

test('keeps personal inventory available if the corporation delivery scope is missing', async () => {
  const stock = [{ item_id: '123', type_id: 34, location_flag: 'Hangar', quantity: 5 }];
  const esi = { array: async (path) => {
    assert.equal(path, '/characters/123/assets/');
    return { data: stock, freshness: { fetched_at: at(1) } };
  } };
  const sso = { session: (requiredScope) => {
    assert.equal(requiredScope, corporationAssetsScope);
    throw new UserError('Authorize corporation assets first.');
  } };
  const result = await new Character(esi, sso).fetchTradingAssets({ id: '123', corporation_id: 98851255 });
  assert.deepEqual(result.data, stock);
  assert.deepEqual(result.corporation_deliveries, {
    status: 'unavailable', freshness: null, error: 'Authorize corporation assets first.',
  });
});

test('uses fee minimums and four-significant-figure ticks for trade thresholds', () => {
  assert.equal(marketTick(10_000, -1), 9_999);
  assert.equal(marketTick(10_000, 1), 10_010);
  assert.equal(marketTick(1_000_000, -1), 999_900);
  assert.equal(marketTick(0.01, -1), null);
  const input = { buy_price: 10, sell_price: 50, quantity: 10, sales_tax_percent: 5,
    buy_broker_percent: 2, sell_broker_percent: 2, buy_mode: 'listing', sell_mode: 'listing' };
  const plan = profitability(input);
  assert.equal(plan.net_profit_isk, 175);
  assert.equal(plan.buy_broker_fee_isk, 100);
  assert.equal(plan.sell_broker_fee_isk, 100);
  assert.equal(plan.maximum_profitable_purchase_tick_isk, 27.49);
  assert.equal(plan.minimum_break_even_sell_tick_isk, 31.58);
  assert.equal(profitability({ ...input, sales_tax_percent: 99 }).break_even_sell_unit_price_isk, null);
});

test('retains cancellations and pending disappearances without claiming they all filled', () => {
  const snapshots = [
    { at: at(1), orders: [{ order_id: '1', type_id: 34, volume_remain: 20 }, { order_id: '2', type_id: 34, volume_remain: 50 }] },
    { at: at(2), orders: [{ order_id: '1', type_id: 34, volume_remain: 15 }] },
    { at: at(3), orders: [] },
  ];
  const terminal = [{ order_id: '1', type_id: 34, state: 'cancelled', volume_total: 20, volume_remain: 15, first_observed_at: at(3) }];
  const result = orderChanges(snapshots, terminal, at(2));
  assert.equal(result.terminal_state_counts.cancelled, 1);
  assert.equal(result.observed_quantity_reductions[0].quantity_reduction, 5);
  assert.equal(result.disappeared_pending_history[0].order_id, '2');
  assert.equal(result.first_observed_terminal_orders[0].last_seen_active_at, at(2));
});

test('wallet archive deduplicates exact transaction IDs across bounded backfills', async (t) => {
  const store = fixture(t);
  const account = { clientId: 'test-app', id: '123' };
  const newest = 9007199254743000n;
  const latest = Array.from({ length: 2500 }, (_, index) => ({ transaction_id: String(newest - BigInt(index)), date: at(3) }));
  const cursor = latest.at(-1).transaction_id;
  const older = { transaction_id: String(BigInt(cursor) - 1n), date: at(2) };
  const calls = [];
  const esi = { array: async (path, query) => {
    assert.equal(path, '/characters/123/wallet/transactions/');
    calls.push(query.from_id);
    return { data: query.from_id ? [older] : latest, freshness: { fetched_at: at(4) } };
  } };
  const wallet = new Wallet(esi, { session: () => account }, store);
  const result = await wallet.syncTransactions(account, undefined, 1);
  assert.equal(result.next_from_id, cursor);
  assert.equal((await wallet.syncTransactions(account, cursor)).source_window_exhausted, true);
  await wallet.syncTransactions(account);
  assert.deepEqual(calls, [undefined, cursor, undefined]);
  assert.equal(wallet.records(account).transactions.length, 2501);
});

test('a configured corporation division supplies the default budget with a personal override', async () => {
  const account = { clientId: 'test-app', id: '123', name: 'Trader' };
  const calls = [];
  const esi = {
    read: async (path, _query, { requiredScope, post }) => {
      calls.push([path, requiredScope]);
      if (path === '/characters/affiliation') {
        assert.deepEqual(post, [123]);
        return { body: [{ character_id: 123, corporation_id: 90000001 }] };
      }
      if (path === '/corporations/90000001/wallets/') return { body: [{ division: 1, balance: 10 }, { division: 2, balance: 70 }] };
      return { body: 5 };
    },
    snapshot: () => ({ freshness: {} }),
  };
  const wallet = new Wallet(esi, { session: () => account }, null, 2);
  assert.equal((await wallet.balance()).available_isk, 70);
  assert.equal((await wallet.balance({ wallet: 'personal' })).available_isk, 5);
  await assert.rejects(() => wallet.balance({ wallet: 'personal', wallet_division: 2 }), /Choose a corporation wallet/);
  assert.deepEqual(calls, [
    ['/characters/affiliation', undefined], ['/corporations/90000001/wallets/', corporationWalletScope], ['/characters/123/wallet/', walletScope],
  ]);
});

test('stops before any private wallet request if ESI reports an NPC corporation or a different character', async () => {
  const character = { clientId: 'test-app', id: '123', name: 'Trader' };
  let affiliation = { character_id: 123, corporation_id: 1000172 };
  const esi = {
    read: async (path) => {
      assert.equal(path, '/characters/affiliation');
      return { body: [affiliation] };
    },
    snapshot: () => ({ freshness: {} }),
  };
  const wallet = new Wallet(esi, { session: () => character }, null, 5);
  await assert.rejects(() => wallet.balance(), /NPC corporation 1000172/);
  affiliation = { character_id: 456, corporation_id: 90000001 };
  await assert.rejects(() => wallet.balance(), /did not return a corporation affiliation/);
});

test('keeps saved characters isolated and paces background capture across processes', async (t) => {
  const store = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(at(4)) });
  const sso = new Sso({ clientId: 'test-app' }, store);
  sso.saveSession({ clientId: 'test-app', id: '123', name: 'First', scopes: characterScopes }, true);
  sso.saveSession({ clientId: 'test-app', id: '456', name: 'Second', scopes: characterScopes }, true);
  assert.equal(sso.session().id, '456');
  assert.equal(sso.session(undefined, '123').id, '123');
  assert.equal(sso.characters().length, 2);
  assert.ok(sso.characters()[1].active);
  const captures = [];
  const wallet = { sso, owner: ({ id }) => id, account: async ({ character_id }) => sso.session(undefined, character_id),
    syncTransactions: async ({ id }) => { captures.push(id); }, syncJournal: async () => {} };
  const market = { characterOrders: async () => {} };
  await new TradeTracking(wallet, market, store).capture();
  await new TradeTracking(wallet, market, store).capture();
  assert.deepEqual(captures, ['123', '456']);
  t.mock.timers.tick(time.hour);
  await new TradeTracking(wallet, market, store).capture();
  assert.deepEqual(captures, ['123', '456', '123', '456']);
  store.clearCharacter();
  assert.deepEqual(sso.characters(), []);
});

test('market coverage includes verified local, system, region and short routes only', async () => {
  const venue = '60003760';
  const universe = { route: async (_origin, destination) => ({ jumps: destination === 30000144 ? 2 : 5 }) };
  const market = new Market(null, null, universe);
  const bid = (id, range, system_id) => ({ order_id: id, range, system_id, is_buy_order: true, location_id: '60003761' });
  const { orders, unresolved } = await market.eligibleOrders([
    { ...bid('local', 'station', 30000142), location_id: venue }, bid('station', 'station', 30000142), bid('system', 'solarsystem', 30000142),
    bid('region', 'region', 30000143), bid('near', '2', 30000144), bid('far', '2', 30000145),
  ], venue, 10000002);
  assert.deepEqual(orders.map((order) => order.order_id), ['local', 'system', 'region', 'near']);
  assert.equal(unresolved, 0);
});
