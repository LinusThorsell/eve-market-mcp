import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Character } from '../src/character.js';
import { characterScopes, corporationAssetsScope, corporationWalletScope, time, UserError, walletScope } from '../src/config.js';
import { Market } from '../src/market.js';
import { orderChanges } from '../src/portfolio.js';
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
