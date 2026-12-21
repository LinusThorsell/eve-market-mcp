import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { sellToBids } from './character.js';
import { assetsScope, time, UserError } from './config.js';
import { MarketIntelligence } from './market-intelligence.js';
import { isk, marketTick, profitability } from './trade-math.js';

const noExposure = { inventory_units: 0, open_buy_units: 0, open_sell_units: 0 };
const byPrice = (a, b) => b.price - a.price || String(a.order_id).localeCompare(String(b.order_id));
const iso = (ms) => new Date(ms).toISOString();
const cursorKey = (id) => `private:scan-cursor:${id}`;
const classifyPrice = (price, reference) => reference > 0 ? isk(100 * (price / reference - 1)) : null;
const listingTick = (price) => marketTick((Math.floor(price * 100) + 1) / 100, -1);

export function opportunityScenarios(buy, ask, quantity, history, rates, bids) {
  const historical = Math.min(history.median_daily_price_isk, ask);
  const pessimistic = Math.min(historical, history.lower_quartile_daily_price_isk ?? historical,
    history.latest_daily_average_isk ?? historical);
  const quotes = [
    ['pessimistic', listingTick(pessimistic), 'Lower of the median, lower quartile, latest daily average and competitive ask'],
    ['base', listingTick(historical), 'Lower of the median reported daily price and competitive ask'],
    ['optimistic', ask, 'Current competitive local asking price'],
  ];
  const scenarios = Object.fromEntries(quotes.map(([name, sell, assumption]) => {
    const plan = profitability({ ...rates, buy_price: buy, sell_price: sell, quantity });
    return [name, { ...plan, sell_unit_price_isk: sell, assumption,
      confidence: name === 'optimistic' ? 'visible_ask_only' : history.freshness?.stale || history.days_with_activity < 4
        ? 'limited_regional_evidence' : 'regional_reference',
      future_listing_fee_isk: plan.sell_broker_fee_isk }];
  }));
  if (bids) {
    const take = sellToBids(bids, quantity, rates.sales_tax_percent);
    const acquisition = scenarios.base.capital_required_isk;
    scenarios.immediate_liquidation = { ...take, assumption: 'Acquire at the proposed price, then sell to visible eligible bids at current prices',
      confidence: 'visible_depth_only', net_profit_if_fully_liquidated_isk: take.quantity_covered === quantity ? isk(take.net_isk - acquisition) : null };
  }
  return scenarios;
}

export function quantityWithin(buy, sell, maxUnits, budget, rates) {
  let low = 0;
  let high = Math.min(2_147_483_647, Math.floor(maxUnits));
  while (low < high) {
    const quantity = Math.ceil((low + high) / 2);
    const plan = profitability({ ...rates, buy_price: buy, sell_price: sell, quantity });
    if (plan.total_committed_isk <= budget) low = quantity;
    else high = quantity - 1;
  }
  return low;
}

export function volumeParticipation(quantity, dailyVolume, holdingDays) {
  return dailyVolume > 0 ? quantity / (dailyVolume * holdingDays) : null;
}

export function liquiditySizing(history, { participation = .05, holdingDays = 1, bids, asks, existing = 0, observedSales } = {}) {
  const activeFraction = (history.days_with_activity ?? 0) / (history.days_requested || 1);
  const typical = Math.min(history.average_daily_regional_volume, history.median_reported_day_volume * activeFraction);
  const recent = bids && history.recent_average_daily_volume > 0
    ? Math.min(typical, history.recent_average_daily_volume) : typical;
  const unconstrained = Math.min(2_147_483_647, Math.max(1, Math.floor(history.average_daily_regional_volume * participation * holdingDays)));
  const historicalCap = Math.max(bids ? 0 : 1, Math.floor(recent * participation * holdingDays));
  const depth = (orders) => orders.reduce((units, order) => units + order.volume_remain, 0);
  const localDepth = bids && asks ? Math.floor(Math.min(depth(bids), depth(asks)) / 2) : null;
  const observedCap = observedSales?.length >= 5
    ? Math.floor(2 * observedSales[Math.floor((observedSales.length - 1) / 2)] * holdingDays) : null;
  const cap = Math.max(0, Math.min(historicalCap, localDepth ?? Infinity, observedCap ?? Infinity) - existing);
  return { unconstrained_quantity: unconstrained, liquidity_cap_quantity: cap, regional_cap_quantity: historicalCap,
    local_visible_depth_cap_quantity: localDepth, existing_exposure_quantity: existing,
    observed_wallet_sale_days: observedSales?.length ?? 0, observed_wallet_sales_cap_quantity: observedCap,
    estimated_regional_units_per_day: recent, max_regional_participation: participation, holding_period_days: holdingDays,
    estimated_regional_participation: volumeParticipation(cap, recent, holdingDays),
    reduced_for_uncertainty: cap < unconstrained, local_execution_volume_available: false };
}

function fillEvidence(buy, history, bids, asks, quantity, liquidation) {
  const reference = history.median_daily_price_isk;
  const ratio = reference > 0 ? buy / reference : null;
  const penalty = ratio !== null && ratio < .75 ? Math.max(.25, ratio / .75) : 1;
  const warnings = [];
  if (penalty < 1) warnings.push('low_bid_relative_to_regional_trades');
  if (liquidation.quantity_covered < quantity) warnings.push('limited_immediate_liquidation_depth');
  else if (liquidation.net_profit_if_fully_liquidated_isk < 0) warnings.push('immediate_liquidation_loss');
  return { purchase_fill_difficulty: penalty < 1 ? 'elevated_heuristic' : 'unknown',
    bid_to_regional_median_ratio: ratio, acquisition_fill_penalty: penalty,
    visible_buy_orders: bids.length, visible_sell_orders: asks.length,
    immediate_liquidation_coverage: liquidation.quantity_covered / quantity, warnings };
}

function scopeKey(account) {
  return [account.clientId, account.id, account.corporation_id, account.wallet_division].join(':');
}

export class Scanner {
  constructor(market, character, wallet, universe, index) {
    Object.assign(this, { market, character, wallet, universe, store: market.store });
    this.index = index ?? new MarketIntelligence(this.store, market, universe, market.esi?.metrics);
    this.metrics = this.index.metrics;
  }

  async render(page, rows, offset, limit, id, watchlist, watchlistLimit, watchlistOffset = 0, watchlistOnly = false) {
    const visible = watchlistOnly ? [] : rows.slice(offset, offset + limit);
    const anomalies = watchlist.slice(watchlistOffset, watchlistOffset + watchlistLimit);
    const { names, error } = await this.universe.itemNames([...visible, ...anomalies].map(({ type_id }) => type_id));
    const now = Date.now();
    const expired = page.market_freshness.stale || Date.parse(page.market_freshness.expires_at) <= now;
    const next = !watchlistOnly && offset + visible.length < rows.length ? offset + visible.length : null;
    const nextAnomaly = watchlistOffset + anomalies.length;
    return { ...page, name_lookup_error: error, next_candidate_offset: next,
      ...(expired && { status: 'stale_snapshot', market_freshness: { ...page.market_freshness, stale: true } }),
      next_cursor: next === null || !id ? null : `${id}.${next}`,
      next_watchlist_cursor: id && nextAnomaly < watchlist.length ? `${id}.${nextAnomaly}` : null,
      watchlist_offset: watchlistOffset, watchlist_page_only: watchlistOnly,
      watchlist: anomalies.map((item) => ({ name: names.get(item.type_id) ?? null, ...item,
        history_freshness: { ...item.history_freshness,
          stale: item.history_freshness.stale || Date.parse(item.history_freshness.expires_at) <= now } })),
      items: visible.map((item) => ({ name: names.get(item.type_id) ?? null, ...item,
        ...(expired && { validation_status: 'stale_discovery' }) })) };
  }

  async continue(account, cursor, limit, watchlistLimit, watchlistOnly) {
    const [id, offset] = cursor.split('.');
    const saved = this.store.getFresh(cursorKey(id), Date.now());
    if (!saved || saved.owner !== scopeKey(account) || saved.epoch !== (this.store.get('auth:epoch') ?? 0)) {
      this.metrics?.count('scan_cursor_invalidated');
      throw new UserError('This scan cursor has expired or belongs to another wallet. Start a new scan.', { code: 'SCAN_CURSOR_INVALID' });
    }
    const market = saved.page.market_freshness;
    const stale = market.stale || Date.parse(market.expires_at) <= Date.now();
    const rows = saved.rows.map((row) => ({ ...row, history_freshness: {
      ...row.history_freshness, stale: row.history_freshness.stale || Date.parse(row.history_freshness.expires_at) <= Date.now(),
    } }));
    const current = this.market.scanStatus(saved.page.venue.region_id);
    const page = { ...saved.page, market_freshness: { ...market, stale }, collection: current,
      ...(stale && { status: 'stale_snapshot' }), pinned_ranking: true };
    return this.render(page, rows, Number(offset), limit, id, saved.watchlist ?? page.watchlist ?? [],
      watchlistLimit, watchlistOnly ? Number(offset) : 0, watchlistOnly);
  }

  async tradingContext(account, venue, balance) {
    this.wallet.sso.session(assetsScope, account.id);
    const [available, reconciliation, assets, fees, personal] = await Promise.all([
      balance ?? this.wallet.accountBalance(account), this.market.characterOrders(account, false, { includeAllDivisions: true }),
      this.character.fetchTradingAssets(account), this.character.fees({ character_id: account.id, location_id: venue.location_id }),
      account.corporation_id ? this.market.characterOrders({ id: account.id }, false) : null,
    ]);
    if (fees.broker_percent == null) throw new UserError('This market has no verified broker rate for automated scanning. Choose an NPC station.');
    const exposure = new Map();
    const position = (id) => {
      if (!exposure.has(id)) exposure.set(id, { ...noExposure });
      return exposure.get(id);
    };
    for (const asset of assets.data) position(asset.type_id).inventory_units += asset.quantity;
    const corporateOrders = reconciliation.issued_in_corporation ?? reconciliation.data;
    for (const order of [...corporateOrders, ...(personal?.data ?? []).filter((row) => row.is_corporation !== true)]) {
      position(order.type_id)[order.is_buy_order ? 'open_buy_units' : 'open_sell_units'] += order.volume_remain;
    }
    const own = new Set([...corporateOrders, ...(personal?.data ?? [])].map(({ order_id }) => String(order_id)));
    const observedSales = new Map();
    const owner = this.wallet.owner?.(account);
    if (owner) {
      for (const { type_id, units } of this.store.recentSalesByDay(owner, venue.location_id, iso(Date.now() - 14 * time.day))) {
        if (!observedSales.has(type_id)) observedSales.set(type_id, []);
        observedSales.get(type_id).push(units);
      }
    }
    return { account, venue, balance: available, reconciliation, personal, assets, fees, exposure, own, observedSales };
  }

  async validate(candidate, context, rates, constraints, routes) {
    const { venue, own, exposure } = context;
    const mark = (status, reason, freshness, extra = {}) => ({ type_id: candidate.type_id, name: candidate.name,
      validation_status: status, reason, validated_at: iso(Date.now()), freshness: freshness ?? null, ...extra });
    try {
      if (exposure.has(candidate.type_id)) return mark('invalidated', 'existing_exposure', null);
      if (context.account.corporation_id && context.assets.corporation_deliveries?.status !== 'available') {
        return mark('unavailable', 'corporation_delivery_exposure_unverified', null);
      }
      const book = await this.market.itemBook(candidate.type_id, venue.region_id);
      const freshness = book.freshness;
      if (!freshness || freshness.stale || !(Date.parse(freshness.expires_at) > Date.now())) {
        return mark('stale', 'item_book_expired', freshness);
      }
      const projected = await this.market.eligibleOrders(book.data.filter((row) => row.volume_remain > 0 && !own.has(String(row.order_id))),
        venue.location_id, venue.region_id, routes, venue.system_id);
      const bids = projected.orders.filter((row) => row.is_buy_order).sort(byPrice);
      const asks = projected.orders.filter((row) => !row.is_buy_order).sort((a, b) => byPrice(b, a));
      if ((projected.unresolved_orders ?? []).some((row) => row.price >= (bids[0]?.price ?? 0))) {
        return mark('unavailable', 'competitive_buy_range_unverified', freshness, { unresolved_ranges: projected.unresolved });
      }
      if (!bids.length || !asks.length) return mark('invalidated', 'insufficient_eligible_market_depth', freshness);
      const buy = marketTick(bids[0].price, 1);
      const sell = marketTick(asks[0].price, -1);
      const moved = { discovery_buy_price_isk: candidate.proposed_buy_isk, discovery_sell_price_isk: candidate.proposed_sell_isk,
        validated_buy_price_isk: buy, validated_sell_price_isk: sell,
        price_changed: buy !== candidate.proposed_buy_isk || sell !== candidate.proposed_sell_isk };
      if (!sell || buy >= sell || buy < constraints.minPrice || buy > constraints.maxPrice) {
        return mark('invalidated', 'validated_price_outside_limits', freshness, moved);
      }
      const sizing = liquiditySizing(candidate.history, { bids, asks, participation: constraints.participation,
        holdingDays: constraints.holdingDays, observedSales: context.observedSales?.get(candidate.type_id) });
      const quantity = quantityWithin(buy, sell, sizing.liquidity_cap_quantity, constraints.cap, rates);
      if (!quantity) return mark('invalidated', sizing.liquidity_cap_quantity ? 'capital_and_fees' : 'insufficient_eligible_market_depth', freshness, moved);
      const scenarios = opportunityScenarios(buy, sell, quantity, candidate.history, rates, bids);
      const base = scenarios.base;
      const evaluation = { ...moved, base_profit_isk: base.net_profit_isk, base_net_roi: base.net_roi, evaluated_quantity: quantity };
      if (base.net_profit_isk <= 0 || base.net_profit_isk < constraints.minProfit || base.net_roi < constraints.minRoi) {
        return mark('invalidated', 'validated_profit_below_threshold', freshness, evaluation);
      }
      const askDeviation = classifyPrice(sell, candidate.history.median_daily_price_isk);
      const { coverage_weight, volatility_penalty, concentration_penalty } = candidate.ranking_components;
      const penalty = 1 / (1 + Math.max(0, askDeviation - 20) / 100);
      const liquidity = fillEvidence(buy, candidate.history, bids, asks, quantity, scenarios.immediate_liquidation);
      const score = isk(base.net_profit_isk / 2 * coverage_weight * volatility_penalty * concentration_penalty
        * penalty * liquidity.acquisition_fill_penalty * Math.min(1 + base.net_roi_on_committed_capital, 2));
      const validation = mark('freshly_validated', null, freshness, { ...evaluation, unresolved_ranges: projected.unresolved,
        eligible_bid_units: bids.reduce((sum, row) => sum + row.volume_remain, 0), local_ask_units: asks.reduce((sum, row) => sum + row.volume_remain, 0),
        best_bid_minimum_quantity: bids[0].min_volume ?? 1, best_ask_minimum_quantity: asks[0].min_volume ?? 1,
        better_priced_buy_units_at_proposed_price: bids.filter(({ price }) => price > buy).reduce((sum, row) => sum + row.volume_remain, 0),
        better_priced_sell_units_at_proposed_price: asks.filter(({ price }) => price < sell).reduce((sum, row) => sum + row.volume_remain, 0),
        liquidation_coverage: scenarios.immediate_liquidation.quantity_covered, fill_evidence: liquidity });
      return { ...validation, candidate: { ...candidate, proposed_buy_isk: buy, proposed_sell_isk: sell, suggested_quantity: quantity,
        scenarios, executable_bids: bids, ranking_score: score, validation, fill_evidence: liquidity,
        warnings: [...new Set([...candidate.warnings ?? [], ...liquidity.warnings])], sizing: { ...sizing, final_quantity: quantity,
          estimated_regional_participation: volumeParticipation(quantity, sizing.estimated_regional_units_per_day, sizing.holding_period_days),
          binding_constraint: quantity < sizing.liquidity_cap_quantity ? 'position_cap_with_fees' : 'liquidity',
        } } };
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      return mark('unavailable', error.code, null, { retry_at: error.retryAt ? iso(error.retryAt) : null });
    }
  }

  async scan({ character_id, wallet, wallet_division, station = 'Jita 4-4', region_id, budget, min_net_roi = .10,
    min_daily_volume = 10, min_median_daily_volume = 0, min_days_with_activity, min_unit_price = 0,
    max_unit_price = 5_000_000, min_net_profit_isk = 0, max_price_volatility_percent, max_history_deviation_percent,
    include_category_ids, exclude_category_ids, include_market_group_ids, exclude_market_group_ids, max_item_capital_isk,
    history_days = 14, exclude_existing_positions = true, limit = 25, candidate_offset = 0, cursor, watchlist_cursor, watchlist_limit = 5,
    max_volume_participation = .05, holding_period_days = 1 } = {}, captured) {
    const account = captured?.account ?? await this.wallet.account({ character_id, wallet, wallet_division });
    this.wallet.sso.session(assetsScope, account.id);
    if (cursor && watchlist_cursor) throw new UserError('Use either cursor or watchlist_cursor.');
    if (cursor || watchlist_cursor) return this.continue(account, cursor ?? watchlist_cursor, limit, watchlist_limit, Boolean(watchlist_cursor));
    if (min_unit_price > max_unit_price) throw new UserError('Minimum unit price must not exceed the maximum.');
    const epoch = this.store.get('auth:epoch') ?? 0;
    const venue = captured?.venue ?? await this.universe.station(station);
    if (region_id && venue.region_id !== region_id) throw new UserError('The selected station is in a different region.');
    region_id = venue.region_id;
    const book = await this.market.bulkRegion(region_id);
    const collection = this.market.scanStatus(region_id);
    if (!book) return { status: collection.status === 'failed' ? 'regional_snapshot_failed' : 'loading_regional_snapshot',
      venue, collection, intelligence: this.index.status(region_id), items: [], watchlist: [], watchlist_total: 0,
      message: collection.last_error?.message ?? 'Collecting a complete regional snapshot.' };

    const { balance, reconciliation, assets, fees, exposure, own, observedSales } = captured ?? await this.tradingContext(account, venue);
    const available = Math.max(0, Math.min(balance.available_isk, budget ?? Infinity));
    const itemBudget = Math.min(available, max_item_capital_isk ?? Infinity);
    const rejection = {};
    const examples = [];
    const reject = (reason, example) => {
      rejection[reason] = (rejection[reason] ?? 0) + 1;
      if (example && examples.length < 10) examples.push({ ...example, reason });
    };
    const filtering = performance.now();
    const markets = new Map();
    for (const row of book.data) {
      if (own.has(String(row.order_id)) || row.volume_remain <= 0) continue;
      const local = row.location_id === venue.location_id;
      if (!local && (row.is_buy_order ? row.range === 'station' : true)) continue;
      if (!markets.has(row.type_id)) markets.set(row.type_id, { type_id: row.type_id, orders: [], bid: 0, units: 0,
        localSellUnits: 0, alternateBid: Infinity, ask: Infinity });
      const entry = markets.get(row.type_id);
      entry.orders.push(row);
      if (!row.is_buy_order) {
        entry.ask = Math.min(entry.ask, row.price);
        entry.localSellUnits += row.volume_remain;
      } else if (local || row.system_id === venue.system_id || row.range === 'region') {
        entry.bid = Math.max(entry.bid, row.price);
        entry.units += row.volume_remain;
      } else if (row.system_id && /^\d+$/.test(row.range ?? '')) {
        entry.alternateBid = Math.min(entry.alternateBid, row.price);
      }
    }

    const includeExclude = (value, include, exclude) => value != null && (!include?.length || include.includes(value))
      && !exclude?.includes(value);
    const filters = [include_category_ids, exclude_category_ids, include_market_group_ids, exclude_market_group_ids].some((list) => list?.length)
      ? (details) => (!(include_category_ids?.length || exclude_category_ids?.length)
        || includeExclude(details.category_id, include_category_ids, exclude_category_ids))
        && (!(include_market_group_ids?.length || exclude_market_group_ids?.length)
          || includeExclude(details.market_group_id, include_market_group_ids, exclude_market_group_ids)) : null;

    const shortlist = [];
    const rates = { buy_broker_percent: fees.broker_percent, sell_broker_percent: fees.broker_percent,
      sales_tax_percent: fees.sales_tax_percent, buy_mode: 'listing', sell_mode: 'listing' };
    for (const entry of markets.values()) {
      if (exclude_existing_positions && exposure.has(entry.type_id)) { reject('existing_position'); continue; }
      const bid = entry.bid || entry.alternateBid;
      if (!Number.isFinite(bid) || !Number.isFinite(entry.ask)) { reject('missing_visible_side'); continue; }
      const buy = marketTick(bid, 1);
      const sell = marketTick(entry.ask, -1);
      if (!sell || buy >= sell || buy < min_unit_price || buy > max_unit_price || buy + 200 > itemBudget) {
        reject('price_or_capital'); continue;
      }
      const headroom = sell * (1 - (rates.sales_tax_percent + rates.sell_broker_percent) / 100) / (buy * (1 + rates.buy_broker_percent / 100)) - 1;
      if (headroom < min_net_roi) { reject('spread_after_variable_fees'); continue; }
      const liquidBook = Math.log1p(Math.min(entry.units, entry.localSellUnits, 100000));
      // Queue by two-sided visible depth and activity signals. Cap the contribution from raw spread.
      entry.priority = liquidBook + Math.log1p(Math.min(entry.orders.length, 100)) + Math.min(headroom, .5);
      shortlist.push(entry);
    }
    shortlist.sort((a, b) => b.priority - a.priority || a.type_id - b.type_id);
    const shortlistIds = new Set(shortlist.map(({ type_id }) => type_id));
    this.store.prioritizeMarketHistory(region_id, [...exposure.keys()].slice(0, 100), 4);
    this.store.prioritizeMarketHistory(region_id, shortlist.slice(0, 48).map(({ type_id }) => type_id), 3);
    const relevant = [...exposure.keys()].filter((id) => !shortlistIds.has(id) && markets.has(id)).slice(0, 8)
      .map((type_id) => ({ type_id }));
    this.metrics?.record('market_index_filter', filtering);
    this.index.importHistory(region_id);
    const pending = this.index.start(region_id, [...shortlist.slice(0, 8), ...relevant, ...shortlist.slice(8)], book.snapshot_id, filters);
    let entries = this.store.marketHistoryEntries(region_id, shortlist.map(({ type_id }) => type_id));
    if (!entries.length && shortlist.length) {
      await Promise.race([pending, sleep(1_200, null, { ref: false })]);
      entries = this.store.marketHistoryEntries(region_id, shortlist.map(({ type_id }) => type_id));
    }
    const indexed = new Map(entries.map((entry) => [entry.type_id, entry]));
    const indexedCoverage = new Map(this.store.marketHistoryCoverage(region_id).map((entry) => [entry.type_id, entry]));
    const coverage = this.index.status(region_id);
    const ranking = performance.now();
    const results = [];
    const watchlist = [];
    let usableHistory = 0;
    let staleHistory = 0;
    const routes = new Map();
    for (const entry of shortlist) {
      const { type_id } = entry;
      const history = this.index.history(indexed.get(type_id), history_days);
      if (!history || !history.median_daily_price_isk) {
        const known = indexedCoverage.get(type_id);
        reject(known?.expires > Date.now() ? 'no_reported_history' : 'missing_history');
        continue;
      }
      usableHistory++;
      if (history.freshness.stale) staleHistory++;
      if (filters) {
        const details = this.index.details(region_id, type_id);
        if (!details || details.stale) { reject('missing_category_metadata'); continue; }
        if (!filters(details)) { reject('category_or_market_group'); continue; }
      }
      if (history.days_with_activity < (min_days_with_activity ?? Math.min(3, history_days)) || history.average_daily_regional_volume < min_daily_volume
          || history.median_daily_volume < min_median_daily_volume) { reject('historical_liquidity'); continue; }
      if (max_price_volatility_percent !== undefined && (history.daily_price_volatility_percent == null
          || history.daily_price_volatility_percent > max_price_volatility_percent)) { reject('historical_volatility'); continue; }
      const projected = await this.market.eligibleOrders(entry.orders, venue.location_id, region_id, routes, venue.system_id);
      const bids = projected.orders.filter((row) => row.is_buy_order).sort(byPrice);
      const asks = projected.orders.filter((row) => !row.is_buy_order).sort((a, b) => byPrice(b, a));
      if (!bids.length || !asks.length) { reject('unverified_station_coverage'); continue; }
      const buy = marketTick(bids[0].price, 1);
      const sell = marketTick(asks[0].price, -1);
      if (!sell || buy >= sell || buy > max_unit_price || buy < min_unit_price) { reject('station_price'); continue; }
      const askDeviation = classifyPrice(sell, history.median_daily_price_isk);
      const bidDeviation = classifyPrice(buy, history.median_daily_price_isk);
      const flags = [];
      const unusualAsk = askDeviation > 40;
      const unusualBid = bidDeviation < -40;
      if (unusualAsk) flags.push('ask_far_above_historical_median');
      if (unusualBid) flags.push('bid_far_below_historical_median');
      if (history.anomalous_volume_days.length) flags.push('concentrated_trading_volume');
      if (history.freshness.stale) flags.push('stale_history');
      if (history.days_with_activity < Math.min(4, history_days)) flags.push('limited_days_with_activity');
      const volumeRatio = history.recent_to_baseline_volume_ratio;
      if (volumeRatio >= 1.25) flags.push('regional_volume_increasing');
      else if (volumeRatio !== null && volumeRatio <= .8) flags.push('regional_volume_declining');
      if (history.daily_price_change_3d_percent >= 10) flags.push('recent_execution_prices_rising');
      if (history.daily_price_change_3d_percent <= -10) flags.push('recent_execution_prices_falling');
      const askDepth = asks.reduce((units, order) => units + order.volume_remain, 0);
      if (asks.length <= 2 && askDepth < Math.max(10, history.median_daily_volume * .05)) flags.push('thin_local_ask_book');
      const latestAskGap = classifyPrice(sell, history.latest_daily_average_isk);
      const rising = !history.freshness.stale && history.days_with_activity >= 7 && history.daily_price_change_3d_percent >= 10
        && history.daily_price_change_7d_percent >= 15 && volumeRatio >= 1.25 && !history.anomalous_volume_days.length;
      if (rising) flags.push('possible_regional_demand_shift');
      if (rising && flags.includes('thin_local_ask_book')) flags.push('possible_local_supply_tightness');
      const signal = { latest_regional_print_gap_percent: latestAskGap,
        recent_prices_support_ask: latestAskGap !== null && Math.abs(latestAskGap) <= 15,
        evidence_strength: rising ? 'corroborating_regional_price_and_volume' : 'limited_regional_evidence',
        execution_price_change_1d_percent: history.daily_price_change_1d_percent,
        execution_price_change_3d_percent: history.daily_price_change_3d_percent,
        execution_price_change_7d_percent: history.daily_price_change_7d_percent,
        recent_to_baseline_volume_ratio: volumeRatio, local_ask_depth_units: askDepth };
      const example = { type_id, proposed_buy_isk: buy, proposed_sell_isk: sell,
        historical_median_isk: history.median_daily_price_isk, ask_deviation_percent: askDeviation, warnings: flags };
      const exceedsDeviation = max_history_deviation_percent !== undefined
        && Math.max(Math.abs(askDeviation), Math.abs(bidDeviation)) > max_history_deviation_percent;
      if (exceedsDeviation && !unusualAsk) {
        reject('historical_price_deviation', example); continue;
      }
      const currentExposure = exposure.get(type_id) ?? noExposure;
      const sizing = liquiditySizing(history, { participation: max_volume_participation, holdingDays: holding_period_days,
        observedSales: observedSales?.get(type_id),
        existing: currentExposure.inventory_units + currentExposure.open_buy_units + currentExposure.open_sell_units });
      const quantity = quantityWithin(buy, sell, sizing.liquidity_cap_quantity, itemBudget, rates);
      if (!quantity) {
        if (exceedsDeviation) reject('historical_price_deviation', example);
        else reject('capital_with_listing_fee');
        continue;
      }
      const scenarios = opportunityScenarios(buy, sell, quantity, history, rates, bids);
      const base = scenarios.base;
      const liquidity = fillEvidence(buy, history, bids, asks, quantity, scenarios.immediate_liquidation);
      if (volumeParticipation(quantity, sizing.estimated_regional_units_per_day, holding_period_days) > max_volume_participation) {
        flags.push('minimum_unit_above_participation_target');
      }
      flags.push(...liquidity.warnings);
      if (exceedsDeviation || base.net_roi < min_net_roi || base.net_profit_isk < min_net_profit_isk || base.net_profit_isk <= 0) {
        const reason = exceedsDeviation ? 'historical_price_deviation' : 'base_case_profitability';
        const evidence = { ...example, base_profit_isk: base.net_profit_isk,
          pessimistic_profit_isk: scenarios.pessimistic.net_profit_isk, optimistic_profit_isk: scenarios.optimistic.net_profit_isk };
        reject(reason, exceedsDeviation ? example : evidence);
        if (unusualAsk && scenarios.optimistic.net_profit_isk > 0) watchlist.push({ ...evidence, reason,
          quantity_assumed: quantity, base_net_roi: base.net_roi, latest_regional_daily_average_isk: history.latest_daily_average_isk,
          days_with_regional_activity: history.days_with_activity, median_daily_regional_volume: history.median_daily_volume,
          recent_regional_volume_change_percent: history.recent_volume_change_percent,
          largest_day_regional_volume_share: history.largest_day_volume_share,
          history_freshness: history.freshness, signal });
        continue;
      }
      const coverageWeight = Math.sqrt(history.days_with_activity / history_days) * (history.freshness.stale ? .6 : 1);
      const volatilityPenalty = 1 / (1 + (history.daily_price_volatility_percent ?? 25) / 100);
      const concentrationPenalty = 1 - (history.days_with_activity >= 4 ? history.largest_day_volume_share / 2 : .25);
      const deviationPenalty = 1 / (1 + Math.max(0, askDeviation - 20) / 100);
      const roiWeight = Math.min(1 + base.net_roi_on_committed_capital, 2);
      const profitPerSlot = isk(base.net_profit_isk / 2);
      const ranking_score = isk(profitPerSlot * coverageWeight * volatilityPenalty * concentrationPenalty * deviationPenalty
        * roiWeight * liquidity.acquisition_fill_penalty);
      results.push({ ...base, type_id, best_buy_isk: bids[0].price, best_sell_isk: asks[0].price, proposed_buy_isk: buy,
        proposed_sell_isk: sell, suggested_quantity: quantity, sizing_regional_units_per_day: sizing.estimated_regional_units_per_day,
        sizing: { ...sizing, final_quantity: quantity, binding_constraint: quantity < sizing.liquidity_cap_quantity ? 'capital_and_fees' : 'regional_liquidity',
          estimated_regional_participation: volumeParticipation(quantity, sizing.estimated_regional_units_per_day, holding_period_days) },
        validation_status: book.freshness.stale ? 'stale_discovery' : 'discovery_only',
        order_slots_for_plan: 2, base_profit_per_slot_isk: profitPerSlot,
        maximum_total_committed_isk: scenarios.optimistic.total_committed_isk, scenarios, ranking_score,
        ranking_components: { coverage_weight: coverageWeight, volatility_penalty: volatilityPenalty,
          concentration_penalty: concentrationPenalty, ask_deviation_penalty: deviationPenalty, capital_efficiency_weight: roiWeight,
          acquisition_fill_penalty: liquidity.acquisition_fill_penalty },
        fill_evidence: liquidity,
        ask_deviation_percent: askDeviation, acquisition_deviation_percent: bidDeviation, warnings: flags, signal,
        competing_buy_orders: bids.length, competing_sell_orders: asks.length,
        competing_buy_units_at_best: bids.filter(({ price }) => price === bids[0].price).reduce((sum, row) => sum + row.volume_remain, 0),
        competing_sell_units_at_best: asks.filter(({ price }) => price === asks[0].price).reduce((sum, row) => sum + row.volume_remain, 0),
        best_bid_minimum_quantity: bids[0].min_volume ?? 1, unresolved_ranged_buy_orders: projected.unresolved,
        average_daily_regional_volume: history.average_daily_regional_volume,
        daily_price_volatility_percent: history.daily_price_volatility_percent, history,
        history_freshness: history.freshness, existing_exposure: exposure.get(type_id) ?? noExposure,
        market_classification: this.index.details(region_id, type_id) ?? null });
    }
    results.sort((a, b) => b.ranking_score - a.ranking_score || a.type_id - b.type_id);
    watchlist.sort((a, b) => Number(a.history_freshness.stale) - Number(b.history_freshness.stale)
      || b.days_with_regional_activity - a.days_with_regional_activity
      || b.median_daily_regional_volume - a.median_daily_regional_volume || a.type_id - b.type_id);
    for (const item of watchlist.slice(0, 5)) {
      const key = `market-index:watch:${region_id}:${venue.location_id}:${item.type_id}`;
      const previous = this.store.getFresh(key, Date.now());
      const at = book.freshness.last_modified ?? book.freshness.fetched_at;
      if (!book.freshness.stale && book.snapshot_id && at && previous?.last_snapshot !== book.snapshot_id
          && (!previous || at > previous.latest)) {
        const observed = { first: previous?.first ?? at, latest: at, snapshots: (previous?.snapshots ?? 0) + 1,
          last_snapshot: book.snapshot_id, depth_delta_units: previous ? item.signal.local_ask_depth_units - previous.ask_depth_units : null,
          ask_depth_units: item.signal.local_ask_depth_units };
        this.store.set(key, observed, Date.now() + time.day);
        item.signal.persistence = observed;
      } else item.signal.persistence = previous ?? null;
    }
    this.store.prioritizeMarketHistory(region_id, results.slice(0, 30).map(({ type_id }) => type_id), 2);
    this.store.prioritizeMarketHistory(region_id, watchlist.slice(0, 10).map(({ type_id }) => type_id), 1);
    this.metrics?.record('market_index_ranking', ranking);
    this.lastRejections = rejection;
    const generation = randomUUID();
    const partial = !!(rejection.missing_history || rejection.missing_category_metadata || coverage.update?.running);
    const stale = book.freshness.stale || Date.parse(book.freshness.expires_at) <= Date.now();
    const page = { status: stale ? 'stale_snapshot' : partial ? 'enriching_index' : 'complete',
      venue, collection, wallet: balance.wallet, budget_isk: available, max_item_capital_isk: itemBudget, fees,
      market_freshness: { ...book.freshness, stale }, wallet_freshness: balance.freshness, assets_freshness: assets.freshness,
      corporation_deliveries: assets.corporation_deliveries, own_orders_freshness: reconciliation.freshness,
      total_price_shortlist: shortlist.length, candidates_examined: indexed.size, qualified_candidates: results.length,
      ranking_coverage: { price_qualified_products: shortlist.length, usable_history_products: usableHistory,
        fresh_usable_history_products: usableHistory - staleHistory, stale_usable_history_products: staleHistory,
        usable_history_fraction: shortlist.length ? usableHistory / shortlist.length : null,
        unknown_or_pending_history_products: rejection.missing_history ?? 0, no_usable_history_products: rejection.no_reported_history ?? 0,
        scope: 'Ranking covers evaluated candidates with usable history.' },
      rejection_counts: rejection, rejected_examples: examples, intelligence: coverage, snapshot_id: book.snapshot_id,
      watchlist_total: watchlist.length,
      ranking_generation: generation, ranked_at: iso(Date.now()), upstream_message: coverage.update?.last_error ?? null,
      note: 'Top-level profit fields use the base case. Each plan reserves the optimistic sell listing fee up front. Regional volume and prices guide comparisons and sizing. Execution and station volumes are unknown.' };
    let id;
    if ((candidate_offset + limit < results.length || watchlist_limit < watchlist.length) && (this.store.get('auth:epoch') ?? 0) === epoch) {
      id = generation;
      const expires = Date.now() + 15 * time.minute;
      this.store.saveCursor(cursorKey(id), { owner: scopeKey(account), epoch, page, rows: results, watchlist }, expires);
    }
    return this.render(page, results, candidate_offset, limit, id, watchlist, watchlist_limit);
  }
}
