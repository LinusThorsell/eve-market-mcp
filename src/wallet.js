import { corporationWalletScope, time, UserError, walletScope } from './config.js';

const feeTypes = new Set(['brokers_fee', 'transaction_tax', 'market_provider_tax']);
const cents = (isk) => Math.round(100 * isk);
const oldestFirst = (a, b) => Date.parse(a.date) - Date.parse(b.date)
  || String(a.transaction_id ?? a.id).length - String(b.transaction_id ?? b.id).length
  || String(a.transaction_id ?? a.id).localeCompare(String(b.transaction_id ?? b.id));

export function sinceDate(since, days = 1) {
  if (!since) return new Date(Date.now() - days * time.day).toISOString();
  const parsed = Date.parse(since);
  if (!Number.isFinite(parsed) || parsed > Date.now()) throw new UserError('Provide a past ISO date or timestamp.');
  return new Date(parsed).toISOString();
}

function walletFees(transactions, journal, since) {
  const linked = new Map();
  const tradeIds = new Set(transactions.flatMap((trade) => [trade.transaction_id, trade.journal_ref_id]).map(String));
  const period = { broker_fees_isk: 0, sales_taxes_isk: 0, provider_fees_isk: 0, net_escrow_movements_isk: 0, identified_relisting_fees_isk: 0 };
  for (const entry of journal) {
    const fee = feeTypes.has(entry.ref_type);
    if (fee && entry.context_id_type === 'market_transaction_id' && tradeIds.has(String(entry.context_id))) {
      const key = String(entry.context_id);
      linked.set(key, (linked.get(key) || 0) - cents(entry.amount ?? 0));
    }
    if (entry.date < since) continue;
    const amount = entry.amount ?? 0;
    if (entry.ref_type === 'brokers_fee') {
      period.broker_fees_isk -= amount;
      if (/\b(?:relist(?:ing|ed)?|modif(?:ied|ying|ication))\b/i.test(entry.description || '')) period.identified_relisting_fees_isk -= amount;
    }
    if (entry.ref_type === 'transaction_tax') period.sales_taxes_isk -= amount;
    if (entry.ref_type === 'market_provider_tax') period.provider_fees_isk -= amount;
    if (entry.ref_type === 'market_escrow') period.net_escrow_movements_isk += amount;
  }

  return { linked, period };
}

export function reconcile(transactions, journal, since, personalRecords) {
  const primary = transactions.filter((trade) => trade.is_personal !== false);
  const { linked, period } = walletFees(primary, journal, since);
  let trades = primary.map((trade) => ({ trade, feeLookup: linked, report: true }));
  if (personalRecords) {
    const primaryIds = new Set(primary.map((trade) => String(trade.transaction_id)));
    const personal = personalRecords.transactions.filter((trade) => trade.is_personal !== false && !primaryIds.has(String(trade.transaction_id)));
    const { linked: personalFees } = walletFees(personal, personalRecords.journal, since);
    trades = trades.concat(personal.map((trade) => ({ trade, feeLookup: personalFees, report: false })));
  }
  const byType = new Map();
  const sales = new Map();
  for (const { trade, feeLookup, report } of trades.sort((a, b) => oldestFirst(a.trade, b.trade))) {
    const { type_id, quantity, unit_price, is_buy } = trade;
    if (!Number.isSafeInteger(quantity) || quantity <= 0 || !Number.isFinite(unit_price)) continue;
    if (!byType.has(type_id)) byType.set(type_id, { lots: [], head: 0 });
    const pool = byType.get(type_id);
    // CCP journal contexts can reference either the transaction or its market journal row.
    const fee = (feeLookup.get(String(trade.transaction_id)) || 0)
      + (String(trade.transaction_id) === String(trade.journal_ref_id) ? 0 : (feeLookup.get(String(trade.journal_ref_id)) || 0));
    if (is_buy) {
      pool.lots.push({ quantity, cost: (cents(unit_price) * quantity + fee) / quantity });
      continue;
    }
    let remaining = quantity;
    let basis = 0;
    while (remaining && pool.head < pool.lots.length) {
      const lot = pool.lots[pool.head];
      const units = Math.min(remaining, lot.quantity);
      basis += units * lot.cost;
      lot.quantity -= units;
      remaining -= units;
      if (!lot.quantity) pool.head += 1;
    }
    if (!report || trade.date < since) continue;
    const matched = quantity - remaining;
    const rollup = sales.get(type_id) || { type_id, sold_units: 0, matched_units: 0, unmatched_units: 0, sales_proceeds_isk: 0, matched_acquisition_cost_isk: 0, matched_sales_fees_isk: 0, realized_profit_on_matched_units_isk: 0 };
    const matchedFees = fee * matched / quantity;
    rollup.sold_units += quantity;
    rollup.matched_units += matched;
    rollup.unmatched_units += remaining;
    rollup.sales_proceeds_isk += cents(unit_price) * quantity / 100;
    rollup.matched_acquisition_cost_isk += basis / 100;
    rollup.matched_sales_fees_isk += matchedFees / 100;
    rollup.realized_profit_on_matched_units_isk += (cents(unit_price) * matched - basis - matchedFees) / 100;
    sales.set(type_id, rollup);
  }
  const amounts = (row) => Object.fromEntries(Object.entries(row).map(([field, value]) => [field, field.endsWith('_isk') ? cents(value) / 100 : value]));
  return { products: [...sales.values()].map(amounts), lots: new Map([...byType].map(([id, pool]) => [id, pool.lots.slice(pool.head)])), fees: amounts(period) };
}

export function inventoryBasis(lots, quantity) {
  let units = 0;
  let basis = 0;
  for (const lot of lots || []) {
    const matched = Math.min(lot.quantity, quantity - units);
    units += matched;
    basis += lot.cost * matched;
    if (units === quantity) break;
  }
  return { fifo_matched_quantity: units, unknown_basis_quantity: quantity - units, fifo_cost_isk: units ? Math.round(basis) / 100 : null };
}

export function walletLabel(account) {
  return account.corporation_id ? {
    mode: 'corporation', corporation_id: account.corporation_id, division: account.wallet_division, attribution: 'Division-wide wallet activity',
  } : { mode: 'personal', attribution: 'Character wallet activity' };
}

export function orderHistoryOwner(account) {
  return account.corporation_id
    ? `${account.clientId}:corporation:${account.corporation_id}:${account.wallet_division}:issuer:${account.id}`
    : `${account.clientId}:${account.id}`;
}

export class Wallet {
  constructor(esi, sso, store, defaultDivision, universe) {
    this.esi = esi;
    this.sso = sso;
    this.store = store;
    this.defaultDivision = defaultDivision;
    this.universe = universe;
  }

  owner(character) {
    return character.corporation_id
      ? `${character.clientId}:corporation:${character.corporation_id}:${character.wallet_division}`
      : `${character.clientId}:${character.id}`;
  }

  usesCorporation(input) {
    if (input.wallet === 'personal' && input.wallet_division !== undefined) throw new UserError('Choose a corporation wallet to select a division.');
    return input.wallet === 'corporation' || (input.wallet !== 'personal' && (input.wallet_division !== undefined || this.defaultDivision !== undefined));
  }

  async corporationAffiliation(id) {
    const characterId = Number(id);
    if (!Number.isSafeInteger(characterId) || characterId <= 0) throw new UserError('Invalid EVE character ID for corporation lookup.');
    const entry = await this.esi.read('/characters/affiliation', {}, { post: [characterId], fallback: time.hour });
    const affiliation = Array.isArray(entry.body) ? entry.body.find((row) => row?.character_id === characterId) : null;
    const corporationId = affiliation?.corporation_id;
    if (!Number.isSafeInteger(corporationId) || corporationId <= 0) {
      throw new UserError('ESI did not return a corporation affiliation for this character.');
    }
    return {
      corporation_id: corporationId,
      is_npc: corporationId >= 1_000_000 && corporationId <= 1_999_999,
      freshness: this.esi.snapshot(entry, null).freshness,
    };
  }

  async account(input = {}) {
    const { character_id, wallet_division } = input;
    if (!this.usesCorporation(input)) return this.sso.session(walletScope, character_id);
    const division = wallet_division ?? this.defaultDivision;
    if (!division) throw new UserError('Choose a corporation wallet division from 1 to 7.');
    const character = this.sso.session(corporationWalletScope, character_id);
    const affiliation = await this.corporationAffiliation(character.id);
    if (affiliation.is_npc) {
      throw new UserError(`ESI lists this character in NPC corporation ${affiliation.corporation_id}. Check corporation_affiliation in eve_list_characters for the ID and its freshness.`);
    }
    return { ...character, corporation_id: affiliation.corporation_id, wallet_division: division };
  }

  async balance(input = {}) {
    const character = await this.account(input);
    return this.accountBalance(character);
  }

  options(character, fallback) {
    return { characterId: character.id, requiredScope: character.corporation_id ? corporationWalletScope : walletScope, fallback };
  }

  async accountBalance(character) {
    const path = character.corporation_id ? `/corporations/${character.corporation_id}/wallets/` : `/characters/${character.id}/wallet/`;
    const entry = await this.esi.read(path, {}, this.options(character, character.corporation_id ? 5 * time.minute : time.minute));
    const balance = character.corporation_id
      ? entry.body.find((row) => row.division === character.wallet_division)?.balance : entry.body;
    if (!Number.isFinite(balance)) throw new UserError('ESI did not return a balance for the selected wallet. Check division access.');
    return { character: { id: character.id, name: character.name }, wallet: walletLabel(character),
      available_isk: balance, freshness: this.esi.snapshot(entry, null).freshness };
  }

  activityPath(character, kind) {
    return character.corporation_id ? `/corporations/${character.corporation_id}/wallets/${character.wallet_division}/${kind}/`
      : `/characters/${character.id}/wallet/${kind}/`;
  }

  async syncTransactions(character, fromId, pages = 2) {
    const owner = this.owner(character);
    const options = this.options(character, time.hour);
    let cursor = fromId;
    let freshness;
    let exhausted = false;
    for (let page = 0; page < pages; page += 1) {
      const result = await this.esi.array(this.activityPath(character, 'transactions'), cursor ? { from_id: cursor } : {}, options);
      freshness ??= result.freshness;
      if (!result.data.length) {
        exhausted = true;
        cursor = undefined;
        break;
      }
      const entries = result.data.map((trade) => [String(trade.transaction_id), trade]);
      const overlap = await this.store.exclusive(() => {
        this.sso.session(options.requiredScope, character.id);
        const alreadyRetained = entries.some(([id]) => this.store.hasHistory(owner, 'transaction', id));
        this.store.retain(owner, 'transaction', entries);
        return alreadyRetained;
      });
      // The endpoint's cursor walks strictly backward, regardless of timestamp collisions.
      const oldest = entries.map(([id]) => id).reduce((a, b) => BigInt(a) < BigInt(b) ? a : b);
      if (cursor && BigInt(oldest) >= BigInt(cursor)) break;
      cursor = oldest;
      if (result.data.length < 2_500) {
        exhausted = true;
        cursor = undefined;
        break;
      }
      if (overlap && !fromId) break;
    }
    return { freshness, next_from_id: cursor ?? null, source_window_exhausted: exhausted };
  }

  async syncJournal(character) {
    const options = this.options(character, time.hour);
    const result = await this.esi.array(this.activityPath(character, 'journal'), {}, { ...options, paginated: true, idField: 'id', maxPages: 40 });
    await this.store.exclusive(() => {
      this.sso.session(options.requiredScope, character.id);
      this.store.retain(this.owner(character), 'journal', result.data.map((entry) => [String(entry.id), { ...entry, id: String(entry.id) }]));
    });
    return result.freshness;
  }

  async list(kind, input) {
    const { since, type_id, ref_type, side, from_id, limit = 30, offset = 0 } = input;
    const from = since ? sinceDate(since) : null;
    const character = await this.account(input);
    const transaction = kind === 'transaction';
    const sync = transaction ? await this.syncTransactions(character, from_id, input.backfill_pages) : { freshness: await this.syncJournal(character) };
    const all = this.store.history(this.owner(character), kind).sort(oldestFirst).reverse();
    const matches = all.filter((row) => (!from || row.date >= from) && (type_id === undefined || row.type_id === type_id)
      && (!ref_type || row.ref_type === ref_type) && (!side || row.is_buy === (side === 'buy'))
      && (!from_id || BigInt(row.transaction_id) < BigInt(from_id)));
    const visible = matches.slice(offset, offset + limit);
    const named = transaction ? await this.universe.withItemNames(visible) : null;
    return {
      character: { id: character.id, name: character.name }, wallet: walletLabel(character), ...sync, since: from,
      earliest_retained_at: all.at(-1)?.date ?? null, total_retained: all.length, total_matching: matches.length,
      next_offset: offset + limit < matches.length ? offset + limit : null,
      ...(transaction ? { transactions: named.rows, name_lookup_error: named.error } : { journal: visible }),
    };
  }

  records(character) {
    const owner = this.owner(character);
    return { transactions: this.store.history(owner, 'transaction'), journal: this.store.history(owner, 'journal') };
  }

  personalRecords(account) {
    if (!account.corporation_id || !account.scopes?.includes(walletScope)) return null;
    return this.records(this.sso.session(walletScope, account.id));
  }
}
