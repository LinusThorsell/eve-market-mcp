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
    const committed = isk(plan.capital_required_isk + plan.sell_broker_fee_isk);
    return [name, { ...plan, sell_unit_price_isk: sell, assumption,
      confidence: name === 'optimistic' ? 'visible_ask_only' : history.freshness?.stale || history.days_with_activity < 4
        ? 'limited_regional_evidence' : 'regional_reference',
      future_listing_fee_isk: plan.sell_broker_fee_isk, total_committed_isk: committed,
      net_roi_on_committed_capital: plan.net_profit_isk / committed }];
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
  let high = maxUnits;
  while (low < high) {
    const quantity = Math.ceil((low + high) / 2);
    const plan = profitability({ ...rates, buy_price: buy, sell_price: sell, quantity });
    if (isk(plan.capital_required_isk + plan.sell_broker_fee_isk) <= budget) low = quantity;
    else high = quantity - 1;
  }
  return low;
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

  async render(page, rows, offset, limit, id) {
    const visible = rows.slice(offset, offset + limit);
    const watchlist = page.watchlist ?? [];
    const { names, error } = await this.universe.itemNames([...visible, ...watchlist].map(({ type_id }) => type_id));
    const next = offset + visible.length < rows.length ? offset + visible.length : null;
    return { ...page, name_lookup_error: error, next_candidate_offset: next,
      next_cursor: next === null || !id ? null : `${id}.${next}`,
      watchlist: watchlist.map((item) => ({ name: names.get(item.type_id) ?? null, ...item,
        history_freshness: { ...item.history_freshness,
          stale: item.history_freshness.stale || Date.parse(item.history_freshness.expires_at) <= Date.now() } })),
      items: visible.map((item) => ({ name: names.get(item.type_id) ?? null, ...item })) };
  }

  async continue(account, cursor, limit) {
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
    return this.render(page, rows, Number(offset), limit, id);
  }

  async scan({ character_id, wallet, wallet_division, station = 'Jita 4-4', region_id, budget, min_net_roi = .10,
    min_daily_volume = 10, min_median_daily_volume = 0, min_days_with_activity, min_unit_price = 0,
    max_unit_price = 5_000_000, min_net_profit_isk = 0, max_price_volatility_percent, max_history_deviation_percent,
    include_category_ids, exclude_category_ids, include_market_group_ids, exclude_market_group_ids, max_item_capital_isk,
    history_days = 14, exclude_existing_positions = true, limit = 25, candidate_offset = 0, cursor } = {}) {
    const account = await this.wallet.account({ character_id, wallet, wallet_division });
    this.wallet.sso.session(assetsScope, account.id);
    if (cursor) return this.continue(account, cursor, limit);
    if (min_unit_price > max_unit_price) throw new UserError('Minimum unit price must not exceed the maximum.');
    const epoch = this.store.get('auth:epoch') ?? 0;
    const venue = await this.universe.station(station);
    if (region_id && venue.region_id !== region_id) throw new UserError('The selected station is in a different region.');
    region_id = venue.region_id;
    const book = await this.market.bulkRegion(region_id);
    const collection = this.market.scanStatus(region_id);
    if (!book) return { status: collection.status === 'failed' ? 'regional_snapshot_failed' : 'loading_regional_snapshot',
      venue, collection, intelligence: this.index.status(region_id), items: [], watchlist: [], watchlist_total: 0,
      message: collection.last_error?.message ?? 'Collecting a complete regional snapshot.' };

    const [balance, reconciliation, assets, fees] = await Promise.all([
      this.wallet.accountBalance(account), this.market.characterOrders(account, false),
      this.character.fetchTradingAssets(account), this.character.fees({ character_id: account.id, location_id: venue.location_id }),
    ]);
    const available = Math.max(0, Math.min(balance.available_isk, budget ?? Infinity));
    const itemBudget = Math.min(available, max_item_capital_isk ?? Infinity);
    if (fees.broker_percent == null) throw new UserError('This market has no verified broker rate for automated scanning. Choose an NPC station.');
    const exposure = new Map();
    const position = (id) => {
      if (!exposure.has(id)) exposure.set(id, { ...noExposure });
      return exposure.get(id);
    };
    for (const asset of assets.data) position(asset.type_id).inventory_units += asset.quantity;
    const personalOrders = account.corporation_id ? (await this.market.characterOrders({ id: account.id }, false)).data : [];
    for (const order of [...reconciliation.data, ...personalOrders.filter((order) => order.is_corporation !== true)]) {
      position(order.type_id)[order.is_buy_order ? 'open_buy_units' : 'open_sell_units'] += order.volume_remain;
    }
    const own = new Set([...reconciliation.data, ...personalOrders].map(({ order_id }) => order_id));
    const rejection = {};
    const examples = [];
    const reject = (reason, example) => {
      rejection[reason] = (rejection[reason] ?? 0) + 1;
      if (example && examples.length < 10) examples.push({ ...example, reason });
    };
    const filtering = performance.now();
    const markets = new Map();
    for (const row of book.data) {
      if (own.has(row.order_id) || row.volume_remain <= 0) continue;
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
    const routes = new Map();
    for (const entry of shortlist) {
      const { type_id } = entry;
      const history = this.index.history(indexed.get(type_id), history_days);
      if (!history || !history.median_daily_price_isk) {
        const known = indexedCoverage.get(type_id);
        reject(known?.expires > Date.now() ? 'no_reported_history' : 'missing_history');
        continue;
      }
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
      if (unusualAsk) flags.push('ask_far_above_historical_median');
      if (history.anomalous_volume_days.length) flags.push('concentrated_trading_volume');
      if (history.freshness.stale) flags.push('stale_history');
      if (history.days_with_activity < Math.min(4, history_days)) flags.push('limited_days_with_activity');
      const example = { type_id, proposed_buy_isk: buy, proposed_sell_isk: sell,
        historical_median_isk: history.median_daily_price_isk, ask_deviation_percent: askDeviation, warnings: flags };
      const exceedsDeviation = max_history_deviation_percent !== undefined
        && Math.max(Math.abs(askDeviation), Math.abs(bidDeviation)) > max_history_deviation_percent;
      if (exceedsDeviation && !unusualAsk) {
        reject('historical_price_deviation', example); continue;
      }
      const sizingVolume = Math.min(history.average_daily_regional_volume, history.median_reported_day_volume
        * history.days_with_activity / history_days);
      const quantity = quantityWithin(buy, sell, Math.max(1, Math.floor(sizingVolume * .05)), itemBudget, rates);
      if (!quantity) {
        if (exceedsDeviation) reject('historical_price_deviation', example);
        else reject('capital_with_listing_fee');
        continue;
      }
      const scenarios = opportunityScenarios(buy, sell, quantity, history, rates, bids);
      const base = scenarios.base;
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
          history_freshness: history.freshness });
        continue;
      }
      const coverageWeight = Math.sqrt(history.days_with_activity / history_days) * (history.freshness.stale ? .6 : 1);
      const volatilityPenalty = 1 / (1 + (history.daily_price_volatility_percent ?? 25) / 100);
      const concentrationPenalty = 1 - (history.days_with_activity >= 4 ? history.largest_day_volume_share / 2 : .25);
      const deviationPenalty = 1 / (1 + Math.max(0, askDeviation - 20) / 100);
      const roiWeight = Math.min(1 + base.net_roi_on_committed_capital, 2);
      const profitPerSlot = isk(base.net_profit_isk / 2);
      const ranking_score = isk(profitPerSlot * coverageWeight * volatilityPenalty * concentrationPenalty * deviationPenalty * roiWeight);
      results.push({ ...base, type_id, best_buy_isk: bids[0].price, best_sell_isk: asks[0].price, proposed_buy_isk: buy,
        proposed_sell_isk: sell, suggested_quantity: quantity, sizing_regional_units_per_day: sizingVolume,
        order_slots_for_plan: 2, base_profit_per_slot_isk: profitPerSlot,
        maximum_total_committed_isk: scenarios.optimistic.total_committed_isk, scenarios, ranking_score,
        ranking_components: { coverage_weight: coverageWeight, volatility_penalty: volatilityPenalty,
          concentration_penalty: concentrationPenalty, ask_deviation_penalty: deviationPenalty, capital_efficiency_weight: roiWeight },
        ask_deviation_percent: askDeviation, acquisition_deviation_percent: bidDeviation, warnings: flags,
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
      rejection_counts: rejection, rejected_examples: examples, intelligence: coverage, snapshot_id: book.snapshot_id,
      watchlist: watchlist.slice(0, 5), watchlist_total: watchlist.length,
      ranking_generation: generation, ranked_at: iso(Date.now()), upstream_message: coverage.update?.last_error ?? null,
      note: 'Top-level profit fields use the base case. Each plan reserves the optimistic sell listing fee up front. Regional volume and prices guide comparisons and sizing. Execution and station volumes are unknown.' };
    let id;
    if (candidate_offset + limit < results.length && (this.store.get('auth:epoch') ?? 0) === epoch) {
      id = generation;
      const expires = Date.now() + 15 * time.minute;
      this.store.saveCursor(cursorKey(id), { owner: scopeKey(account), epoch, page, rows: results }, expires);
    }
    return this.render(page, results, candidate_offset, limit, id);
  }
}
