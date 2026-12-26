import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { Character } from './character.js';
import { compatibilityDate, config, name, scope, time, UserError, version } from './config.js';
import { Esi } from './esi.js';
import { Market } from './market.js';
import { Metrics } from './metrics.js';
import { sampleWorker, soakReport, workerState } from './operations.js';
import { Portfolio } from './portfolio.js';
import { Scanner } from './scanner.js';
import { Sso } from './sso.js';
import { StaticData } from './static-data.js';
import { isStateBusy, State } from './state.js';
import { profitability } from './trade-math.js';
import { compact, compactReview } from './detail.js';
import { TradingEvents } from './trading-events.js';
import { TradingWorkflow } from './trading-workflow.js';
import { TradingScope, tradingProfiles } from './trading-scope.js';
import { TradeTracking } from './tracking.js';
import { Universe } from './universe.js';
import { ValkeyHotPath } from './valkey.js';
import { Wallet } from './wallet.js';

const id = z.int().positive().max(2147483647);
const longId = z.string().regex(/^[1-9]\d{0,18}$/);
const region = z.int().min(10000000).max(19999999);
const regionId = region.optional().describe('Region ID. Defaults to The Forge (10000002).');
const itemId = id.describe('Inventory type ID, available from eve_resolve_name.');
const characterId = z.union([longId, id]).transform(String).optional().describe('Saved character ID. Defaults to the last character authorized.');
const station = z.union([z.string().trim().min(1).max(100), id]).describe('Exact NPC station name, NPC station ID, or an alias such as Jita, Jita 4-4, Amarr, Dodixie, Rens or Hek.');
const queryName = z.string().trim().min(1).max(100);
const timestamp = z.union([z.iso.datetime({ offset: true }), z.iso.date()]).optional().describe('Start of reporting period in ISO format.');
const page = { limit: z.int().min(1).max(100).optional(), offset: z.int().min(0).optional() };
const rate = z.number().min(0).max(100);
const detail = z.enum(['summary', 'standard', 'full']).optional()
  .describe('Summary keeps actionable metrics and uncertainty. Standard preserves the existing response. Full includes detailed evidence where available.');
const tradingAccount = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/).optional()
  .describe('Use a named server-configured trading profile instead of a single wallet.');
const sharedBasis = z.boolean().optional().describe('Opt in to estimated shared FIFO with the personal wallet. Defaults to separate ownership.');
const walletSelection = {
  character_id: characterId,
  wallet: z.enum(['personal', 'corporation']).optional().describe('Defaults to the configured corporation wallet when a default division is set, otherwise personal.'),
  wallet_division: z.int().min(1).max(7).optional().describe('Corporation wallet division. Uses the configured division when omitted.'),
};
const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const metrics = new Metrics();

function stateError(error) {
  return isStateBusy(error) ? new UserError('The EVE state database is temporarily locked. Try again shortly.',
    { code: 'STATE_BUSY', retryAt: Date.now() + time.second }) : error;
}

function addTool(server, name, description, inputSchema, handle) {
  server.registerTool(name, { description, inputSchema, annotations }, (input) => metrics.measureTool(name, async () => {
    try {
      const data = await handle(input);
      const serializationStarted = performance.now();
      const text = JSON.stringify(data);
      metrics.responseSize(name, input.detail ?? 'standard', Buffer.byteLength(text));
      metrics.record('tool_serialization', serializationStarted);
      return { content: [{ type: 'text', text }], structuredContent: data };
    } catch (failure) {
      const error = stateError(failure);
      const traceId = randomUUID();
      if (!(error instanceof UserError)) console.error(`${name} failed (${error.name}, trace ${traceId}).`);
      const message = error instanceof UserError ? error.message : 'The EVE tool failed locally.';
      const code = error instanceof UserError ? error.code : 'INTERNAL_ERROR';
      metrics.error(code, traceId);
      const data = {
        error_code: code, message, retryable: error instanceof UserError && error.retryable,
        retry_at: error instanceof UserError && Number.isFinite(error.retryAt) ? new Date(error.retryAt).toISOString() : null, trace_id: traceId,
        additional_context: error instanceof UserError ? error.context ?? {} : {},
      };
      return { isError: true, content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
    }
  }));
}

function createServer({ market, character, wallet, portfolio, scanner, universe, sso, esi, store, profiles, regions }) {
  const tradingScope = new TradingScope(profiles, wallet, universe);
  const workflow = new TradingWorkflow(portfolio, scanner, wallet, character, tradingScope);
  const events = new TradingEvents(wallet, market, universe);
  const server = new McpServer({ name, version }, {
    instructions: 'EVE Online read-only market assistant. Cite each result’s data source and freshness timestamps when available. A regional spread does not imply a fill or a profit. Account for location, range, minimum volume, fees, taxes, and market history when making trading suggestions.',
  });
  addTool(server, 'eve_resolve_name', 'Resolve exact English EVE names in a batch or find partial and approximate matches using authorized ESI search.', {
    name: queryName.optional(), names: z.array(queryName).min(1).max(10).optional(),
    fuzzy: z.boolean().optional(), limit: z.int().min(1).max(20).optional(), character_id: characterId,
  }, (input) => {
    if (Boolean(input.name) === Boolean(input.names)) throw new UserError('Provide name or names.');
    return universe.resolve(input);
  });
  addTool(server, 'eve_market_book', 'Read visible public orders in one region for up to 8 item types. Supply either type_id or type_ids. Optionally supply location_id or up to 6 location_ids as decimal strings. Results include verified ranged bids and market cache freshness.', {
    type_id: itemId.optional(), type_ids: z.array(itemId).min(1).max(8).optional().describe('Up to 8 inventory type IDs. Omit type_id when using this batch argument.'),
    region_id: regionId,
    location_id: longId.optional().describe('Station or structure ID as a decimal string. Jita 4-4 is 60003760.'),
    location_ids: z.array(longId).min(1).max(6).optional().describe('Up to 6 station or structure IDs as decimal strings. Omit location_id when using this batch argument.'),
    limit: z.int().min(1).max(20).optional().describe('Maximum displayed orders per side. Defaults to 5.'),
  }, (input) => {
    if (Boolean(input.type_id) === Boolean(input.type_ids) || (input.location_id && input.location_ids)) {
      throw new UserError('Provide type_id or type_ids. Use either location_id or location_ids to filter by station.');
    }
    return market.book(input);
  });
  addTool(server, 'eve_market_history', 'Read regional daily executed prices, volume, and order counts for one item over recent completed UTC days.', {
    type_id: itemId,
    region_id: regionId,
    days: z.int().min(1).max(90).optional().describe('Number of completed UTC days. Defaults to 14.'),
  }, (input) => market.history(input));
  addTool(server, 'eve_character_orders', 'List the authorized character’s active or historical market orders with item names, remaining quantities and order IDs.', {
    historical: z.boolean().optional().describe('Show historical orders instead of active orders.'), ...walletSelection,
    type_id: itemId.optional(),
    limit: z.int().min(1).max(50).optional().describe('Maximum displayed orders. Defaults to 25.'),
    offset: z.int().min(0).optional().describe('Pass next_offset from the previous tool response.'),
  }, async (input) => market.orders(input, wallet.usesCorporation(input) ? await wallet.account(input) : sso.session(scope, input.character_id)));
  addTool(server, 'eve_review_order', 'Compare an active order with visible competitors, calculate the next price tick and estimate the relisting fee.', {
    order_id: longId.describe('Order ID as a decimal string from eve_character_orders.'),
    ...walletSelection, detail, include_personal_cost_basis: sharedBasis,
    broker_fee_percent: rate.optional().describe('All-in market-window broker rate for a custom venue.'),
  }, async (input) => {
    const review = await portfolio.reviewOrders({ ...input, include_market_history: input.detail === 'full' });
    return input.detail === 'summary' ? compactReview(review) : review;
  });
  addTool(server, 'eve_review_orders', 'Review active orders in a stable page. Shares market books and fee inputs, excludes your own orders, and reports price competition, repricing costs and partial results.', {
    ...walletSelection, detail, include_personal_cost_basis: sharedBasis,
    only_noncompetitive: z.boolean().optional().describe('Hide price-competitive orders after examining the page. Unverified orders remain visible.'),
    include_profitability: z.boolean().optional(), include_market_history: z.boolean().optional(),
    limit: z.int().min(1).max(50).optional().describe('Maximum orders examined per page, default 25.'),
    offset: z.int().min(0).optional().describe('Use next_offset from the previous page.'),
    broker_fee_percent: rate.optional().describe('All-in broker rate in percentage points, e.g. 2 for 2%.'),
  }, async (input) => compact('reviews', await portfolio.reviewOrders({ ...input,
    include_market_history: input.include_market_history ?? input.detail === 'full' }), input.detail));
  addTool(server, 'eve_character_skills', 'Read the authorized character’s trained and active skill levels. Trading fee estimates and order slots are included for characters who granted market-order access.', {
    trade_only: z.boolean().optional().describe('Show fee and market-order capacity skills.'), character_id: characterId,
    skill_id: id.optional().describe('Specific skill type ID.'),
    limit: z.int().min(1).max(50).optional().describe('Maximum displayed skills. Defaults to 30.'),
    offset: z.int().min(0).optional().describe('Pass next_offset from the previous tool response.'),
  }, (input) => character.skills(input));
  addTool(server, 'eve_character_assets', 'List personal inventory and, in corporation mode when authorized, corporation Market Deliveries by type and outer location. Optionally rank packaged stock by ESI reference value.', {
    type_id: itemId.optional(), ...walletSelection, include_personal_cost_basis: sharedBasis,
    include_corporation_inventory: z.boolean().optional().describe('Show authorized non-delivery corporation holdings separately.'),
    location_id: longId.optional().describe('Station, structure, or outer location ID as a decimal string.'),
    rank_by_reference_value: z.boolean().optional().describe('Rank packaged items in hangars and available corporation Market Deliveries using ESI average prices. Defaults to false.'),
    limit: z.int().min(1).max(50).optional().describe('Maximum displayed inventory groups. Defaults to 25.'),
    offset: z.int().min(0).optional().describe('Pass next_offset from the previous tool response.'),
  }, (input) => character.assets(input));
  addTool(server, 'eve_value_inventory_item', 'Estimate after-tax ISK from packaged stock in personal hangars or corporation Market Deliveries. Compares eligible bid depth with listing at the best local ask. INSUFFICIENT_INVENTORY reports the available quantity at the requested location.', {
    type_id: itemId, ...walletSelection, include_personal_cost_basis: sharedBasis,
    region_id: region.describe('Region that contains the specified market location.'),
    location_id: z.union([longId, z.int().positive()]).transform(String)
      .describe('Exact market location with the inventory. Use a decimal string for IDs outside the safe integer range.'),
    quantity: id.optional().describe('Number of units to value. Defaults to all available packaged stock at that location.'),
    faction_standing: z.number().min(-10).max(10).optional().describe('Raw faction standing for NPC broker fees. Defaults to zero.'),
    corporation_standing: z.number().min(-10).max(10).optional().describe('Raw station-owner corporation standing for NPC broker fees. Defaults to zero.'),
    broker_fee_percent: z.number().min(0).max(100).optional().describe('All-in broker rate shown in the market window. Use for Upwell listings or to override the estimate.'),
  }, (input) => character.value(input));
  addTool(server, 'eve_wallet_balance', 'Return available ISK for the personal wallet or selected corporation division.', walletSelection, (input) => wallet.balance(input));
  addTool(server, 'eve_wallet_transactions', 'Sync and list retained market purchases and sales with transaction IDs and item names. Use next_from_id to backfill earlier ESI records.', {
    ...walletSelection, type_id: itemId.optional(), side: z.enum(['buy', 'sell']).optional(), since: timestamp,
    from_id: longId.optional(), backfill_pages: z.int().min(1).max(8).optional(), ...page,
  }, (input) => wallet.list('transaction', input));
  addTool(server, 'eve_wallet_journal', 'Sync and list retained journal entries for broker fees, taxes, escrow, transfers and other wallet movements.', {
    ...walletSelection, ref_type: z.string().trim().min(1).max(64).optional(), since: timestamp, ...page,
  }, (input) => wallet.list('journal', input));
  addTool(server, 'eve_trading_portfolio', 'Reconstruct a character’s trading portfolio from live balances, retained wallet records, active and historical orders, and inventory. Defaults to the last 24 hours for realized results and changes.', {
    ...walletSelection, detail, since: timestamp, history_pages: z.int().min(1).max(8).optional().describe('Maximum transaction sync pages, default 2.'),
    limit: z.int().min(1).max(40).optional().describe('Maximum rows in each summary, default 10.'),
    include_personal_cost_basis: sharedBasis,
  }, async (input) => compact('portfolio', await portfolio.summarize(input), input.detail));
  addTool(server, 'eve_trading_positions', 'Consolidate personal hangar stock, authorized corporation Market Deliveries, active buy and sell orders, and retained performance per item. Market quotes use one reference station. Cash, escrow, acquisition cost and proceeds are separate.', {
    ...walletSelection, detail, station: station.optional().describe('Reference NPC station, default Jita.'),
    include_personal_cost_basis: sharedBasis,
    include_market_history: z.boolean().optional().describe('Include regional volume, default true.'),
    limit: z.int().min(1).max(25).optional().describe('Maximum item types per page, default 10.'),
    offset: z.int().min(0).optional().describe('Use next_offset from the previous page.'),
  }, async (input) => compact('positions', await portfolio.positions(input), input.detail));
  addTool(server, 'eve_trading_performance', 'Summarize retained market executions, journal charges and FIFO profitability by UTC day, week or month. ROI is a fraction. Incomplete fee attribution is visible.', {
    ...walletSelection, trading_account: tradingAccount, detail, include_personal_cost_basis: sharedBasis,
    period: z.string().regex(/^(?:[1-9]\d?|[1-3]\d{2})d$/).optional().describe('Lookback in days from 1d to 399d, default 30d.'),
    group_by: z.enum(['day', 'week', 'month']).optional().describe('UTC grouping, default day.'),
    include_products: z.boolean().optional(), history_pages: z.int().min(1).max(8).optional().describe('Maximum transaction sync pages, default 2.'),
  }, async (input) => input.trading_account ? tradingScope.report({ ...input,
    since: new Date(Date.now() - Number((input.period ?? '30d').slice(0, -1)) * time.day).toISOString(),
  }) : compact('performance', await portfolio.performance(input), input.detail));
  addTool(server, 'eve_scan_market', 'Discover station opportunities with retained regional history, eligible bids and skill-adjusted fees. Coverage describes the products analyzed. Use eve_allocate_trading_budget to validate item-specific prices. A separate watchlist shows unusual asks. Use next_cursor with the same wallet to page the pinned ranking.', {
    ...walletSelection, detail, station: station.optional(), region_id: region.optional(), budget: z.number().positive().optional(),
    min_net_roi: z.number().min(0).optional().describe('Minimum base-case net return as a fraction, for example 0.10 for 10%.'),
    min_daily_volume: z.number().min(0).optional(), min_median_daily_volume: z.number().min(0).optional(),
    min_days_with_activity: z.int().min(1).max(90).optional(),
    min_unit_price: z.number().min(0).optional(), max_unit_price: z.number().positive().optional(),
    min_net_profit_isk: z.number().nonnegative().optional(), max_price_volatility_percent: z.number().nonnegative().optional(),
    max_history_deviation_percent: z.number().nonnegative().optional(), max_item_capital_isk: z.number().positive().optional(),
    include_category_ids: z.array(id).max(30).optional(), exclude_category_ids: z.array(id).max(30).optional(),
    include_market_group_ids: z.array(id).max(30).optional(), exclude_market_group_ids: z.array(id).max(30).optional(),
    max_volume_participation: z.number().positive().max(1).optional().describe('Fraction of reported regional volume, default 0.05.'),
    holding_period_days: z.int().min(1).max(30).optional().describe('Sizing horizon, default one day.'),
    history_days: z.int().min(1).max(90).optional(), exclude_existing_positions: z.boolean().optional(),
    limit: z.int().min(1).max(25).optional(), candidate_offset: z.int().min(0).optional().describe('Legacy offset into a newly ranked list. Prefer cursor.'),
    cursor: z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.\d{1,8}$/).optional()
      .describe('Resume a pinned ranking with the original wallet, ignoring other scan filters. Expires in 15 minutes.'),
    watchlist_cursor: z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.\d{1,8}$/).optional()
      .describe('Page only the saved anomaly watchlist using next_watchlist_cursor and the same wallet. Expires in 15 minutes.'),
    watchlist_limit: z.int().min(1).max(25).optional().describe('Anomalies per page, default 5.'),
  }, async (input) => compact('scan', await scanner.scan(input), input.detail));
  addTool(server, 'eve_market_scan_status', 'Read regional market collection progress and last complete snapshot freshness without contacting ESI.', {
    region_id: regionId,
  }, ({ region_id = 10000002 }) => ({ ...market.scanStatus(region_id), intelligence: scanner.index.status(region_id) }));
  addTool(server, 'eve_trading_brief', 'Summarize funds, slots, wallet executions, portfolio risk and orders needing attention. Includes a bounded fresh-price check for new opportunities and returns the other sections when validation takes longer. Defaults to summary detail and the last 24 hours.', {
    ...walletSelection, trading_account: tradingAccount, station: station.optional(), detail,
    period: z.string().regex(/^(?:[1-9]\d?)(?:h|d)$/).optional(),
    include_personal_cost_basis: sharedBasis,
    include_personal: z.boolean().optional(), include_order_review: z.boolean().optional(), include_opportunities: z.boolean().optional(),
  }, (input) => workflow.brief(input));
  addTool(server, 'eve_trading_events', 'Read observed wallet executions and retained order events in ascending observation order. Use the same wallet with next_cursor to continue. Order reductions and terminal states are reported separately from executions.', {
    ...walletSelection, since: timestamp, cursor: z.uuid().optional(), detail, limit: z.int().min(1).max(100).optional(),
  }, (input) => events.list(input));
  addTool(server, 'eve_allocate_trading_budget', 'Build one hypothetical station trading plan from fresh item-specific books with a shared cash cap, future broker fees and visible order slots. Reserve is included within the budget cap. Each position reserves two slots.', {
    ...walletSelection, detail, station: station.optional(), budget: z.number().positive().optional(),
    reserve_isk: z.number().nonnegative().optional(), max_position_share: z.number().positive().max(1).optional(),
    max_new_orders: z.int().min(0).max(50).optional(), min_net_roi: z.number().nonnegative().optional(),
    min_net_profit_isk: z.number().nonnegative().optional(), min_unit_price: z.number().nonnegative().optional(),
    max_unit_price: z.number().positive().optional(),
    max_volume_participation: z.number().positive().max(1).optional(), holding_period_days: z.int().min(1).max(30).optional(),
    validation_limit: z.int().min(1).max(12).optional().describe('Maximum item-specific validations, default 10 with a smaller bound for small plans.'),
    risk_profile: z.enum(['conservative', 'balanced', 'aggressive']).optional(),
  }, async (input) => compact('allocation', await workflow.allocate(input), input.detail));
  addTool(server, 'eve_health', 'Read local diagnostics, worker heartbeat and optional persisted soak measurements. Collects no upstream data.', {
    soak_hours: z.int().min(1).max(168).optional().describe('Include an operational report for the last 1 to 168 hours.'),
  }, async ({ soak_hours }) => {
    const guard = store.get('guard:esi');
    let queues = null;
    let hotPathStatus = 'reachable';
    try { queues = await esi.scheduler.queueLengths(Date.now()); }
    catch (error) {
      if (error.code !== 'ESI_CACHE_UNAVAILABLE') throw error;
      hotPathStatus = 'unavailable';
    }
    return { version, revision: process.env.EVE_MCP_REVISION || null, esi_compatibility_date: compatibilityDate,
      uptime_seconds: Math.floor(process.uptime()), database_status: store.db.prepare('SELECT 1').get() ? 'reachable' : 'unavailable',
      database_modes: store.databaseModes(), database_bytes: store.databaseSizes(),
      static_data_source: 'CCP Static Data /tranquility/latest/', static_data_release: universe.staticData.release ?? null,
      authenticated_character_count: sso.characters().filter((saved) => !saved.reauthorization_required).length,
      market_cache: { backend: esi.hotPath ? 'valkey' : 'sqlite', status: hotPathStatus },
      queues, regional_jobs: store.regionalJobIds().map((id) => market.scanStatus(id)),
      market_intelligence: [...new Set([...store.marketIndexRegions(), ...store.regionalJobIds()])].map((id) => scanner.index.status(id)),
      latest_scan_rejections: scanner.lastRejections ?? null,
      market_maintenance: store.getFresh('market-maintenance:heartbeat', Date.now()) ?? null,
      worker: workerState(store, regions),
      ...(soak_hours && { soak: soakReport(store, soak_hours) }),
      trading_tracking: store.get('trade-tracking:status') ?? null,
      retained_trading_event_observations: store.tradingObservationCounts(),
      esi_rate_limit: esi.lastLimits ?? null,
      esi_rate_limit_buckets: Object.fromEntries(esi.rateBuckets),
      market_order_rate_limit: store.getFresh('public:esi-market-order-budget', Date.now()) ?? null,
      esi_guard: { blocked: guard?.until === null || guard?.until > Date.now(), retry_at: guard?.until > Date.now() ? new Date(guard.until).toISOString() : null },
      latency_scope: 'Server handlers exclude the tunnel and client round trip. Cold calls encountered an ESI or static-data cache miss.',
      ...metrics.report() };
  });
  addTool(server, 'eve_trade_profitability', 'Calculate net ISK, ROI, break-even sell price and maximum break-even purchase price. Explicit rates work without an EVE login.', {
    character_id: characterId, buy_price: z.number().positive(), sell_price: z.number().positive(), quantity: id.optional(),
    location_id: longId.optional(), buy_mode: z.enum(['immediate', 'listing']).optional(), sell_mode: z.enum(['immediate', 'listing']).optional(),
    sales_tax_percent: rate.optional(), buy_broker_percent: rate.optional(), sell_broker_percent: rate.optional(),
    other_cost_isk: z.number().min(0).optional(),
  }, async (input) => {
    const requiresBuyBroker = input.buy_mode === 'listing' && input.buy_broker_percent === undefined;
    const requiresSellBroker = input.sell_mode !== 'immediate' && input.sell_broker_percent === undefined;
    const fees = input.sales_tax_percent === undefined || requiresBuyBroker || requiresSellBroker ? await character.fees(input) : null;
    if ((requiresBuyBroker || requiresSellBroker) && fees?.broker_percent == null) {
      throw new UserError('Enter the broker rate shown in the market window for the selected venue.');
    }
    const assumptions = { ...input, sales_tax_percent: input.sales_tax_percent ?? fees.sales_tax_percent,
      buy_broker_percent: input.buy_broker_percent ?? fees?.broker_percent ?? 0, sell_broker_percent: input.sell_broker_percent ?? fees?.broker_percent ?? 0 };
    return { ...profitability(assumptions), assumptions, skills_freshness: fees?.freshness ?? null };
  });
  addTool(server, 'eve_list_characters', 'List saved characters, OAuth scopes, configured trading profiles, the default corporation wallet division and the server build. Read in-game corporation roles, the wallet-routing affiliation and ESI freshness when authorized.', {
    include_corporation_roles: z.boolean().optional().describe('Fetch in-game corporation roles. Defaults to true if the selected character granted the scope. Set false for a local-only list.'),
    include_roles: z.boolean().optional().describe('Alias for include_corporation_roles.'),
    character_id: characterId.describe('Saved character ID for the corporation role lookup. Defaults to the last character authorized.'),
  }, async (input) => ({ ...await character.list(input), trading_profiles: Object.entries(profiles).map(([name, value]) => ({
    name, character_ids: value.character_ids, includes_personal_wallet: value.include_personal_wallet,
    corporation_wallet_divisions: value.corporation_wallet_divisions, reference_station: value.reference_station,
    attribution: value.shared_fifo ? 'shared_fifo_estimate' : 'separate_wallets', capabilities: ['trading_brief', 'trading_performance'],
  })) }));
  addTool(server, 'eve_character_standings', 'Read raw character standings and optionally resolve the NPC corporation and faction inputs for a market station.', {
    character_id: characterId, station: station.optional(), faction_id: id.optional(), ...page,
  }, (input) => character.standings(input));
  addTool(server, 'eve_compare_markets', 'Compare visible bids and asks for an item at multiple NPC stations across regions.', {
    type_id: itemId, stations: z.array(station).min(2).max(5), limit: z.int().min(1).max(10).optional(),
  }, async ({ type_id, stations, limit = 3 }) => {
    const routes = new Map();
    const markets = [];
    for (const reference of stations) {
      const venue = await universe.station(reference);
      const value = await market.regionBook(type_id, venue.region_id);
      const projected = await market.eligibleOrders(value.data, venue.location_id, venue.region_id, routes, venue.system_id);
      markets.push({ venue, ...market.summarizeBook(projected.orders, type_id, venue.region_id, venue.location_id, value.freshness, limit, projected.unresolved) });
    }
    return { markets };
  });
  addTool(server, 'eve_item_info', 'Fetch an item’s public type details, cargo volume, market group and inventory category.', {
    type_id: itemId,
  }, ({ type_id }) => universe.itemInfo(type_id));
  addTool(server, 'eve_route', 'Calculate a public stargate route between two EVE solar systems.', {
    origin_id: id, destination_id: id, preference: z.enum(['Shorter', 'Safer', 'LessSecure']).optional(),
  }, ({ origin_id, destination_id, preference }) => universe.routeDetails(origin_id, destination_id, preference));
  addTool(server, 'eve_system_activity', 'Read recent ESI counts of jumps, ship kills, NPC kills and pod kills for a solar system.', {
    system_id: id,
  }, ({ system_id }) => universe.activity(system_id));
  addTool(server, 'eve_skill_queue', 'Read skill training for one saved character or for all characters who granted queue access.', {
    character_id: characterId, all_characters: z.boolean().optional(),
  }, (input) => character.skillQueue(input));
  return server;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  // Accept the previous opt-in flag in existing launch scripts.
  const loginFlags = ['--manual', '--with-skills-and-assets', '--corporation', '--skills-only'];
  if ((command && !['login', 'logout', 'worker'].includes(command)) || (args.length && command !== 'login')
      || args.some((arg) => !loginFlags.includes(arg)) || new Set(args).size !== args.length) {
    throw new UserError('Use npm start, npm run login with optional --manual, --corporation or --skills-only flags, or npm run logout.');
  }
  const skillsOnly = args.includes('--skills-only');
  if (skillsOnly && (args.includes('--corporation') || args.includes('--with-skills-and-assets'))) {
    throw new UserError('Use --skills-only by itself or with --manual.');
  }
  const settings = config();
  let store;
  try {
    store = new State(settings.directory, metrics);
  } catch (error) {
    if (!isStateBusy(error)) throw error;
    await sleep(250);
    store = new State(settings.directory, metrics);
  }
  const sso = new Sso(settings, store);
  if (command === 'login' || command === 'logout') {
    try {
      if (command === 'login') {
        const character = await sso.login({ manual: args.includes('--manual'), corporation: args.includes('--corporation'), skillsOnly });
        const access = skillsOnly ? 'skills and the training queue' : 'EVE trading data';
        console.error(`Authorized ${character.name || character.id} for reading ${access}.`);
      } else {
        await store.exclusive(() => store.clearCharacter());
        console.error('Removed saved EVE authorization and private character data.');
      }
    } finally {
      store.close();
    }
    return;
  }
  const hotPath = settings.valkeyUrl ? new ValkeyHotPath(settings.valkeyUrl, metrics) : null;
  const esi = new Esi(settings, store, sso, fetch, metrics, hotPath);
  const universe = new Universe(esi, sso, new StaticData(settings, store, fetch, metrics));
  const market = new Market(esi, sso, universe, store, {
    margin: settings.snapshotMargin, scheduledRegions: settings.marketRegions,
  });
  const wallet = new Wallet(esi, sso, store, settings.corporationDivision, universe);
  const character = new Character(esi, sso, market, universe, wallet);
  const portfolio = new Portfolio(wallet, market, character, universe);
  const scanner = new Scanner(market, character, wallet, universe);
  const profiles = tradingProfiles(process.env.EVE_TRADING_ACCOUNTS);
  const flushOperations = () => {
    try { metrics.flushOperations(store); }
    catch (error) { console.error(`Operational metrics flush failed (${error.name}).`); }
  };
  setInterval(flushOperations, 30 * time.second).unref();
  process.once('beforeExit', flushOperations);
  const stop = () => {
    hotPath?.close();
    flushOperations();
    process.exit(0);
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  if (command === 'worker') {
    let maintenance;
    let heartbeat = 0;
    let sampled = 0;
    store.transaction(() => {
      if (!store.get('operations:started_at')) store.set('operations:started_at', Date.now());
      store.recordOperation('worker_started', {});
    });
    const report = (operation, failure) => {
      const error = stateError(failure);
      console.error(JSON.stringify({ operation, error_code: error instanceof UserError ? error.code : 'INTERNAL_ERROR', trace_id: randomUUID() }));
    };
    const tick = () => {
      try {
        const now = Date.now();
        if (now - heartbeat >= 30 * time.second) {
          heartbeat = now;
          store.set('market-maintenance:heartbeat', { at: new Date(now).toISOString(), regions: settings.marketRegions }, now + time.minute);
        }
        if (now - sampled >= time.minute) {
          sampleWorker(store, settings.marketRegions, sampled, now);
          sampled = now;
          store.pruneExpiredState(now);
        }
        market.regional.maintain();
        maintenance ??= scanner.index.maintain(settings.marketRegions).catch((error) => report('history_maintenance', error))
          .finally(() => { maintenance = null; });
      } catch (error) { report('market_maintenance', error); }
    };
    tick();
    setInterval(tick, 2 * time.second);
    if (settings.trackTrades) new TradeTracking(wallet, market, store, portfolio, profiles).start();
    return;
  }
  const server = createServer({ market, character, wallet, portfolio, scanner, universe, sso, esi, store, profiles, regions: settings.marketRegions });
  await server.connect(new StdioServerTransport());
  if (process.env.EVE_DEDICATED_WORKER !== 'true') {
    setInterval(() => {
      try { store.pruneExpiredState(Date.now()); }
      catch (error) {
        if (!isStateBusy(error)) console.error(`Expired cache cleanup failed (${error.name}).`);
      }
    }, time.minute).unref();
    if (settings.trackTrades) new TradeTracking(wallet, market, store, portfolio, profiles).start();
  }
}

main().catch((failure) => {
  const error = stateError(failure);
  const code = error.code && /^[A-Z0-9_]+$/.test(error.code) ? error.code : error.name;
  console.error(error instanceof UserError ? `${error.message} [${code}]` : `EVE Market MCP failed to start (${code}).`);
  process.exitCode = 1;
});
