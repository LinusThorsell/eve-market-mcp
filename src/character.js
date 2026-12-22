import { assetsScope, compatibilityDate, corporationAssetsScope, corporationRolesScope, queueScope, scope, skillsScope, standingsScope, time, UserError, version, walletScope } from './config.js';
import { inventoryBasis, orderHistoryOwner, reconcile, walletLabel } from './wallet.js';
import { reserveListingBasis } from './ledger.js';

const tradeSkills = new Map([
  [16622, 'Accounting'],
  [3446, 'Broker Relations'],
  [16597, 'Advanced Broker Relations'],
  [3443, 'Trade'], [3444, 'Retail'], [16596, 'Wholesale'], [18580, 'Tycoon'],
]);
const hubFactions = new Map([['60003760', 500001], ['60008494', 500003], ['60011866', 500004], ['60004588', 500002], ['60005686', 500002]]);

const isk = (value) => Number(value.toFixed(2));

export function tradingFees(skills, faction = 0, corporation = 0) {
  const active = new Map(skills.map((skill) => [skill.skill_id, skill.active_skill_level]));
  const accounting = active.get(16622) ?? 0;
  const broker = active.get(3446) ?? 0;
  const relist = active.get(16597) ?? 0;
  return {
    accounting_active_level: accounting,
    broker_relations_active_level: broker,
    advanced_broker_relations_active_level: relist,
    sales_tax_percent: 75 * (100 - 11 * accounting) / 1_000,
    npc_broker_fee_percent: Math.max(100, 300 - 30 * broker - 3 * faction - 2 * corporation) / 100,
    npc_faction_standing_used: faction,
    npc_corporation_standing_used: corporation,
    relist_discount_percent: 50 + 6 * relist,
  };
}

export function marketSlots(skills) {
  const active = new Map(skills.map((skill) => [skill.skill_id, skill.active_skill_level]));
  return 5 + (active.get(3443) ?? 0) * 4 + (active.get(3444) ?? 0) * 8
    + (active.get(16596) ?? 0) * 16 + (active.get(18580) ?? 0) * 32;
}

function rootLocation(asset, byId) {
  const visited = new Set([asset.item_id]);
  let current = asset;
  while (current.location_type === 'item') {
    const parent = byId.get(current.location_id);
    if (!parent) break;
    if (visited.has(parent.item_id)) return { location_id: null, location_type: 'unresolved' };
    visited.add(parent.item_id);
    current = parent;
  }
  return { location_id: current.location_id, location_type: current.location_type };
}

export function groupAssets(assets, typeId, locationId) {
  const byId = new Map(assets.map((asset) => [asset.item_id, asset]));
  const groups = new Map();
  for (const asset of assets) {
    if (typeId !== undefined && asset.type_id !== typeId) continue;
    const location = rootLocation(asset, byId);
    if (locationId !== undefined && location.location_id !== locationId) continue;
    const key = `${asset.type_id}:${location.location_type}:${location.location_id}`;
    let group = groups.get(key);
    if (!group) {
      group = { type_id: asset.type_id, ...location, total_quantity: 0, packaged_in_hangar: 0, singleton_quantity: 0, blueprint_copy_quantity: 0 };
      groups.set(key, group);
    }
    group.total_quantity += asset.quantity;
    if (asset.is_singleton) group.singleton_quantity += asset.quantity;
    if (asset.is_blueprint_copy) group.blueprint_copy_quantity += asset.quantity;
    if (!asset.is_singleton && !asset.is_blueprint_copy && location.location_id === asset.location_id) {
      if (asset.location_flag === 'Hangar') group.packaged_in_hangar += asset.quantity;
      if (asset.location_flag === 'CorpDeliveries') {
        group.packaged_in_corporation_deliveries = (group.packaged_in_corporation_deliveries ?? 0) + asset.quantity;
      }
    }
  }
  return [...groups.values()];
}

export const packagedTradingStock = (group) => group.packaged_in_hangar + (group.packaged_in_corporation_deliveries ?? 0);

function estimateProceeds(gross, taxPercent, brokerPercent) {
  const tax = gross * taxPercent / 100;
  const broker = brokerPercent === null ? null : Math.max(100, gross * brokerPercent / 100);
  return {
    gross_isk: isk(gross), sales_tax_isk: isk(tax),
    broker_fee_isk: broker === null ? null : isk(broker),
    net_isk: broker === null ? null : isk(gross - tax - broker),
  };
}

export function sellToBids(bids, quantity, tax) {
  let remaining = quantity;
  let gross = 0;
  const fills = [];
  for (const bid of bids) {
    const units = Math.min(remaining, bid.volume_remain);
    if (units <= 0 || units < Math.min(bid.min_volume ?? 1, bid.volume_remain)) continue;
    remaining -= units;
    gross += bid.price * units;
    fills.push({ order_id: bid.order_id, quantity: units, unit_price_isk: bid.price });
    if (remaining === 0) break;
  }
  return {
    quantity_covered: quantity - remaining, quantity_uncovered: remaining,
    gross_isk: isk(gross), sales_tax_isk: isk(gross * tax / 100), net_isk: isk(gross * (1 - tax / 100)),
    fills_at_best_bids: fills.slice(0, 10), total_bid_fills: fills.length,
  };
}

export class Character {
  constructor(esi, sso, market, universe, wallet) {
    this.esi = esi;
    this.sso = sso;
    this.market = market;
    this.universe = universe;
    this.wallet = wallet;
  }

  async list({ character_id, include_corporation_roles, include_roles }) {
    const characters = this.sso.characters();
    const result = {
      characters,
      default_corporation_wallet_division: this.wallet.defaultDivision ?? null,
      server: { version, revision: process.env.EVE_MCP_REVISION || null, esi_compatibility_date: compatibilityDate },
    };
    const selected = characters.find(({ id, active }) => character_id ? id === character_id : active);
    const includeRoles = include_corporation_roles ?? include_roles ?? selected?.scopes.includes(corporationRolesScope);
    if (!includeRoles) return result;
    if (!selected) throw new UserError('No saved EVE character matches this request. Run EVE login or select a saved character ID.');
    try {
      const { id } = this.sso.session(corporationRolesScope, selected.id);
      const entry = await this.esi.read(`/characters/${id}/roles/`, {}, {
        characterId: id, requiredScope: corporationRolesScope, fallback: time.hour,
      });
      selected.corporation_roles = this.esi.snapshot(entry, entry.body);
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      selected.corporation_roles = { data: null, freshness: null, error: error.message };
      return result;
    }
    try {
      selected.corporation_affiliation = await this.wallet.corporationAffiliation(selected.id);
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      selected.corporation_affiliation = { corporation_id: null, is_npc: null, freshness: null, error: error.message };
    }
    return result;
  }

  async fetchSkills(id) {
    const entry = await this.esi.read(`/characters/${id}/skills/`, {}, {
      characterId: id, requiredScope: skillsScope, fallback: time.hour,
    });
    if (!Array.isArray(entry.body?.skills)) throw new UserError('ESI did not return the expected skills list.');
    return this.esi.snapshot(entry, entry.body);
  }

  async skills({ trade_only = false, skill_id, character_id, limit = 30, offset = 0 }) {
    const { id, name, scopes } = this.sso.session(skillsScope, character_id);
    const { data, freshness } = await this.fetchSkills(id);
    const orders = scopes.includes(scope) ? await this.market.characterOrders({ id }, false) : null;
    const capacity = orders ? marketSlots(data.skills) : null;
    const matches = data.skills.filter((skill) => (skill_id === undefined || skill_id === skill.skill_id)
      && (!trade_only || tradeSkills.has(skill.skill_id))).sort((a, b) => a.skill_id - b.skill_id);
    const visible = matches.slice(offset, offset + limit);
    const { names, error } = await this.universe.itemNames(visible.map((row) => row.skill_id).filter((typeId) => !tradeSkills.has(typeId)));
    return {
      character: { id, name }, freshness, total_skill_points: data.total_sp, unallocated_skill_points: data.unallocated_sp ?? 0,
      fees_at_neutral_standings: orders ? tradingFees(data.skills) : null,
      market_order_slots: orders ? { used: orders.data.length, maximum: capacity,
        available: Math.max(0, capacity - orders.data.length), freshness: orders.freshness } : null,
      fee_note: orders ? 'Sales tax and relist discounts use active skills. The NPC broker rate shown uses zero faction and corporation standings. Upwell fees depend on the structure.' : null,
      total_matching_skills: matches.length,
      next_offset: offset + limit < matches.length ? offset + limit : null,
      name_lookup_error: error,
      skills: visible.map((skill) => ({ ...skill, name: tradeSkills.get(skill.skill_id) ?? names.get(skill.skill_id) ?? null })),
    };
  }

  fetchAssets(id) {
    return this.esi.array(`/characters/${id}/assets/`, {}, {
      characterId: id, requiredScope: assetsScope, fallback: time.hour, paginated: true, idField: 'item_id', maxPages: 40,
    });
  }

  async fetchTradingAssets(account, includeCorporationStock = false) {
    const personal = await this.fetchAssets(account.id);
    if (!account.corporation_id) return { ...personal, corporation_deliveries: null };
    try {
      this.sso.session(corporationAssetsScope, account.id);
      const corporate = await this.esi.array(`/corporations/${account.corporation_id}/assets/`, {}, {
        characterId: account.id, requiredScope: corporationAssetsScope, fallback: time.hour, paginated: true, idField: 'item_id', maxPages: 40,
      });
      const owned = new Set(personal.data.map(({ item_id }) => item_id));
      const deliveries = corporate.data.filter((asset) => asset.location_flag === 'CorpDeliveries' && !owned.has(asset.item_id));
      return { ...personal, data: personal.data.concat(deliveries), corporation_deliveries: { status: 'available', freshness: corporate.freshness },
        ...(includeCorporationStock && { corporateStock: corporate.data.filter((asset) =>
          asset.location_flag !== 'CorpDeliveries' && !owned.has(asset.item_id)) }) };
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      return { ...personal, corporation_deliveries: { status: 'unavailable', freshness: null, error: error.message } };
    }
  }

  async standings({ character_id, limit = 30, offset = 0, station, faction_id }) {
    const { id, name } = this.sso.session(standingsScope, character_id);
    const { data, freshness } = await this.esi.array(`/characters/${id}/standings/`, {}, {
      characterId: id, requiredScope: standingsScope, fallback: time.hour,
    });
    const rows = [...data].sort((a, b) => b.standing - a.standing || a.from_id - b.from_id);
    const location = station ? await this.universe.station(station) : null;
    const faction = location ? faction_id ?? location.faction_id ?? hubFactions.get(location.location_id) : faction_id;
    return {
      character: { id, name }, freshness, next_offset: offset + limit < rows.length ? offset + limit : null,
      standings: rows.slice(offset, offset + limit), station: location,
      station_inputs: location ? {
        faction_id: faction ?? null, corporation_id: location.corporation_id ?? null,
        faction_standing: faction ? (data.find((row) => row.from_type === 'faction' && row.from_id === faction)?.standing ?? 0) : null,
        corporation_standing: location.corporation_id ? (data.find((row) => row.from_type === 'npc_corp' && row.from_id === location.corporation_id)?.standing ?? 0) : null,
      } : null,
    };
  }

  async fees({ character_id, location_id, faction_standing, corporation_standing, broker_fee_percent }) {
    const account = this.sso.session(skillsScope, character_id);
    const npc = /^60\d{6}$/.test(location_id ?? '');
    const needsStandings = npc && broker_fee_percent === undefined && (faction_standing === undefined || corporation_standing === undefined)
      && account.scopes?.includes(standingsScope);
    const [{ data, freshness }, standing] = await Promise.all([this.fetchSkills(account.id),
      needsStandings ? this.standings({ character_id: account.id, station: location_id, limit: 1 }) : null]);
    const inputs = standing?.station_inputs;
    const fees = tradingFees(data.skills, faction_standing ?? inputs?.faction_standing ?? 0, corporation_standing ?? inputs?.corporation_standing ?? 0);
    return {
      ...fees, broker_percent: broker_fee_percent ?? (npc || !location_id ? fees.npc_broker_fee_percent : null),
      broker_basis: broker_fee_percent !== undefined ? 'Provided market-window rate' : inputs ? 'Raw standings when known, zero otherwise' : 'NPC estimate applies zero for omitted standings',
      location_id: location_id ?? null, freshness, standings_freshness: standing?.freshness ?? null,
    };
  }

  async skillQueue({ character_id, all_characters = false }) {
    const ids = all_characters ? this.sso.characters().filter((character) => character.scopes.includes(queueScope)).map(({ id }) => id) : [character_id];
    const queues = [];
    for (const id of ids) {
      const character = this.sso.session(queueScope, id);
      const { data, freshness } = await this.esi.array(`/characters/${character.id}/skillqueue/`, {}, {
        characterId: character.id, requiredScope: queueScope, fallback: 2 * time.minute,
      });
      queues.push({ character: { id: character.id, name: character.name }, freshness, queue: data });
    }
    return { queues };
  }

  retainedInventoryBasis(character, shared = false) {
    const records = character.corporation_id || character.scopes?.includes(walletScope) ? this.wallet.records(character) : null;
    const personal = shared ? this.wallet.personalRecords(character) : null;
    if (!records?.transactions.length && !personal?.transactions.length) return { lots: null, personal };
    const active = this.wallet.store.history(orderHistoryOwner(character), 'active_orders').sort((a, b) => b.at.localeCompare(a.at))[0];
    const fifo = reconcile(records.transactions, records.journal, new Date().toISOString(), personal);
    return { lots: reserveListingBasis(fifo.lots, active?.orders ?? []).rest, personal };
  }

  async assets({ type_id, location_id, character_id, wallet, wallet_division, include_personal_cost_basis = false,
    include_corporation_inventory = false, rank_by_reference_value = false, limit = 25, offset = 0 }) {
    const walletInput = { character_id, wallet, wallet_division };
    const character = this.wallet.usesCorporation(walletInput) ? await this.wallet.account(walletInput) : this.sso.session(assetsScope, character_id);
    this.sso.session(assetsScope, character.id);
    const { id, name } = character;
    const { data, freshness, corporation_deliveries, corporateStock } = await this.fetchTradingAssets(character, include_corporation_inventory);
    const groups = groupAssets(data, type_id, location_id);
    const { lots: basis, personal: personalRecords } = this.retainedInventoryBasis(character, include_personal_cost_basis);
    let priceFreshness = null;
    if ((rank_by_reference_value || basis?.size) && groups.length) {
      const prices = await this.esi.array('/markets/prices/', {}, { fallback: time.day });
      priceFreshness = prices.freshness;
      const byType = new Map(prices.data.filter((price) => price.average_price > 0)
        .map((price) => [price.type_id, price.average_price]));
      for (const group of groups) {
        const average = byType.get(group.type_id) ?? null;
        group.reference_unit_price_isk = average;
        group.reference_packaged_hangar_value_isk = average === null ? null : isk(group.packaged_in_hangar * average);
        group.reference_packaged_deliveries_value_isk = average === null ? null : isk((group.packaged_in_corporation_deliveries ?? 0) * average);
        group.reference_packaged_stock_value_isk = average === null ? null : isk(packagedTradingStock(group) * average);
      }
    }
    if (basis?.size) {
      const locationsByType = new Map();
      for (const group of groupAssets(data, type_id)) {
        if (packagedTradingStock(group)) locationsByType.set(group.type_id, (locationsByType.get(group.type_id) || 0) + 1);
      }
      for (const group of groups) {
        if (locationsByType.get(group.type_id) !== 1 || !packagedTradingStock(group)) continue;
        const cost = inventoryBasis(basis.get(group.type_id), packagedTradingStock(group));
        group.acquisition = cost;
        group.unrealized_on_matched_units_isk = cost.fifo_cost_isk === null || group.reference_unit_price_isk == null ? null
          : isk(cost.fifo_matched_quantity * group.reference_unit_price_isk - cost.fifo_cost_isk);
      }
    }
    groups.sort((a, b) => (rank_by_reference_value ? (b.reference_packaged_stock_value_isk ?? -1) - (a.reference_packaged_stock_value_isk ?? -1) : 0)
      || b.total_quantity - a.total_quantity || a.type_id - b.type_id || String(a.location_id).localeCompare(String(b.location_id)));
    const visible = groups.slice(offset, offset + limit);
    const corpGroups = corporateStock ? groupAssets(corporateStock, type_id, location_id)
      .sort((a, b) => a.type_id - b.type_id || String(a.location_id).localeCompare(String(b.location_id))) : [];
    const otherStock = corpGroups.slice(offset, offset + limit);
    const { names, error } = await this.universe.itemNames([...visible, ...otherStock].map((row) => row.type_id));
    return {
      character: { id, name }, freshness, reference_price_freshness: priceFreshness,
      holding_scope: corporation_deliveries?.status === 'available' ? 'Character personal inventory and corporation-wide Market Deliveries' : 'Character personal inventory',
      corporation_deliveries, cost_basis_wallet: walletLabel(character), includes_personal_wallet_basis: Boolean(personalRecords?.transactions.length),
      price_note: priceFreshness ? 'ESI average prices are indicative. Acquisition cost is estimated from retained market purchases and shown by location only when packaged stock is at a single location.' : null,
      total_matching_groups: groups.length, next_offset: offset + limit < groups.length ? offset + limit : null,
      name_lookup_error: error,
      inventory: visible.map((row) => ({ ...row, name: names.get(row.type_id) ?? null })),
      ...(include_corporation_inventory && { corporation_inventory: {
        status: corporateStock ? 'available' : corporation_deliveries?.status ?? 'not_selected',
        freshness: corporation_deliveries?.freshness ?? null, total_matching_groups: corpGroups.length,
        next_offset: offset + limit < corpGroups.length ? offset + limit : null,
        scope: 'Corporation-owned non-delivery inventory. Wallet division and acquisition basis are unverified.',
        inventory: otherStock.map(({ type_id, location_id, location_type, total_quantity, singleton_quantity }) => ({
          type_id, name: names.get(type_id) ?? null, location_id, location_type, total_quantity, singleton_quantity })),
      } }),
    };
  }

  async value({ type_id, location_id, region_id, quantity, character_id, wallet, wallet_division, faction_standing, corporation_standing,
    broker_fee_percent, include_personal_cost_basis = false }) {
    const walletInput = { character_id, wallet, wallet_division };
    const account = this.wallet.usesCorporation(walletInput) ? await this.wallet.account(walletInput) : this.sso.session(assetsScope, character_id);
    const { id, name } = account;
    this.sso.session(assetsScope, id);
    this.sso.session(skillsScope, id);
    const assets = await this.fetchTradingAssets(account);
    const allStacks = groupAssets(assets.data, type_id);
    const stacks = allStacks.filter((group) => group.location_id === location_id);
    const hangar = stacks.reduce((sum, group) => sum + group.packaged_in_hangar, 0);
    const deliveries = stacks.reduce((sum, group) => sum + (group.packaged_in_corporation_deliveries ?? 0), 0);
    const available = hangar + deliveries;
    const units = quantity ?? available;
    if (!available || units > available) {
      throw new UserError(`Your inventory snapshot shows ${available} packaged units of this type at this location.`,
        { code: 'INSUFFICIENT_INVENTORY', context: { type_id, location_id, available_quantity: available, requested_quantity: units } });
    }

    const details = await this.universe.itemType(type_id);
    if (!details.market_group_id) throw new UserError('CCP static data lists no regular market group for this item type.');
    const fees = await this.fees({ character_id: id, location_id, faction_standing, corporation_standing, broker_fee_percent });
    const { data, freshness } = await this.market.regionBook(type_id, region_id);
    const filtered = await this.market.eligibleOrders(data, location_id, region_id);
    const atLocation = filtered.orders;
    const own = atLocation.length ? await this.market.characterOrders(account, false) : null;
    const ownIds = own ? await this.market.ownOrderIds(account, own.data) : new Set();
    const competing = atLocation.filter((order) => !ownIds.has(order.order_id));
    const bids = competing.filter((order) => order.is_buy_order).sort((a, b) => b.price - a.price);
    const bestAsk = competing.reduce((price, order) => order.is_buy_order ? price : Math.min(price, order.price), Infinity);
    const broker = fees.broker_percent;
    const list = Number.isFinite(bestAsk) ? {
      quantity: units, reference_unit_price_isk: bestAsk, broker_fee_percent: broker,
      broker_fee_basis: broker === null ? 'Unknown venue rate' : fees.broker_basis,
      ...estimateProceeds(bestAsk * units, fees.sales_tax_percent, broker),
    } : null;
    const take = sellToBids(bids, units, fees.sales_tax_percent);
    const { lots } = this.retainedInventoryBasis(account, include_personal_cost_basis);
    const locations = new Set(allStacks.filter(packagedTradingStock).map((group) => group.location_id));
    const acquisition = locations.size === 1 && lots ? inventoryBasis(lots.get(type_id), units) : null;
    const covered = acquisition && take.quantity_covered ? inventoryBasis(lots.get(type_id), take.quantity_covered) : null;
    return {
      character: { id, name }, item_name: details.name, type_id, region_id, location_id,
      wallet: walletLabel(account), holding_scope: assets.corporation_deliveries?.status === 'available'
        ? 'Character personal hangar and corporation-wide Market Deliveries' : 'Character personal hangar',
      requested_quantity: units, packaged_units_in_hangar: hangar, packaged_units_in_corporation_deliveries: deliveries,
      corporation_deliveries: assets.corporation_deliveries,
      assets_freshness: assets.freshness, skills_freshness: fees.freshness, market_freshness: freshness,
      own_orders_freshness: own?.freshness ?? null, sales_tax_percent: fees.sales_tax_percent,
      acquisition, cost_basis_confidence: acquisition?.fifo_matched_quantity === units ? 'estimated'
        : acquisition?.fifo_matched_quantity ? 'partial' : 'unknown',
      sell_to_visible_bids: { ...take, acquisition: covered, estimated_profit_isk: covered?.fifo_matched_quantity === take.quantity_covered
        && covered.fifo_cost_isk !== null ? isk(take.net_isk - covered.fifo_cost_isk) : null },
      list_at_best_visible_ask: list ? { ...list, estimated_profit_isk: acquisition?.fifo_matched_quantity === units
        && acquisition.fifo_cost_isk !== null && list.net_isk !== null ? isk(list.net_isk - acquisition.fifo_cost_isk) : null } : null,
      unresolved_ranged_buy_orders: filtered.unresolved,
      coverage: 'Visible public orders covering the location. Estimates exclude your visible orders and private structure books. Listing proceeds assume every unit sells at the quoted price before any repricing or hauling costs.',
    };
  }
}
