import { corporationOrdersScope, scope, time, UserError } from './config.js';
import { historyStats, marketTick, relistFee } from './trade-math.js';
import { orderHistoryOwner, walletLabel } from './wallet.js';
import { RegionalSnapshots } from './regional-snapshots.js';

const forge = 10000002;
const regionalOrders = (regionId) => `/markets/${regionId}/orders/`;

function bestOrders(orders) {
  return {
    bids: orders.filter((order) => order.is_buy_order).sort((a, b) => b.price - a.price),
    asks: orders.filter((order) => !order.is_buy_order).sort((a, b) => a.price - b.price),
  };
}

function visibleOrder(order) {
  return {
    ...order,
    is_buy_order: Boolean(order.is_buy_order),
    volume_filled_or_removed: order.volume_total - order.volume_remain,
  };
}

export class Market {
  constructor(esi, sso, universe, store, scheduling) {
    this.esi = esi;
    this.sso = sso;
    this.universe = universe;
    this.store = store;
    this.indexes = new WeakMap();
    this.regional = store ? new RegionalSnapshots(store, (region, onProgress, plan) =>
      esi.array(regionalOrders(region), { order_type: 'all' }, {
        fallback: 5 * time.minute, paginated: true, maxPages: 650, background: true, regional: true, parallel: 4, onProgress, ...plan,
      }), scheduling) : null;
  }

  bulkCached(regionId) {
    return this.regional?.cached(regionId) ?? null;
  }

  bulkRegion(regionId) {
    return this.regional.read(regionId);
  }

  scanStatus(regionId = forge) {
    return this.regional.status(regionId);
  }

  async regionBook(typeId, regionId) {
    const cached = this.bulkCached(regionId) ?? await this.regional?.load(regionId, { freshOnly: true });
    if (cached && Date.parse(cached.freshness.expires_at) > Date.now()) {
      if (!this.indexes.has(cached.data)) {
        const index = new Map();
        for (const order of cached.data) {
          if (!index.has(order.type_id)) index.set(order.type_id, []);
          index.get(order.type_id).push(order);
        }
        this.indexes.set(cached.data, index);
      }
      return { ...cached, data: this.indexes.get(cached.data).get(typeId) ?? [] };
    }
    return this.itemBook(typeId, regionId);
  }

  itemBook(typeId, regionId) {
    return this.esi.array(regionalOrders(regionId), { order_type: 'all', type_id: typeId }, {
      fallback: 5 * time.minute, paginated: true,
    });
  }

  async eligibleOrders(data, location, region, routes = new Map(), targetSystem) {
    const local = data.filter((order) => order.location_id === location);
    const remote = data.filter((order) => order.is_buy_order && order.location_id !== location
      && (['region', 'solarsystem'].includes(order.range) || /^\d+$/.test(order.range || '')));
    if (!remote.length) return { orders: local, unresolved: 0, unresolved_orders: [] };

    let system = targetSystem ?? local.find((order) => order.system_id)?.system_id;
    if (!system && /^6\d{7}$/.test(location)) {
      let station;
      try {
        station = await this.universe.station(location);
      } catch (error) {
        if (!(error instanceof UserError)) throw error;
        return { orders: local, unresolved: remote.length, unresolved_orders: remote };
      }
      if (station.region_id !== region) throw new UserError('The selected station is in a different region.');
      system = station.system_id;
    }
    if (!system) return { orders: local, unresolved: remote.length, unresolved_orders: remote };
    const unresolved = [];
    const ranged = [];
    for (const order of remote) {
      if (order.range === 'region' || system === order.system_id) local.push(order);
      else if (order.range === 'solarsystem' && order.system_id) continue;
      else if (order.system_id && /^\d+$/.test(order.range)) {
        const pair = `${system}:${order.system_id}`;
        if (!routes.has(pair) && routes.size < 8) {
          routes.set(pair, Promise.resolve().then(() => this.universe.route(system, order.system_id)).then((result) => result.jumps).catch((error) => {
            if (!(error instanceof UserError)) throw error;
            return null;
          }));
        }
        const request = routes.get(pair);
        if (request == null) unresolved.push(order);
        else ranged.push({ order, request });
      } else unresolved.push(order);
    }
    await Promise.all(new Set(ranged.map(({ request }) => request)));
    for (const { order, request } of ranged) {
      const jumps = await request;
      if (jumps == null) unresolved.push(order);
      else if (jumps <= Number(order.range)) local.push(order);
    }
    return { orders: local, unresolved: unresolved.length, unresolved_orders: unresolved };
  }

  summarizeBook(orders, type_id, region_id, location_id, freshness, limit, unresolved = 0) {
    const { bids, asks } = bestOrders(orders);
    const spread = bids.length && asks.length ? asks[0].price - bids[0].price : null;
    return {
      type_id, region_id, location_id: location_id ?? null, freshness,
      coverage: 'Visible public orders. Private structure orders may be absent. Minimum volumes can affect fills.',
      scope: location_id ? 'Local sell orders and verified buy orders covering this location' : 'Orders across the entire region',
      unresolved_ranged_buy_orders: unresolved,
      buy_order_count: bids.length, sell_order_count: asks.length,
      gross_spread_isk: spread === null ? null : Number(spread.toFixed(2)),
      gross_spread_percent_of_best_bid: spread === null ? null : Number((100 * spread / bids[0].price).toFixed(2)),
      bids: bids.slice(0, limit), asks: asks.slice(0, limit),
    };
  }

  async book({ type_id, type_ids, region_id = forge, location_id, location_ids, limit = 5 }) {
    const routes = new Map();
    const books = [];
    const ids = [...new Set(type_ids || [type_id])];
    for (const id of ids) {
      const { data, freshness } = await this.regionBook(id, region_id);
      for (const location of new Set(location_ids || [location_id])) {
        const projected = location ? await this.eligibleOrders(data, location, region_id, routes) : { orders: data };
        books.push(this.summarizeBook(projected.orders, id, region_id, location, freshness, limit, projected.unresolved));
      }
    }
    const { names, error } = await this.universe.itemNames(ids);
    for (const book of books) book.item_name = names.get(book.type_id) ?? null;
    return type_ids || location_ids ? { books, name_lookup_error: error } : { ...books[0], name_lookup_error: error };
  }

  async history({ type_id, region_id = forge, days = 14 }) {
    const { data, freshness, cacheable } = await this.esi.array(`/markets/${region_id}/history/`, { type_id }, {
      fallback: time.day, history: true,
    });
    const today = new Date().toISOString().slice(0, 10);
    if (this.intelligence && cacheable !== false) {
      const retainedFrom = new Date(Date.parse(today) - 90 * time.day).toISOString().slice(0, 10);
      this.intelligence.record(region_id, type_id, { daily: data.filter(({ date }) => date >= retainedFrom && date < today), freshness });
    }
    const first = new Date(Date.parse(today) - days * time.day).toISOString().slice(0, 10);
    const daily = data.filter(({ date }) => date >= first && date < today)
      .sort((a, b) => b.date.localeCompare(a.date));
    const byDay = new Map(daily.map(({ date, volume }) => [date, volume]));
    const statistics = historyStats(daily, days);
    const volume = daily.reduce((total, row) => total + row.volume, 0);
    const estimatedIsk = daily.reduce((total, row) => total + row.average * row.volume, 0);
    return {
      type_id, region_id, freshness, period_start: first, period_end_exclusive: today,
      ...(cacheable === false && { cacheable: false }),
      days_requested: days, days_reported: daily.length, total_units: volume,
      units_per_reported_day: daily.length ? volume / daily.length : null,
      volume_weighted_price_isk: volume ? Number((estimatedIsk / volume).toFixed(2)) : null,
      ...statistics,
      coverage: 'Regional trade history across all locations. Missing dates are omitted.',
      daily: daily.map((row) => {
        const day = Date.parse(row.date);
        const firstWindowDay = day - 6 * time.day;
        let rolling = 0;
        if (firstWindowDay >= Date.parse(first)) {
          for (let cursor = firstWindowDay; cursor <= day; cursor += time.day) rolling += byDay.get(new Date(cursor).toISOString().slice(0, 10)) || 0;
        }
        return { ...row, rolling_7_day_volume: firstWindowDay >= Date.parse(first) ? rolling : null };
      }),
    };
  }

  async characterOrders(character, historical, { includeAllDivisions = false } = {}) {
    const suffix = historical ? 'history/' : '';
    const corporate = Boolean(character.corporation_id);
    const path = corporate ? `/corporations/${character.corporation_id}/orders/${suffix}` : `/characters/${character.id}/orders/${suffix}`;
    const requiredScope = corporate ? corporationOrdersScope : scope;
    const result = await this.esi.array(path, {}, {
      characterId: character.id, requiredScope, fallback: historical ? time.hour : 20 * time.minute,
      paginated: historical || corporate, maxPages: corporate ? 40 : undefined,
    });
    if (corporate) {
      const issued = result.data.filter((row) => String(row.issued_by) === character.id);
      if (includeAllDivisions) result.issued_in_corporation = issued;
      result.data = issued.filter((row) => row.wallet_division === character.wallet_division);
    }
    if (this.store) {
      const saved = this.sso.session(requiredScope, character.id);
      const owner = orderHistoryOwner({ ...character, clientId: saved.clientId });
      const kind = historical ? 'terminal_orders' : 'active_orders';
      const at = result.freshness.last_checked;
      const observed = corporate ? result.data : result.data.filter((row) => row.is_corporation !== true);
      if (historical) {
        const entries = observed.map((order) => [order.order_id, { ...order, first_observed_at: at }]);
        if (!this.store.hasAllHistory(owner, kind, entries)) this.store.transaction(() => {
          this.sso.session(requiredScope, character.id);
          this.store.retain(owner, kind, entries);
        });
      } else {
        const key = `private:order-observations:${owner}`;
        const sha = JSON.stringify(observed.map((row) => [row.order_id, row.price, row.volume_remain, row.issued]).sort());
        const isNew = () => {
          const previous = this.store.get(key);
          return (!previous || previous.at <= at) && previous?.sha !== sha;
        };
        if (isNew()) this.store.transaction(() => {
          this.sso.session(requiredScope, character.id);
          if (isNew()) {
            this.store.retain(owner, kind, [[at, { at, orders: observed }]]);
            this.store.set(key, { at, sha });
          }
        });
      }
    }
    return result;
  }

  async ownOrderIds(account, known) {
    const ids = new Set(known.map((order) => order.order_id));
    if (account.corporation_id) {
      const personal = await this.characterOrders({ id: account.id }, false);
      for (const order of personal.data) ids.add(order.order_id);
    }
    return ids;
  }

  async orders({ historical = false, type_id, limit = 25, offset = 0 }, character) {
    const { id, name } = character;
    const { data, freshness } = await this.characterOrders(character, historical);
    const matches = data.filter((order) => (character.corporation_id || order.is_corporation !== true)
      && (type_id === undefined || order.type_id === type_id))
      .sort((a, b) => b.issued.localeCompare(a.issued) || b.order_id.localeCompare(a.order_id));
    const named = await this.universe.withItemNames(matches.slice(offset, offset + limit).map(visibleOrder));
    return {
      character: { id, name }, wallet: walletLabel(character), historical, freshness, total_orders: matches.length,
      next_offset: offset + limit < matches.length ? offset + limit : null,
      orders: named.rows, name_lookup_error: named.error,
    };
  }

  async review(orderId, character, getFees, batch = {}) {
    const own = batch.own ?? await this.characterOrders(character, false);
    const order = own.data.find((row) => row.order_id === orderId && (character.corporation_id || row.is_corporation !== true));
    if (!order) throw new UserError('This ID does not appear in your active orders. Use eve_character_orders to find an active order.');
    const key = `${order.region_id}:${order.type_id}`;
    if (batch.books && !batch.books.has(key)) batch.books.set(key, Promise.resolve().then(() => this.regionBook(order.type_id, order.region_id)));
    const book = await (batch.books?.get(key) ?? this.regionBook(order.type_id, order.region_id));
    const ids = batch.ids ?? await this.ownOrderIds(character, own.data);
    const atLocation = book.data.filter((candidate) => candidate.location_id === order.location_id);
    const eligible = await this.eligibleOrders(book.data, order.location_id, order.region_id, batch.routes);
    const visible = atLocation.find(({ order_id }) => order_id === orderId);
    const quoteMatches = visible?.price === order.price && visible.is_buy_order === Boolean(order.is_buy_order);
    const sameSide = eligible.orders.filter((candidate) => !ids.has(candidate.order_id)
      && candidate.is_buy_order === Boolean(order.is_buy_order));
    const { bids, asks } = bestOrders(sameSide);
    const competitors = order.is_buy_order ? bids : asks;
    const best = competitors[0] ?? null;
    const better = competitors.filter((candidate) => order.is_buy_order ? candidate.price > order.price : candidate.price < order.price);
    const atPrice = competitors.filter((candidate) => candidate.price === order.price);
    let tip = 'The order is competitive by price among visible orders on the same side at this location.';
    if (!quoteMatches) tip = 'The regional book does not show the same order and price. Wait for the snapshots to align before acting.';
    else if (!best) tip = 'No other visible orders on this side at this location. Check regional history for trading volume.';
    else if (better.length) tip = 'Other visible orders have better prices. Compare the cost of modifying your order with the value of moving it sooner.';
    else if (best.price === order.price) tip = 'Other visible orders share your price. Price alone cannot establish execution priority.';
    const competitive = best ? marketTick(best.price, order.is_buy_order ? 1 : -1) : null;
    const shouldReprice = competitive !== null && (order.is_buy_order ? competitive > order.price : competitive < order.price);
    const crosses = shouldReprice && eligible.orders.some((row) => row.is_buy_order !== Boolean(order.is_buy_order)
      && !ids.has(row.order_id) && (order.is_buy_order ? competitive >= row.price : competitive <= row.price));
    if (quoteMatches && crosses) tip = 'The next competitive tick crosses a visible opposing order. Check the market window before pricing it as a resting order.';
    let fee = null;
    let feeError = null;
    if (getFees && ((quoteMatches && shouldReprice && !crosses) || batch.profitability)) {
      try {
        fee = await getFees(order.location_id, character.id);
      } catch (error) {
        if (!(error instanceof UserError)) throw error;
        feeError = error.message;
      }
    }
    const recommended = quoteMatches && shouldReprice && !crosses ? competitive : null;
    const estimatedFee = fee?.broker_percent == null || recommended === null ? null : relistFee(order, recommended, fee.broker_percent, fee.relist_discount_percent);
    const { names, error: nameError } = batch.names ?? await this.universe.itemNames([order.type_id]);
    const itemName = names.get(order.type_id) ?? null;
    return {
      order: { ...visibleOrder(order), item_name: itemName }, own_freshness: own.freshness, market_freshness: book.freshness,
      wallet: walletLabel(character),
      order_and_price_match_market: quoteMatches,
      best_competing_order: best ? { ...best, item_name: itemName } : null,
      same_price_competing_orders: atPrice.length,
      same_price_competing_units: atPrice.reduce((total, row) => total + row.volume_remain, 0),
      price_competitive: quoteMatches ? better.length === 0 : null,
      better_priced_orders: quoteMatches ? better.length : null,
      units_on_better_priced_orders: quoteMatches ? better.reduce((sum, candidate) => sum + candidate.volume_remain, 0) : null,
      next_competitive_price_isk: quoteMatches ? competitive : null,
      recommended_reprice_isk: recommended,
      additional_escrow_isk: order.is_buy_order && recommended !== null ? Math.max(0,
        Math.round((recommended * order.volume_remain - (order.escrow ?? order.price * order.volume_remain)) * 100) / 100) : null,
      best_opposing_price_isk: order.is_buy_order
        ? bestOrders(atLocation.filter((row) => !ids.has(row.order_id))).asks[0]?.price ?? null
        : bestOrders(eligible.orders.filter((row) => !ids.has(row.order_id))).bids[0]?.price ?? null,
      next_tick_crosses_visible_order: quoteMatches ? crosses : null,
      estimated_relisting_fee_isk: estimatedFee,
      fee_inputs: fee, fee_lookup_error: feeError, name_lookup_error: nameError,
      unresolved_ranged_buy_orders: eligible.unresolved,
      coverage: 'Visible same-side orders covering this location. Your visible active orders are excluded.',
      tip,
    };
  }
}
