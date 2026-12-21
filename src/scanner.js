import { assetsScope, UserError } from './config.js';
import { marketTick, profitability } from './trade-math.js';

export class Scanner {
  constructor(market, character, wallet, universe) {
    Object.assign(this, { market, character, wallet, universe });
  }

  async scan({ character_id, wallet, wallet_division, station = 'Jita 4-4', region_id, budget, min_net_roi = 0.10,
    min_daily_volume = 10, max_unit_price = 5_000_000, history_days = 14, exclude_existing_positions = true,
    limit = 25, candidate_offset = 0 }) {
    const account = await this.wallet.account({ character_id, wallet, wallet_division });
    this.wallet.sso.session(assetsScope, account.id);
    const venue = await this.universe.station(station);
    if (region_id && venue.region_id !== region_id) throw new UserError('The selected station is in a different region.');
    const book = await this.market.bulkRegion(venue.region_id);
    const collection = this.market.scanStatus(venue.region_id);
    if (!book) return { status: collection.status === 'failed' ? 'regional_snapshot_failed' : 'loading_regional_snapshot',
      venue, collection, message: collection.last_error?.message ?? 'A paced regional snapshot is being collected. Check eve_market_scan_status for progress.' };

    const [balance, reconciliation, assets, fees] = await Promise.all([
      this.wallet.accountBalance(account), this.market.characterOrders(account, false),
      this.character.fetchTradingAssets(account), this.character.fees({ character_id: account.id, location_id: venue.location_id }),
    ]);
    const available = Math.min(balance.available_isk, budget ?? Infinity);
    if (fees.broker_percent === null) throw new UserError('This market has no verified broker rate for automated scanning. Choose an NPC station.');

    const exposure = new Map();
    const position = (id) => {
      if (!exposure.has(id)) exposure.set(id, { inventory_units: 0, open_buy_units: 0, open_sell_units: 0 });
      return exposure.get(id);
    };
    for (const asset of assets.data) position(asset.type_id).inventory_units += asset.quantity;
    for (const order of reconciliation.data) position(order.type_id)[order.is_buy_order ? 'open_buy_units' : 'open_sell_units'] += order.volume_remain;
    const own = await this.market.ownOrderIds(account, reconciliation.data);
    const markets = new Map();
    for (const row of book.data) {
      if (own.has(row.order_id) || row.volume_remain <= 0) continue;
      if (exclude_existing_positions && exposure.has(row.type_id)) continue;
      if (!row.is_buy_order && row.location_id !== venue.location_id) continue;
      if (row.is_buy_order && row.location_id !== venue.location_id && row.range === 'station') continue;
      if (!markets.has(row.type_id)) markets.set(row.type_id, { orders: [], bid: 0, unverifiedBid: Infinity, ask: Infinity });
      const market = markets.get(row.type_id);
      market.orders.push(row);
      if (row.is_buy_order && (row.location_id === venue.location_id || row.system_id === venue.system_id || row.range === 'region')) {
        market.bid = Math.max(row.price, market.bid);
      } else if (!row.is_buy_order) market.ask = Math.min(row.price, market.ask);
      else if (row.system_id && /^\d+$/.test(row.range ?? '')) market.unverifiedBid = Math.min(row.price, market.unverifiedBid);
    }

    const rates = { buy_broker_percent: fees.broker_percent, sell_broker_percent: fees.broker_percent,
      sales_tax_percent: fees.sales_tax_percent, buy_mode: 'listing', sell_mode: 'listing' };
    const shortlist = [];
    for (const [type_id, market] of markets) {
      const bid = market.bid || market.unverifiedBid;
      if (!Number.isFinite(bid) || !Number.isFinite(market.ask)) continue;
      const buy = marketTick(bid, 1);
      const sell = marketTick(market.ask, -1);
      const optimistic = sell * (1 - (rates.sales_tax_percent + rates.sell_broker_percent) / 100) / (buy * (1 + rates.buy_broker_percent / 100)) - 1;
      if (buy > max_unit_price || buy + 100 > available || optimistic < min_net_roi) continue;
      shortlist.push({ type_id, market, optimistic });
    }
    shortlist.sort((a, b) => b.optimistic - a.optimistic || a.type_id - b.type_id);

    const results = [];
    const routes = new Map();
    let examined = 0;
    let pause = null;
    const window = shortlist.slice(candidate_offset, candidate_offset + Math.min(limit + 5, 25));
    const screenStarted = performance.now();
    for (const candidate of window) {
      if (examined > 0 && performance.now() - screenStarted >= 4_000) break;
      const { type_id, market } = candidate;
      const projected = await this.market.eligibleOrders(market.orders, venue.location_id, venue.region_id, routes, venue.system_id);
      const bids = projected.orders.filter((row) => row.is_buy_order).sort((a, b) => b.price - a.price);
      const asks = projected.orders.filter((row) => !row.is_buy_order).sort((a, b) => a.price - b.price);
      if (!bids.length || !asks.length) { examined += 1; continue; }
      const buy = marketTick(bids[0].price, 1);
      const sell = marketTick(asks[0].price, -1);
      if (!sell || buy >= sell || buy > max_unit_price || buy + 100 > available) { examined += 1; continue; }
      let history;
      try {
        history = await this.market.history({ type_id, region_id: venue.region_id, days: history_days });
      } catch (error) {
        if (!(error instanceof UserError)) throw error;
        if (error.code === 'ESI_NOT_FOUND' || error.context?.http_status === 404) { examined += 1; continue; }
        pause = error.message;
        break;
      }
      examined += 1;
      if (history.average_daily_regional_volume < min_daily_volume) continue;
      const cap = Math.floor(Math.min((available - 100) / buy, available / (buy * (1 + fees.broker_percent / 100))));
      const quantity = Math.min(cap, Math.max(1, Math.floor(history.average_daily_regional_volume * .05)));
      if (quantity < 1) continue;
      const plan = profitability({ ...rates, buy_price: buy, sell_price: sell, quantity });
      if (plan.net_roi < min_net_roi) continue;
      results.push({ type_id, best_buy_isk: bids[0].price, best_sell_isk: asks[0].price,
        proposed_buy_isk: buy, proposed_sell_isk: sell, suggested_quantity: quantity,
        competing_buy_units_at_best: bids.filter((bid) => bid.price === bids[0].price).reduce((total, bid) => total + bid.volume_remain, 0),
        competing_sell_units_at_best: asks.filter((ask) => ask.price === asks[0].price).reduce((total, ask) => total + ask.volume_remain, 0),
        unresolved_ranged_buy_orders: projected.unresolved,
        average_daily_regional_volume: history.average_daily_regional_volume, daily_price_volatility_percent: history.daily_price_volatility_percent,
        existing_exposure: exposure.get(type_id) ?? { inventory_units: 0, open_buy_units: 0, open_sell_units: 0 },
        history_freshness: history.freshness, ...plan });
      if (results.length >= limit) break;
    }
    const { names, error: nameError } = await this.universe.itemNames(pause ? [] : results.map((item) => item.type_id));
    return {
      status: book.freshness.stale ? 'stale_snapshot' : pause || candidate_offset + examined < shortlist.length ? 'partial' : 'complete',
      venue, collection, wallet: balance.wallet, budget_isk: available, fees,
      market_freshness: book.freshness, wallet_freshness: balance.freshness, assets_freshness: assets.freshness,
      corporation_deliveries: assets.corporation_deliveries, name_lookup_error: nameError,
      own_orders_freshness: reconciliation.freshness,
      total_price_shortlist: shortlist.length, candidates_examined: examined,
      next_candidate_offset: candidate_offset + examined < shortlist.length ? candidate_offset + examined : null,
      upstream_message: pause, items: results.sort((a, b) => b.net_profit_isk - a.net_profit_isk)
        .map((item) => ({ name: names.get(item.type_id) ?? null, ...item })),
      note: 'Each plan has its own budget and assumes both orders fully fill. Suggested quantities use at most roughly 5% of regional daily volume, rounded up to one unit for thin markets. Regional volume and daily price variability are screening signals, not station-level forecasts.',
    };
  }
}
