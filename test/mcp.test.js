import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { characterScopes, compatibilityDate, corporationRolesScope, corporationScopes, corporationWalletScope, queueScope, skillsScope, time, version } from '../src/config.js';
import { State } from '../src/state.js';
import { summarizeHistory } from '../src/market-intelligence.js';

test('discovers and invokes all tools over the real stdio MCP transport', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'eve-mcp-stdio-'));
  const state = new State(directory);
  const clientId = 'mcp-test-client';
  state.set('character', {
    id: '123', name: 'Market Pilot', clientId,
    accessToken: 'simulated-esi-token', refreshToken: 'simulated-refresh-token', exp: Date.now() + time.hour,
    scopes: [...characterScopes, ...corporationScopes],
  });
  state.set(`auth:${clientId}:456`, { id: '456', name: 'Other Pilot', clientId, scopes: [corporationWalletScope] });
  state.set(`auth:${clientId}:789`, {
    id: '789', name: 'Refused Pilot', clientId, scopes: [corporationRolesScope],
    accessToken: 'simulated-esi-token', exp: Date.now() + time.hour,
  });
  const cachedProfile = { body: { corporation_id: 1000172 }, expires: Date.now() + time.day };
  state.set(`public:${compatibilityDate}:/characters/123/`, cachedProfile, cachedProfile.expires);
  const oldWalletErrorKey = `private:${clientId}:123:${compatibilityDate}:/corporations/1000172/wallets/:failure`;
  const oldWalletError = {
    message: 'ESI returned HTTP 403 for /corporations/1000172/wallets/. Character is not in the corporation.',
    expires: Date.now() + 15 * time.minute,
  };
  state.set(oldWalletErrorKey, oldWalletError, oldWalletError.expires);
  const historyExpires = Date.now() + time.day;
  const daily = Array.from({ length: 14 }, (_, i) => ({
    date: new Date(Date.now() - (i + 1) * time.day).toISOString().slice(0, 10), volume: 10000, average: 16,
  }));
  state.saveMarketHistory(10000002, 35, { type_id: 35, status: 'available', daily, expires: historyExpires,
    freshness: { fetched_at: new Date().toISOString(), expires_at: new Date(historyExpires).toISOString() },
    metrics: summarizeHistory(daily, 14), metrics_as_of: new Date().toISOString().slice(0, 10) });
  state.close();
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const tool = (name, args) => ({ method: 'tools/call', params: { name, arguments: args } });
  const requests = [
    { method: 'initialize', params: {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'eve-mcp-test', version: '1.0.0' },
    } },
    { method: 'notifications/initialized' }, { method: 'tools/list' },
    tool('eve_resolve_name', { name: 'Tritanium' }),
    tool('eve_market_book', { type_id: 34, location_id: '60003760' }),
    tool('eve_market_history', { type_id: 34 }),
    tool('eve_character_orders', {}),
    tool('eve_review_order', { order_id: '87654' }),
    tool('eve_market_book', { type_id: -1 }),
    tool('eve_character_skills', { trade_only: true }),
    tool('eve_character_assets', { location_id: '60003760', rank_by_reference_value: true }),
    tool('eve_value_inventory_item', { type_id: 34, region_id: 10000002, location_id: '60003760' }),
    tool('eve_value_inventory_item', { type_id: 34, region_id: 10000002, location_id: 60003760, quantity: 101 }),
    tool('eve_wallet_balance', {}),
    tool('eve_wallet_transactions', { side: 'sell' }),
    tool('eve_wallet_journal', { ref_type: 'transaction_tax' }),
    tool('eve_trading_portfolio', {}),
    tool('eve_trade_profitability', { buy_price: 50, sell_price: 100, quantity: 200, sales_tax_percent: 5, buy_mode: 'immediate', sell_broker_percent: 2 }),
    tool('eve_list_characters', {}),
    tool('eve_character_standings', { station: 'Jita' }),
    tool('eve_compare_markets', { type_id: 34, stations: ['Jita', 'Amarr'] }),
    tool('eve_item_info', { type_id: 34 }),
    tool('eve_route', { origin_id: 30000142, destination_id: 30002187 }),
    tool('eve_system_activity', { system_id: 30000142 }),
    tool('eve_skill_queue', { all_characters: true }),
    tool('eve_scan_market', { station: 'Jita', history_days: 1, limit: 3 }),
    tool('eve_market_book', { type_ids: [34], location_ids: ['60003760'] }),
    tool('eve_wallet_balance', { wallet_division: 2 }),
    tool('eve_wallet_transactions', { wallet_division: 2, side: 'sell' }),
    tool('eve_trading_portfolio', { wallet_division: 2, include_personal_cost_basis: true }),
    tool('eve_character_orders', { wallet_division: 2 }),
    tool('eve_list_characters', { include_corporation_roles: true }),
    tool('eve_list_characters', { include_corporation_roles: true, character_id: 456 }),
    tool('eve_list_characters', { include_roles: true }),
    tool('eve_list_characters', { include_corporation_roles: false }),
    tool('eve_list_characters', { character_id: 789 }),
    tool('eve_character_assets', { wallet_division: 2, type_id: 34, location_id: '60003760', rank_by_reference_value: true }),
    tool('eve_value_inventory_item', { type_id: 34, region_id: 10000002, location_id: '60003760', wallet_division: 2 }),
    tool('eve_trading_portfolio', { wallet_division: 2, include_personal_cost_basis: false }),
    tool('eve_market_scan_status', {}),
    tool('eve_health', {}),
    tool('eve_review_orders', { wallet_division: 2, include_profitability: true, limit: 2 }),
    tool('eve_trading_positions', { wallet_division: 2, include_market_history: false }),
    tool('eve_trading_performance', { wallet_division: 2, period: '7d', include_personal_cost_basis: true }),
    tool('eve_route', { origin_id: 30000142, destination_id: 30002187, preference: 'Safer' }),
    tool('eve_route', { origin_id: 30000142, destination_id: 30002187, preference: 'LessSecure' }),
    tool('eve_route', { origin_id: 30000142, destination_id: 30000142 }),
    tool('eve_route', { origin_id: 30000142, destination_id: 30000001 }),
    tool('eve_review_orders', { wallet_division: 2, limit: 2, detail: 'summary' }),
    tool('eve_trading_positions', { wallet_division: 2, include_market_history: false, detail: 'summary' }),
    tool('eve_trading_portfolio', { wallet_division: 2, detail: 'summary', include_personal_cost_basis: true }),
    tool('eve_trading_performance', { wallet_division: 2, period: '7d', detail: 'summary', include_personal_cost_basis: true }),
    tool('eve_trading_brief', { wallet_division: 2, include_opportunities: false }),
    tool('eve_trading_events', { wallet_division: 2 }),
    tool('eve_allocate_trading_budget', { wallet_division: 2, budget: 800000, reserve_isk: 200000, max_new_orders: 4 }),
    tool('eve_trading_performance', { trading_account: 'jita-trading', period: '7d' }),
    tool('eve_health', { soak_hours: 12 }),
  ];
  function run(calls) {
    const input = join(directory, 'rpc.in');
    const output = join(directory, 'rpc.out');
    const messages = calls.map((request, id) => JSON.stringify({
      jsonrpc: '2.0', id: request.method.startsWith('notifications/') ? undefined : id, ...request,
    }));
    writeFileSync(input, `${messages.join('\n')}\n`);
    const stdin = openSync(input, 'r');
    const stdout = openSync(output, 'w');
    try {
      const child = spawnSync(process.execPath, [
        '--import', fileURLToPath(new URL('./mock-upstream.js', import.meta.url)),
        fileURLToPath(new URL('../src/index.js', import.meta.url)),
      ], {
        env: { ...process.env, EVE_ESI_CONTACT: 'test@example.org', EVE_STATE_DIR: directory, EVE_CLIENT_ID: clientId,
          EVE_CORPORATION_WALLET_DIVISION: '', EVE_MCP_REVISION: 'test-revision',
          EVE_TRADING_ACCOUNTS: '{"jita-trading":{"character_ids":[123],"corporation_wallet_divisions":[2],"shared_fifo":true}}' },
        stdio: [stdin, stdout, 'inherit'], timeout: 30_000,
      });
      assert.ifError(child.error);
      assert.equal(child.status, 0);
    } finally {
      closeSync(stdin);
      closeSync(stdout);
    }
    return new Map(readFileSync(output, 'utf8').trim().split('\n').map((line) => {
      const reply = JSON.parse(line);
      return [reply.id, reply];
    }));
  }
  const replies = run(requests);
  assert.equal(replies.get(0)?.result?.serverInfo?.name, 'eve-market-mcp');
  assert.equal(replies.get(0)?.result?.serverInfo?.version, version);
  const { tools } = replies.get(2).result;
  assert.equal(tools.length, 29);
  assert.ok(tools.every(({ annotations }) => annotations.readOnlyHint));
  assert.match(tools.find(({ name }) => name === 'eve_market_book').description, /up to 8 item types/);
  const characterTool = tools.find(({ name }) => name === 'eve_list_characters');
  assert.match(characterTool.description, /in-game corporation roles/);
  assert.equal(characterTool.inputSchema.properties.include_corporation_roles.type, 'boolean');
  assert.equal(characterTool.inputSchema.properties.include_roles.type, 'boolean');

  function resultAt(id) {
    const { result } = replies.get(id);
    assert.equal(result.isError, undefined, result.content[0]?.text);
    assert.doesNotMatch(JSON.stringify(result), /simulated-(?:esi|refresh)-token/);
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    return result.structuredContent;
  }

  const lookup = resultAt(3);
  assert.equal(lookup.inventory_types[0].id, 34);
  const book = resultAt(4);
  assert.equal(book.item_name, 'Tritanium');
  assert.equal(book.gross_spread_isk, 0.5);
  assert.equal(book.sell_order_count, 2);
  assert.equal(book.bids[0].order_id, '87655');
  const history = resultAt(5);
  assert.equal(history.total_units, 200);
  assert.equal(history.volume_weighted_price_isk, 4.7);
  const orders = resultAt(6);
  assert.equal(orders.character.name, 'Market Pilot');
  assert.equal(orders.orders[0].volume_filled_or_removed, 50);
  assert.equal(orders.orders[0].item_name, 'Tritanium');
  const review = resultAt(7);
  assert.equal(review.order_and_price_match_market, true);
  assert.equal(review.best_competing_order.order_id, '87656');
  assert.equal(review.units_on_better_priced_orders, 400);
  assert.equal(review.next_competitive_price_isk, 4.49);
  assert.equal(review.estimated_relisting_fee_isk, 100);
  assert.equal(review.order.item_name, 'Tritanium');
  const invalid = replies.get(8).result;
  assert.equal(invalid.isError, true);
  const skills = resultAt(9);
  assert.equal(skills.fees_at_neutral_standings.sales_tax_percent, 4.2);
  assert.equal(skills.fees_at_neutral_standings.npc_broker_fee_percent, 2.1);
  assert.equal(skills.fees_at_neutral_standings.relist_discount_percent, 62);
  assert.deepEqual({ used: skills.market_order_slots.used, maximum: skills.market_order_slots.maximum }, { used: 1, maximum: 5 });
  const assets = resultAt(10);
  assert.equal(assets.inventory[0].name, 'Tritanium');
  assert.equal(assets.inventory[0].total_quantity, 300);
  assert.equal(assets.inventory[0].packaged_in_hangar, 100);
  assert.equal(assets.inventory[0].reference_packaged_hangar_value_isk, 470);
  assert.equal(assets.inventory[1].singleton_quantity, 1);
  const sale = resultAt(11);
  assert.equal(sale.sell_to_visible_bids.quantity_covered, 100);
  assert.equal(sale.sell_to_visible_bids.gross_isk, 375);
  assert.equal(sale.sell_to_visible_bids.net_isk, 359.25);
  assert.equal(sale.list_at_best_visible_ask.broker_fee_isk, 100);
  assert.equal(sale.list_at_best_visible_ask.net_isk, 331.1);
  assert.match(replies.get(12).result.content[0].text, /100 packaged units/);
  assert.equal(replies.get(12).result.structuredContent.error_code, 'INSUFFICIENT_INVENTORY');
  assert.equal(resultAt(13).available_isk, 1234567.89);
  assert.deepEqual(resultAt(14).transactions.map((entry) => entry.transaction_id), ['2000']);
  assert.equal(resultAt(14).transactions[0].item_name, 'Tritanium');
  assert.equal(resultAt(15).journal[0].context_id, '3000');
  const portfolio = resultAt(16);
  assert.equal(portfolio.realized.realized_profit_on_matched_units_isk, 36);
  assert.equal(portfolio.realized.fees_and_escrow_in_period.identified_relisting_fees_isk, 100);
  assert.equal(portfolio.active_orders[0].acquisition.fifo_cost_isk, 300);
  assert.equal(portfolio.inventory.positions[0].fifo_cost_isk, null);
  assert.equal(portfolio.order_changes.terminal_state_counts.cancelled, 1);
  assert.equal(resultAt(17).net_profit_isk, 8600);
  const defaultListing = resultAt(18);
  assert.equal(defaultListing.trading_profiles[0].name, 'jita-trading');
  const activeCharacter = defaultListing.characters.find(({ id }) => id === '123');
  assert.equal(activeCharacter.active, true);
  assert.equal(activeCharacter.corporation_affiliation.corporation_id, 90000001);
  assert.equal(activeCharacter.corporation_affiliation.is_npc, false);
  assert.ok(Number.isFinite(Date.parse(activeCharacter.corporation_affiliation.freshness.fetched_at)));
  assert.deepEqual(defaultListing.server, { version, revision: 'test-revision', esi_compatibility_date: compatibilityDate });
  assert.equal(resultAt(19).station_inputs.faction_id, 500001);
  assert.equal(resultAt(19).station_inputs.corporation_standing, 0.5);
  assert.equal(resultAt(19).station.name, 'Jita IV - Moon 4 - Caldari Navy Assembly Plant');
  assert.equal(resultAt(20).markets.length, 2);
  assert.equal(resultAt(21).category_name, 'Material');
  assert.equal(resultAt(21).market_group_name, 'Minerals');
  assert.equal(resultAt(21).dogma_attributes[0].attribute_id, 4);
  assert.equal(resultAt(22).jumps, 1);
  assert.deepEqual(resultAt(22).system_details.map(({ name }) => name), ['Jita', 'Amarr']);
  assert.equal(resultAt(23).kills.pod_kills, 2);
  assert.equal(resultAt(24).queues[0].queue[0].skill_id, 3443);
  const firstScan = resultAt(25);
  const scan = firstScan.items?.length ? firstScan : run([requests[0], requests[1], requests[25]]).get(2).result.structuredContent;
  assert.equal(scan.items[0].type_id, 35);
  assert.equal(scan.items[0].suggested_quantity, 500);
  assert.equal(scan.venue.region_id, 10000002);
  assert.equal(scan.items[0].name, 'Pyerite');
  assert.ok(scan.items[0].net_roi > 0);
  assert.equal(resultAt(26).books[0].type_id, 34);
  assert.equal(resultAt(27).available_isk, 2500000);
  assert.equal(resultAt(27).wallet.division, 2);
  assert.equal(resultAt(27).wallet.corporation_id, activeCharacter.corporation_affiliation.corporation_id);
  assert.deepEqual(resultAt(28).transactions.map((entry) => entry.transaction_id), ['7000']);
  const corporate = resultAt(29);
  assert.equal(corporate.wallet.mode, 'corporation');
  assert.equal(corporate.wallet.corporation_id, 90000001);
  assert.equal(corporate.realized.realized_profit_on_matched_units_isk, 36);
  assert.equal(corporate.realized.gross_market_sales_isk, 100);
  assert.equal(corporate.active_orders[0].acquisition.fifo_cost_isk, 440);
  assert.equal(corporate.inventory.positions[0].unknown_basis_quantity, 130);
  assert.equal(corporate.inventory.positions[0].corporation_deliveries_quantity, 30);
  assert.equal(corporate.inventory.positions[0].quantity, 130);
  assert.equal(corporate.inventory.packaged_deliveries_reference_value_isk, 141);
  assert.equal(corporate.order_changes.terminal_state_counts.cancelled, 1);
  assert.equal(corporate.order_changes.terminal_state_counts.expired, undefined);
  assert.deepEqual(resultAt(30).orders.map((order) => order.order_id), ['87656']);
  const roles = resultAt(31).characters.find(({ id }) => id === '123').corporation_roles;
  assert.deepEqual(roles.data, { roles: ['Director'], roles_at_hq: ['Account_Take_5'] });
  assert.ok(Number.isFinite(Date.parse(roles.freshness.fetched_at)));
  assert.ok(Date.parse(roles.freshness.expires_at) > Date.parse(roles.freshness.fetched_at));
  assert.deepEqual(activeCharacter.corporation_roles, roles);
  const missingRoles = resultAt(32).characters.find(({ id }) => id === '456');
  assert.deepEqual(missingRoles.scopes, [corporationWalletScope]);
  assert.equal(missingRoles.corporation_roles.data, null);
  assert.equal(missingRoles.corporation_roles.freshness, null);
  assert.match(missingRoles.corporation_roles.error, /esi-characters\.read_corporation_roles\.v1/);
  assert.deepEqual(resultAt(33).characters.find(({ id }) => id === '123').corporation_roles, roles);
  assert.ok(resultAt(34).characters.every(({ corporation_roles }) => corporation_roles === undefined));
  const refusal = resultAt(35).characters.find(({ id }) => id === '789').corporation_roles;
  assert.equal(refusal.data, null);
  assert.equal(refusal.freshness, null);
  assert.match(refusal.error, /ESI returned HTTP 403/);
  const corporateAssets = resultAt(36);
  assert.equal(corporateAssets.inventory[0].packaged_in_corporation_deliveries, 30);
  assert.equal(corporateAssets.inventory[0].reference_packaged_stock_value_isk, 611);
  const corporateSale = resultAt(37);
  assert.equal(corporateSale.packaged_units_in_hangar, 100);
  assert.equal(corporateSale.packaged_units_in_corporation_deliveries, 30);
  assert.equal(corporateSale.requested_quantity, 130);
  const isolated = resultAt(38);
  assert.equal(isolated.realized.realized_profit_on_matched_units_isk, 56);
  assert.equal(isolated.inventory.positions[0].unknown_basis_quantity, 130);
  assert.equal(corporate.wallet_reconciliation.status, 'pending_reconciliation');
  assert.equal(corporate.wallet_reconciliation.difference_isk, -100000);
  assert.equal(resultAt(39).region_id, 10000002);
  assert.equal(resultAt(40).database_status, 'reachable');
  assert.equal(resultAt(41).reviews[0].order.order_id, '87656');
  assert.equal(resultAt(42).positions[0].awaiting_collection, 30);
  assert.equal(resultAt(43).total.gross_realized_profit_isk, 40);
  assert.equal(resultAt(44).preference, 'Safer');
  assert.equal(resultAt(45).preference, 'LessSecure');
  assert.equal(resultAt(46).jumps, 0);
  assert.equal(replies.get(47).result.structuredContent.error_code, 'ROUTE_UNREACHABLE');
  assert.equal(resultAt(48).reviews[0].order.order_id, '87656');
  assert.equal(resultAt(49).positions[0].valuation.listed_liquidation_after_hypothetical_cancellation.status, 'full');
  assert.equal(resultAt(50).available_isk, corporate.available_isk);
  assert.equal(resultAt(51).total.net_realized_profit_isk, resultAt(43).total.net_realized_profit_isk);
  assert.equal(resultAt(52).available_cash_isk, 2500000);
  assert.ok(resultAt(53).events.some((event) => event.kind === 'sale_executed' && event.transaction_id === '7000'));
  assert.ok(resultAt(53).events.some((event) => event.kind === 'order_cancelled' && event.transaction_id === null));
  const firstPlan = resultAt(54);
  const plan = firstPlan.selected.length ? firstPlan : run([requests[0], requests[1], requests[54]]).get(2).result.structuredContent;
  assert.ok(plan.total_committed_isk <= 600000);
  assert.equal(plan.selected[0]?.type_id, 35, JSON.stringify(plan));
  assert.equal(plan.selected[0]?.validation?.validation_status, 'freshly_validated');
  assert.equal(resultAt(55).wallets.length, 2);
  assert.equal(resultAt(55).combined_available_cash_isk, 3734567.89);
  assert.ok(resultAt(55).transactions.some(({ transaction_id, wallet }) => transaction_id === '2000' && wallet.mode === 'personal'));
  assert.ok(resultAt(56).soak.foreground_server_latency_ms.samples >= 0);
  const sizes = [[41, 48], [42, 49], [29, 50], [43, 51]].map(([standard, summary]) => ({
    tool: requests[standard].params.name, standard: Buffer.byteLength(JSON.stringify(resultAt(standard))),
    summary: Buffer.byteLength(JSON.stringify(resultAt(summary))),
  }));
  assert.ok(sizes.every(({ standard, summary }) => summary < standard));
  const briefBytes = Buffer.byteLength(JSON.stringify(resultAt(52)));
  assert.ok(briefBytes < 15_000);
  if (process.env.EVE_MCP_REPORT) console.log({ sizes, brief_bytes: briefBytes });

  const altStore = new State(directory);
  try {
    altStore.set(`auth:${clientId}:321`, { id: '321', name: 'Skill Pilot', clientId, scopes: [skillsScope, queueScope],
      accessToken: 'simulated-alt-token', exp: Date.now() + time.hour });
  } finally { altStore.close(); }
  const altReplies = run([requests[0], requests[1],
    tool('eve_list_characters', { include_corporation_roles: false }),
    tool('eve_character_skills', { character_id: '321' }), tool('eve_skill_queue', { character_id: '321' }),
    tool('eve_character_orders', { character_id: '321', wallet: 'personal' }),
    tool('eve_wallet_balance', { character_id: '321', wallet_division: 2 }),
    tool('eve_character_assets', { character_id: '321', wallet: 'personal' }),
  ]);
  const characters = altReplies.get(2).result.structuredContent.characters;
  assert.equal(characters.find(({ active }) => active).id, '123');
  assert.deepEqual(characters.find(({ id }) => id === '321').scopes, [skillsScope, queueScope]);
  const altSkills = altReplies.get(3).result.structuredContent;
  assert.equal(altSkills.total_skill_points, 15_000);
  assert.equal(altSkills.market_order_slots, null);
  assert.equal(altSkills.fees_at_neutral_standings, null);
  assert.equal(altReplies.get(4).result.structuredContent.queues[0].queue[0].finished_level, 2);
  for (const id of [5, 6, 7]) assert.equal(altReplies.get(id).result.structuredContent.error_code, 'MISSING_PERMISSION');

  const errorAt = (reply, code) => {
    assert.equal(reply.result.isError, true);
    const data = reply.result.structuredContent;
    assert.equal(data.error_code, code);
    assert.match(data.trace_id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(JSON.parse(reply.result.content[0].text), data);
    return data;
  };
  const zero = run([requests[0], requests[1],
    tool('eve_value_inventory_item', { type_id: 35, region_id: 10000002, location_id: 60003760 })]).get(2);
  const insufficient = errorAt(zero, 'INSUFFICIENT_INVENTORY');
  assert.equal(insufficient.retryable, false);
  assert.equal(insufficient.retry_at, null);
  assert.equal(insufficient.additional_context.available_quantity, 0);
  const throttled = run([requests[0], requests[1], tool('eve_market_history', { type_id: 34567 })]).get(2);
  const retry = errorAt(throttled, 'ESI_BACKOFF');
  assert.equal(retry.retryable, true);
  assert.ok(Date.parse(retry.retry_at) > Date.now());
  const duringBackoff = run([requests[0], requests[1], tool('eve_market_history', { type_id: 34568 })]).get(2);
  assert.equal(errorAt(duringBackoff, 'ESI_BACKOFF').retry_at, retry.retry_at);

  const reopened = new State(directory);
  try {
    assert.deepEqual(reopened.get(oldWalletErrorKey), oldWalletError);
    assert.equal(reopened.history(`${clientId}:123`, 'transaction').length, 2);
    assert.equal(reopened.history(`${clientId}:123`, 'journal').length, 2);
    assert.equal(reopened.history(`${clientId}:corporation:90000001:2`, 'transaction').length, 2);
    assert.equal(reopened.history(`${clientId}:corporation:90000001:2`, 'journal').length, 1);
    assert.ok(reopened.marketHistoryEntry(10000002, 35));
    assert.ok(reopened.tradingObservationCounts().portfolio_snapshot >= 2);
  } finally {
    reopened.close();
  }
});
