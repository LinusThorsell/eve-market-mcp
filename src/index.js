import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { Character } from './character.js';
import { compatibilityDate, config, name, scope, UserError, version } from './config.js';
import { Esi } from './esi.js';
import { Market } from './market.js';
import { Metrics } from './metrics.js';
import { Portfolio } from './portfolio.js';
import { Scanner } from './scanner.js';
import { Sso } from './sso.js';
import { StaticData } from './static-data.js';
import { State } from './state.js';
import { profitability } from './trade-math.js';
import { TradeTracking } from './tracking.js';
import { Universe } from './universe.js';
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
const walletSelection = {
  character_id: characterId,
  wallet: z.enum(['personal', 'corporation']).optional().describe('Defaults to the configured corporation wallet when a default division is set, otherwise personal.'),
  wallet_division: z.int().min(1).max(7).optional().describe('Corporation wallet division. Uses the configured division when omitted.'),
};
const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const metrics = new Metrics();

function addTool(server, name, description, inputSchema, handle) {
  server.registerTool(name, { description, inputSchema, annotations }, (input) => metrics.measureTool(name, async () => {
    try {
      const data = await handle(input);
      const serializationStarted = performance.now();
      const text = JSON.stringify(data);
      metrics.record('tool_serialization', serializationStarted);
      return { content: [{ type: 'text', text }], structuredContent: data };
    } catch (error) {
      const traceId = randomUUID();
      if (!(error instanceof UserError)) console.error(`${name} failed (${error.name}, trace ${traceId}).`);
      const message = error instanceof UserError ? error.message : 'The EVE tool failed locally.';
      const code = error instanceof UserError ? error.code : 'INTERNAL_ERROR';
      metrics.error(code, traceId);
      return { isError: true, content: [{ type: 'text', text: message }], structuredContent: {
        error_code: code, message, retryable: error instanceof UserError && error.retryable,
        retry_at: error.retryAt ? new Date(error.retryAt).toISOString() : null, trace_id: traceId,
        additional_context: error instanceof UserError ? error.context ?? {} : {},
      } };
    }
  }));
}

function createServer({ market, character, wallet, portfolio, scanner, universe, sso, esi, store }) {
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
    ...walletSelection, broker_fee_percent: rate.optional().describe('All-in market-window broker rate for a custom venue.'),
  }, async (input) => {
    const account = wallet.usesCorporation(input) ? await wallet.account(input) : sso.session(scope, input.character_id);
    return market.review(input.order_id, account, (location_id, character_id) => character.fees({ location_id, character_id, broker_fee_percent: input.broker_fee_percent }));
  });
  addTool(server, 'eve_review_orders', 'Review active orders in a stable page. Shares market books and fee inputs, excludes your own orders, and reports price competition, repricing costs and partial results.', {
    ...walletSelection, only_noncompetitive: z.boolean().optional().describe('Hide price-competitive orders after examining the page. Unverified orders remain visible.'),
    include_profitability: z.boolean().optional(), include_market_history: z.boolean().optional(),
    limit: z.int().min(1).max(50).optional().describe('Maximum orders examined per page, default 25.'),
    offset: z.int().min(0).optional().describe('Use next_offset from the previous page.'),
    broker_fee_percent: rate.optional().describe('All-in broker rate in percentage points, e.g. 2 for 2%.'),
  }, (input) => portfolio.reviewOrders(input));
  addTool(server, 'eve_character_skills', 'Read the authorized character’s trained and active skill levels. Includes the sales tax, NPC broker rate at neutral standings, and relist discount based on active skills.', {
    trade_only: z.boolean().optional().describe('Show fee and market-order capacity skills.'), character_id: characterId,
    skill_id: id.optional().describe('Specific skill type ID.'),
    limit: z.int().min(1).max(50).optional().describe('Maximum displayed skills. Defaults to 30.'),
    offset: z.int().min(0).optional().describe('Pass next_offset from the previous tool response.'),
  }, (input) => character.skills(input));
  addTool(server, 'eve_character_assets', 'List personal inventory and, in corporation mode when authorized, corporation Market Deliveries by type and outer location. Optionally rank packaged stock by ESI reference value.', {
    type_id: itemId.optional(), ...walletSelection,
    location_id: longId.optional().describe('Station, structure, or outer location ID as a decimal string.'),
    rank_by_reference_value: z.boolean().optional().describe('Rank packaged items in hangars and available corporation Market Deliveries using ESI average prices. Defaults to false.'),
    limit: z.int().min(1).max(50).optional().describe('Maximum displayed inventory groups. Defaults to 25.'),
    offset: z.int().min(0).optional().describe('Pass next_offset from the previous tool response.'),
  }, (input) => character.assets(input));
  addTool(server, 'eve_value_inventory_item', 'Estimate after-tax ISK from packaged stock in personal hangars or corporation Market Deliveries. Compares eligible bid depth with listing at the best local ask. INSUFFICIENT_INVENTORY reports the available quantity at the requested location.', {
    type_id: itemId, ...walletSelection,
    region_id: region.describe('Region that contains the specified market location.'),
    location_id: longId.describe('Exact market location with the inventory. Use the decimal string from eve_character_assets.'),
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
    ...walletSelection, since: timestamp, history_pages: z.int().min(1).max(8).optional().describe('Maximum transaction sync pages, default 2.'),
    limit: z.int().min(1).max(40).optional().describe('Maximum rows in each summary, default 10.'),
    include_personal_cost_basis: z.boolean().optional().describe('In corporation mode, reconcile the selected division and personal wallet as one FIFO inventory. Defaults to true for shared stock.'),
  }, (input) => portfolio.summarize(input));
  addTool(server, 'eve_trading_positions', 'Consolidate personal hangar stock, authorized corporation Market Deliveries, active buy and sell orders, and retained performance per item. Market quotes use one reference station. Cash, escrow, acquisition cost and proceeds are separate.', {
    ...walletSelection, station: station.optional().describe('Reference NPC station, default Jita.'),
    include_market_history: z.boolean().optional().describe('Include regional volume, default true.'),
    limit: z.int().min(1).max(25).optional().describe('Maximum item types per page, default 10.'),
    offset: z.int().min(0).optional().describe('Use next_offset from the previous page.'),
  }, (input) => portfolio.positions(input));
  addTool(server, 'eve_trading_performance', 'Summarize retained market executions, journal charges and FIFO profitability by UTC day, week or month. ROI is a fraction. Incomplete fee attribution is visible.', {
    ...walletSelection, period: z.string().regex(/^(?:[1-9]\d?|[1-3]\d{2})d$/).optional().describe('Lookback in days from 1d to 399d, default 30d.'),
    group_by: z.enum(['day', 'week', 'month']).optional().describe('UTC grouping, default day.'),
    include_products: z.boolean().optional(), history_pages: z.int().min(1).max(8).optional().describe('Maximum transaction sync pages, default 2.'),
  }, (input) => portfolio.performance(input));
  addTool(server, 'eve_scan_market', 'Screen one regional book for station trading opportunities using skill-adjusted fees, budget, regional history, competition and existing positions. A cold book can take several minutes to collect; call again if loading.', {
    ...walletSelection, station: station.optional(), region_id: region.optional(), budget: z.number().positive().optional(),
    min_net_roi: z.number().min(0).optional().describe('Net return as a fraction, for example 0.10 for 10%.'),
    min_daily_volume: z.number().min(0).optional(), max_unit_price: z.number().positive().optional(),
    history_days: z.int().min(1).max(90).optional(), exclude_existing_positions: z.boolean().optional(),
    limit: z.int().min(1).max(25).optional(), candidate_offset: z.int().min(0).optional(),
  }, (input) => scanner.scan(input));
  addTool(server, 'eve_market_scan_status', 'Read regional market collection progress and last complete snapshot freshness without contacting ESI.', {
    region_id: regionId,
  }, ({ region_id }) => market.scanStatus(region_id));
  addTool(server, 'eve_health', 'Read local server, cache, request queue and regional job diagnostics. Includes server-side latency without the tunnel round trip.', {}, () => {
    const guard = store.get('guard:esi');
    return { version, revision: process.env.EVE_MCP_REVISION || null, esi_compatibility_date: compatibilityDate,
      uptime_seconds: Math.floor(process.uptime()), database_status: store.db.prepare('SELECT 1').get() ? 'reachable' : 'unavailable',
      database_modes: store.databaseModes(),
      static_data_source: 'CCP Static Data /tranquility/latest/', static_data_release: universe.staticData.release ?? null,
      authenticated_character_count: sso.characters().filter((saved) => !saved.reauthorization_required).length,
      queues: store.queueLengths(Date.now()), regional_jobs: store.regionalJobIds().map((id) => market.scanStatus(id)),
      esi_rate_limit: esi.lastLimits ?? null,
      esi_rate_limit_buckets: Object.fromEntries(esi.rateBuckets),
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
  addTool(server, 'eve_list_characters', 'List saved characters, their OAuth scopes, the default corporation wallet division and the server build. Read in-game corporation roles, the corporation affiliation used for wallet routing and ESI freshness for the selected character when authorized.', {
    include_corporation_roles: z.boolean().optional().describe('Fetch in-game corporation roles. Defaults to true if the selected character granted the scope. Set false for a local-only list.'),
    include_roles: z.boolean().optional().describe('Alias for include_corporation_roles.'),
    character_id: characterId.describe('Saved character ID for the corporation role lookup. Defaults to the last character authorized.'),
  }, (input) => character.list(input));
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
  const loginFlags = ['--manual', '--with-skills-and-assets', '--corporation'];
  if ((command && !['login', 'logout'].includes(command)) || (args.length && command !== 'login')
      || args.some((arg) => !loginFlags.includes(arg)) || new Set(args).size !== args.length) {
    throw new UserError('Use npm start, npm run login with optional --manual and --corporation flags, or npm run logout.');
  }
  const settings = config();
  const store = new State(settings.directory, metrics);
  const sso = new Sso(settings, store);
  if (command) {
    try {
      if (command === 'login') {
        const character = await sso.login({ manual: args.includes('--manual'), corporation: args.includes('--corporation') });
        console.error(`Authorized ${character.name || character.id} for reading EVE trading data.`);
      } else {
        await store.exclusive(() => store.clearCharacter());
        console.error('Removed saved EVE authorization and private character data.');
      }
    } finally {
      store.close();
    }
    return;
  }
  const esi = new Esi(settings, store, sso, fetch, metrics);
  const universe = new Universe(esi, sso, new StaticData(settings, store, fetch, metrics));
  const market = new Market(esi, sso, universe, store);
  const wallet = new Wallet(esi, sso, store, settings.corporationDivision, universe);
  const character = new Character(esi, sso, market, universe, wallet);
  const portfolio = new Portfolio(wallet, market, character, universe);
  const scanner = new Scanner(market, character, wallet, universe);
  const server = createServer({ market, character, wallet, portfolio, scanner, universe, sso, esi, store });
  await server.connect(new StdioServerTransport());
  if (settings.trackTrades) new TradeTracking(wallet, market, store).start();
}

main().catch((error) => {
  console.error(error instanceof UserError ? error.message : `EVE Market MCP failed to start (${error.name}).`);
  process.exitCode = 1;
});
