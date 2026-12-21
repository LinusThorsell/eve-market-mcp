import { corporationWalletScope, time, UserError, walletScope } from './config.js';

import { oldestFirst } from './ledger.js';

export { inventoryBasis, reconcile } from './ledger.js';

export function sinceDate(since, days = 1) {
  if (!since) return new Date(Date.now() - days * time.day).toISOString();
  const parsed = Date.parse(since);
  if (!Number.isFinite(parsed) || parsed > Date.now()) throw new UserError('Provide a past ISO date or timestamp.');
  return new Date(parsed).toISOString();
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
      const observed = new Date().toISOString();
      const entries = result.data.map((trade) => [String(trade.transaction_id), { ...trade, first_observed_at: observed }]);
      this.sso.session(options.requiredScope, character.id);
      const overlap = this.store.hasAllHistory(owner, 'transaction', entries) || this.store.transaction(() => {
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
    if (!fromId) this.recordSource(owner, 'transactions', freshness);
    return { freshness, next_from_id: cursor ?? null, source_window_exhausted: exhausted };
  }

  recordSource(owner, kind, freshness) {
    if (!freshness?.last_checked || !this.store.set) return;
    const key = `private:ledger-source:${owner}:${kind}`;
    if ((this.store.get(key)?.last_checked ?? '') >= freshness.last_checked) return;
    this.store.transaction(() => {
      if ((this.store.get(key)?.last_checked ?? '') < freshness.last_checked) this.store.set(key, freshness);
    });
  }

  async syncJournal(character) {
    const options = this.options(character, time.hour);
    const result = await this.esi.array(this.activityPath(character, 'journal'), {}, { ...options, paginated: true, idField: 'id', maxPages: 40 });
    const owner = this.owner(character);
    const observed = new Date().toISOString();
    const entries = result.data.map((entry) => [String(entry.id), { ...entry, id: String(entry.id), first_observed_at: observed }]);
    this.sso.session(options.requiredScope, character.id);
    if (!this.store.hasAllHistory(owner, 'journal', entries)) this.store.transaction(() => {
      this.sso.session(options.requiredScope, character.id);
      this.store.retain(owner, 'journal', entries);
    });
    this.recordSource(owner, 'journal', result.freshness);
    return result.freshness;
  }

  async list(kind, input) {
    const { since, type_id, ref_type, side, from_id, limit = 30, offset = 0 } = input;
    const from = since ? sinceDate(since) : null;
    const character = await this.account(input);
    const transaction = kind === 'transaction';
    const sync = transaction ? await this.syncTransactions(character, from_id, input.backfill_pages) : { freshness: await this.syncJournal(character) };
    const all = this.store.history(this.owner(character), kind)
      .filter((row) => !transaction || row.is_personal !== false).sort(oldestFirst).reverse();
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
    this.sso.session(character.corporation_id ? corporationWalletScope : walletScope, character.id);
    const owner = this.owner(character);
    return { transactions: this.store.history(owner, 'transaction'), journal: this.store.history(owner, 'journal') };
  }

  personalRecords(account) {
    if (!account.corporation_id || !account.scopes?.includes(walletScope)) return null;
    return this.records(this.sso.session(walletScope, account.id));
  }
}
