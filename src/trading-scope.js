import { z } from 'zod';
import { time, UserError } from './config.js';
import { reconcile, summarizeSales, oldestFirst } from './ledger.js';
import { orderEvidence } from './portfolio.js';
import { isk } from './trade-math.js';
import { orderHistoryOwner, sinceDate, walletLabel } from './wallet.js';

const positiveId = z.int().positive().max(2147483647);
const profileSchema = z.object({
  character_ids: z.array(z.union([positiveId, z.string().regex(/^[1-9]\d{0,18}$/)])).min(1).max(8).transform((ids) => [...new Set(ids.map(String))]),
  include_personal_wallet: z.boolean().default(true),
  corporation_wallet_divisions: z.array(z.int().min(1).max(7)).max(7).default([]).transform((ids) => [...new Set(ids)]),
  reference_station: z.union([z.string().trim().min(1).max(100), positiveId]).default('Jita'),
  shared_fifo: z.boolean().default(false),
  funding_type_ids: z.array(positiveId).max(100).default([]),
  excluded_type_ids: z.array(positiveId).max(100).default([]),
  journal_classifications: z.record(z.string().regex(/^[a-z_]+$/),
    z.enum(['external_contribution', 'internal_transfer', 'loot_or_nonmarket_acquisition', 'unrelated_personal_expenditure'])).default({}),
}).strict().refine((value) => value.include_personal_wallet || value.corporation_wallet_divisions.length > 0);

export function tradingProfiles(raw) {
  if (!raw) return {};
  try {
    return z.record(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/), profileSchema).parse(JSON.parse(raw));
  } catch {
    throw new UserError('EVE_TRADING_ACCOUNTS must contain named trading profiles with valid character IDs, wallet divisions and classification settings.');
  }
}

function sameExecution(a, b) {
  return ['type_id', 'date', 'location_id', 'quantity', 'unit_price', 'is_buy'].every((field) => String(a[field]) === String(b[field]));
}

export function reconcileScope(sources, profile, since) {
  const sourcesByTransaction = new Map();
  const authoritative = [...sources].sort((a, b) => Number(b.wallet.mode === 'corporation') - Number(a.wallet.mode === 'corporation'));
  for (const source of authoritative) {
    for (const row of source.transactions) {
      if (row.is_personal === false && source.wallet.mode === 'personal') continue;
      const id = String(row.transaction_id);
      const entry = sourcesByTransaction.get(id);
      if (!entry) sourcesByTransaction.set(id, { row, source });
      else if (!sameExecution(entry.row, row)) entry.conflict = true;
      else entry.duplicate = true;
    }
  }
  const tradesBySource = new Map(sources.map((source) => [source, []]));
  const conflicts = [];
  let duplicates = 0;
  const types = new Set(profile.funding_type_ids);
  const excludes = new Set(profile.excluded_type_ids);
  const classify = (row) => types.has(row.type_id) ? 'funding_market_activity_by_policy'
    : excludes.has(row.type_id) ? 'excluded_market_activity_by_policy' : row.is_buy ? 'trading_purchase' : 'trading_sale';
  for (const [id, entry] of sourcesByTransaction) {
    if (entry.conflict) { conflicts.push(id); continue; }
    if (entry.duplicate) duplicates++;
    if (!types.has(entry.row.type_id) && !excludes.has(entry.row.type_id)) tradesBySource.get(entry.source).push(entry.row);
  }
  const seenJournal = new Set();
  const models = authoritative.map((source) => ({ ...source, transactions: tradesBySource.get(source), journal: source.journal.filter((row) => {
    if (row.id == null) return true;
    const id = String(row.id);
    if (seenJournal.has(id)) return false;
    seenJournal.add(id);
    return true;
  }) }));
  const pools = models.length && profile.shared_fifo ? [models] : models.map((source) => [source]);
  const reconciled = pools.map(([first, ...others]) => reconcile(first.transactions, first.journal, since, null, {
    wallet: first.wallet, orders: first.orders, characterId: first.characterId, additionalSources: others,
  }));
  const sales = new Map(reconciled.flatMap((result) => result.sales.map((sale) => [sale.transaction_id, sale])));
  const recent = [...sourcesByTransaction.values()].filter(({ row, conflict }) => !conflict && row.date >= since)
    .map(({ row, source }) => {
      const sale = sales.get(String(row.transaction_id));
      const classification = classify(row);
      return { ...row, wallet: source.wallet, character_attribution: source.wallet.mode === 'personal' ? source.characterId : null,
        classification: classification === 'trading_sale' && sale?.matched_units === 0 ? 'unknown_origin_inventory_sale' : classification,
        cost_basis_confidence: sale?.cost_basis_confidence ?? null, realized: sale ?? null };
    }).sort(oldestFirst).reverse();
  const movements = [];
  const seen = new Set();
  for (const source of models) {
    for (const row of source.journal) {
      if (row.date < since || seen.has(String(row.id))) continue;
      // A shared reference or matching amount alone cannot establish an internal transfer.
      const label = Object.hasOwn(profile.journal_classifications, row.ref_type) ? profile.journal_classifications[row.ref_type] : null;
      if (!label && !/transfer|withdrawal|deposit|donation|cash/.test(row.ref_type)) continue;
      seen.add(String(row.id));
      movements.push({ id: String(row.id), date: row.date, amount_isk: row.amount ?? null, wallet: source.wallet,
        ref_type: row.ref_type, classification: label ?? 'unknown_wallet_movement', confidence: label ? 'user_policy' : 'unclassified' });
    }
  }
  const capital = movements.reduce((out, row) => {
    if (row.classification === 'external_contribution') out.explicit_external_contributions_isk += row.amount_isk ?? 0;
    else if (row.classification === 'unknown_wallet_movement') out.unclassified_movement_count++;
    return out;
  }, { explicit_external_contributions_isk: 0, unclassified_movement_count: 0 });
  capital.explicit_external_contributions_isk = isk(capital.explicit_external_contributions_isk);
  return { realized: sources.length ? summarizeSales([...sales.values()], conflicts.length > 0 || reconciled.some((result) => result.unallocated)) : null,
    recent, capital_movements: movements.sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id)), capital,
    fee_diagnostics_by_wallet: reconciled.flatMap(({ source_fees }) => source_fees), duplicates_deduplicated: duplicates,
    conflicting_transaction_ids: conflicts, shared_fifo: Boolean(profile.shared_fifo),
    provenance: profile.shared_fifo ? 'Selected wallets share FIFO by item. Ownership transfers are unverified, so mixed-wallet basis is estimated.'
      : 'Each wallet has its own FIFO pool. Transfers between pools do not establish acquisition cost.' };
}

export function profileCash(sources, allWalletsResolved, movements) {
  const ready = allWalletsResolved && sources.length > 0 && sources.every(({ balance_isk }) => Number.isFinite(balance_isk));
  const times = sources.map(({ coverage }) => {
    const freshness = coverage?.wallet_freshness;
    return Date.parse(freshness?.last_modified ?? freshness?.fetched_at ?? freshness?.last_checked);
  });
  const timed = times.every(Number.isFinite);
  const earliest = timed && times.length ? Math.min(...times) : null;
  const latest = timed && times.length ? Math.max(...times) : null;
  // A transfer can appear in the newer receiving balance while still
  // remaining in the older source balance. Keep the two balances visible.
  const overlap = earliest !== null && latest > earliest && movements.some((row) =>
    ['internal_transfer', 'unknown_wallet_movement'].includes(row.classification)
    && Date.parse(row.date) > earliest && Date.parse(row.date) <= latest);
  return { combined_available_cash_isk: ready && !overlap ? isk(sources.reduce((sum, { balance_isk }) => sum + balance_isk, 0)) : null,
    cash_aggregation: { status: !ready ? 'partial' : overlap ? 'unresolved_transfer_between_balance_snapshots' : 'observed_wallet_balances',
      balance_source_span_seconds: earliest === null ? null : (latest - earliest) / time.second,
      basis: 'Current balances of distinct wallets, observed independently. Spendable trading budget is scoped to the reference wallet.' } };
}

export class TradingScope {
  constructor(profiles, wallet, universe) {
    Object.assign(this, { profiles, wallet, universe });
  }

  profile(name) {
    const profile = Object.hasOwn(this.profiles, name) ? this.profiles[name] : null;
    if (!profile) throw new UserError('This trading account profile is not configured on the server.', { code: 'TRADING_ACCOUNT_NOT_FOUND' });
    return profile;
  }

  selectable(profile) {
    return profile.character_ids.flatMap((character_id) => [
      ...(profile.include_personal_wallet ? [{ character_id, wallet: 'personal' }] : []),
      ...profile.corporation_wallet_divisions.map((wallet_division) => ({ character_id, wallet: 'corporation', wallet_division })),
    ]);
  }

  async report({ trading_account, since, limit = 20, detail = 'summary', history_pages = 1 }) {
    const profile = this.profile(trading_account);
    const from = sinceDate(since);
    const warnings = [];
    const selected = this.selectable(profile);
    const grouped = new Map();
    for (let i = 0; i < selected.length; i += 4) {
      const batch = selected.slice(i, i + 4);
      const results = await Promise.allSettled(batch.map((input) => this.wallet.account(input)));
      for (const [idx, result] of results.entries()) {
        if (result.status === 'rejected') {
          warnings.push({ ...batch[idx], code: result.reason?.code ?? 'WALLET_UNAVAILABLE' });
          continue;
        }
        const account = result.value;
        const key = this.wallet.owner(account);
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push(account);
      }
    }
    const sources = [];
    for (const [owner, accounts] of grouped) {
      const status = (state) => state.status === 'fulfilled' ? 'available' : state.reason?.code ?? 'unavailable';
      const load = (account) => Promise.allSettled([this.wallet.accountBalance(account),
        this.wallet.syncTransactions(account, undefined, history_pages), this.wallet.syncJournal(account)]);
      let account = accounts[0];
      let dependencies = await load(account);
      for (const other of accounts.slice(1)) {
        if (dependencies.every((result) => result.status === 'fulfilled')) break;
        const attempt = await load(other);
        for (const [idx, result] of attempt.entries()) {
          if (dependencies[idx].status !== 'fulfilled' && result.status === 'fulfilled') dependencies[idx] = result;
        }
        if (attempt.some((result) => result.status === 'fulfilled')) account = other;
      }
      const [balance, transactions, journal] = dependencies;
      const records = this.wallet.records(account);
      const orderStore = this.wallet.store;
      const orders = accounts.flatMap((issuer) => {
        const key = orderHistoryOwner(issuer);
        return orderEvidence(orderStore.history(key, 'active_orders'), orderStore.history(key, 'terminal_orders'), []);
      });
      const wallet = walletLabel(account);
      if (!account.corporation_id) wallet.character_id = account.id;
      sources.push({ ...records, orders, characterId: account.id, wallet, owner,
        balance_isk: balance.value?.available_isk ?? null,
        coverage: { balance: status(balance), transactions: status(transactions), journal: status(journal),
          wallet_freshness: balance.value?.freshness ?? null, transactions_freshness: transactions.value?.freshness ?? null,
          journal_freshness: journal.value ?? null, retained_transactions: records.transactions.length } });
    }
    const ledger = reconcileScope(sources, profile, from);
    const cash = profileCash(sources, !warnings.length, ledger.capital_movements);
    if (cash.cash_aggregation.status === 'unresolved_transfer_between_balance_snapshots') {
      warnings.push({ code: 'CASH_SNAPSHOT_TRANSFER_OVERLAP' });
    }
    const { names, error } = await this.universe.itemNames(ledger.recent.slice(0, limit).map(({ type_id }) => type_id));
    return { trading_account, reference_station: profile.reference_station, since: from,
      wallets: sources.map(({ wallet, balance_isk, coverage }) => ({ wallet, balance_isk, coverage })),
      ...cash,
      realized: ledger.realized, capital: ledger.capital, provenance: ledger.provenance, shared_fifo: ledger.shared_fifo,
      duplicates_deduplicated: ledger.duplicates_deduplicated, conflicting_transaction_ids: ledger.conflicting_transaction_ids,
      fee_diagnostics_by_wallet: ledger.fee_diagnostics_by_wallet,
      transactions: ledger.recent.slice(0, limit).map((row) => ({
        transaction_id: row.transaction_id, type_id: row.type_id, item_name: names.get(row.type_id) ?? null,
        date: row.date, quantity: row.quantity, unit_price_isk: row.unit_price, wallet: row.wallet,
        character_attribution: row.character_attribution, classification: row.classification, cost_basis_confidence: row.cost_basis_confidence,
        ...(detail === 'full' && { source_record: row }),
        observed_transaction_tax_isk: row.realized?.observed_transaction_tax_isk ?? null,
      })), total_transactions: ledger.recent.length, capital_movements: ledger.capital_movements.slice(0, limit), name_lookup_error: error,
      partial: warnings.length > 0 || sources.some(({ coverage }) => [coverage.balance, coverage.transactions, coverage.journal].some((value) => value !== 'available')),
      warnings };
  }
}
