import { randomUUID } from 'node:crypto';
import { groupAssets, packagedTradingStock, sellToBids } from './character.js';
import { assetsScope, corporationWalletScope, scope, time, UserError, walletScope } from './config.js';
import { inventoryBasis, orderHistoryOwner, reconcile, sinceDate, walletLabel } from './wallet.js';
import { oldestFirst, reserveListingBasis, summarizeSales } from './ledger.js';
import { isk, profitability } from './trade-math.js';

const earliest = (rows) => rows.reduce((first, row) => !first || row.date < first ? row.date : first, null);
const latest = (rows) => rows.reduce((last, row) => !last || row.date > last ? row.date : last, null);
const marketValue = (rows) => isk(rows.reduce((total, row) => total + row.price * row.volume_remain, 0));
const amount = (plan) => plan?.estimated_unrealized_profit_isk ?? plan?.net_profit_isk ?? null;

function freshnessRange(values) {
  const available = values.filter(Boolean);
  if (!available.length) return null;
  const checks = available.map((value) => value.last_checked ?? value.fetched_at).filter(Boolean).sort();
  const expiry = available.map((value) => value.expires_at).filter(Boolean).sort()[0];
  return { sources: available.length, oldest_checked_at: checks[0] ?? null, last_checked: checks.at(-1) ?? null,
    expires_at: expiry ?? null, stale_sources: available.filter((value) => value.stale || Date.parse(value.expires_at) <= Date.now()).length };
}

export function tradingView(components, issues = [], unavailable = []) {
  const freshness = Object.fromEntries(Object.entries(components).map(([name, value]) => [name, value ?? null]));
  const times = Object.values(freshness).flatMap((value) =>
    [Date.parse(value?.last_checked ?? value?.fetched_at), Date.parse(value?.oldest_checked_at)]).filter(Number.isFinite);
  return { generation: randomUUID(), assembled_at: new Date().toISOString(),
    status: unavailable.length ? 'partial' : issues.some((entry) => entry.timing_may_differ) ? 'possibly_temporally_inconsistent'
      : issues.length ? 'insufficient_evidence' : 'no_known_inconsistency',
    source_check_span_seconds: times.length > 1 ? Math.round((Math.max(...times) - Math.min(...times)) / 1000) : null,
    freshness, issues, unavailable_components: unavailable,
    interpretation: 'Source checks are independent ESI snapshots. The local ledger was read together.' };
}

function basisGap(count, freshness, orderFreshness) {
  if (!count) return [];
  const orderAt = Date.parse(orderFreshness?.last_modified ?? orderFreshness?.last_checked);
  const tradesAt = Date.parse(freshness.transactions?.last_modified ?? freshness.transactions?.last_checked);
  return [{ code: 'SELL_ORDER_UNMATCHED_ACQUISITION', orders: count,
    timing_may_differ: Number.isFinite(orderAt) && Number.isFinite(tradesAt) && orderAt > tradesAt,
    recovery: 'Recheck transactions after ESI expiry and verify ownership before assigning cost.' }];
}

export function classifyReview(review, firstNoncompetitive, history, now = Date.now()) {
  const current = amount(review.profitability?.current);
  const repriced = amount(review.profitability?.repriced);
  const change = current !== null && repriced !== null ? isk(repriced - current) : null;
  const loss = current > 0 && change !== null ? isk(-100 * change / current) : null;
  const recent = firstNoncompetitive && now - Date.parse(firstNoncompetitive) < 6 * time.hour;
  let classification = 'insufficient_data';
  let reason = 'Current profitability or visible order alignment is unverified.';
  if (review.price_competitive !== null && current !== null) {
    if (current <= 0) [classification, reason] = ['review_exit', 'The current exit scenario has no positive estimated remaining profit.'];
    else if (repriced !== null && repriced <= 0) [classification, reason] = ['margin_at_risk', 'The next competitive tick and fee consume the estimated remaining profit.'];
    else if (review.price_competitive) [classification, reason] = ['competitive', 'No verified better-priced competitors. Same-price priority is uncertain.'];
    else if (loss >= 25 || recent || !firstNoncompetitive) {
      [classification, reason] = ['wait', loss >= 25 ? 'Repricing would consume at least 25% of current estimated profit.'
        : 'Noncompetitive status has not been observed for six hours or more.'];
    } else if (repriced > 0 && history?.average_daily_regional_volume > 0 && !history.freshness?.stale) {
      [classification, reason] = ['review_reprice', 'Better prices have persisted, regional trades are reported, and the next tick retains estimated margin.'];
    } else [classification, reason] = ['wait', 'Verified liquidity or a profitable resting reprice is unavailable.'];
  } else if (review.price_competitive === true) {
    [classification, reason] = ['competitive', 'No verified better-priced competitors. Remaining profit is unknown.'];
  }
  return { classification, reason, current_profit_isk: current, repriced_profit_isk: repriced, profit_change_isk: change,
    remaining_profit_lost_percent: loss, first_observed_noncompetitive_at: firstNoncompetitive ?? null,
    confidence: current === null ? 'limited' : 'scenario_estimate' };
}

function orderTimings(snapshots, ids) {
  const observations = new Map();
  for (const snapshot of snapshots) {
    for (const order of snapshot.orders) {
      if (!ids.has(order.order_id)) continue;
      const evidence = observations.get(order.order_id) ?? { first_seen_active_at: snapshot.at, earliest_observed_issue_at: order.issued ?? null };
      const prior = evidence.order;
      if (prior && (order.price !== prior.price || order.issued !== prior.issued)) evidence.last_observed_modification_at = snapshot.at;
      if (prior && order.volume_remain < prior.volume_remain) evidence.last_observed_quantity_reduction_at = snapshot.at;
      evidence.order = order;
      observations.set(order.order_id, evidence);
    }
  }
  const elapsed = (at) => at ? Math.max(0, Math.round((Date.now() - Date.parse(at)) / time.second)) : null;
  return new Map([...observations].map(([id, { order, ...data }]) => [id, {
    first_seen_active_at: data.first_seen_active_at, seconds_since_first_seen: elapsed(data.first_seen_active_at),
    earliest_observed_issue_at: data.earliest_observed_issue_at, original_placement_at: null,
    last_observed_modification_at: data.last_observed_modification_at ?? null,
    seconds_since_observed_modification: elapsed(data.last_observed_modification_at),
    last_observed_quantity_reduction_at: data.last_observed_quantity_reduction_at ?? null, last_attributed_fill_at: null,
  }]));
}

async function reviewPage(rows, review) {
  const started = performance.now();
  const results = [];
  let examined = 0;
  while (examined < rows.length && performance.now() - started < 8_000) {
    const batch = rows.slice(examined, examined + 4);
    results.push(...await Promise.all(batch.map(review)));
    examined += batch.length;
  }
  return { examined, results: results.filter(Boolean) };
}

export function walletReconciliation(balance, recorded, transactionSync, journalFreshness) {
  const journal = [...recorded.journal].sort(oldestFirst);
  const latestBalance = journal.findLast((entry) => Number.isFinite(entry.balance));
  const difference = latestBalance ? isk(balance.available_isk - latestBalance.balance) : null;
  const freshnessDiffers = (balance.freshness?.last_modified ?? balance.freshness?.fetched_at)
    !== (journalFreshness?.last_modified ?? journalFreshness?.fetched_at);
  return {
    wallet_balance_isk: balance.available_isk, latest_journal_balance_isk: latestBalance?.balance ?? null,
    difference_isk: difference, status: difference === null ? 'unavailable' : difference === 0 ? 'reconciled' : 'pending_reconciliation',
    possible_reason: difference === null ? 'journal_balance_unavailable' : difference === 0 ? null
      : freshnessDiffers ? 'different_source_freshness' : 'unexplained_balance_difference',
    missing_records_confirmed: false,
    latest_transaction_at: latest(recorded.transactions), latest_journal_at: latest(recorded.journal),
    latest_journal_balance_at: latestBalance?.date ?? null, latest_journal_balance_entry_id: latestBalance?.id ?? null,
    earliest_transaction_at: earliest(recorded.transactions), earliest_journal_at: earliest(recorded.journal),
    coverage: { retained_transactions: recorded.transactions.length, retained_journal_entries: recorded.journal.length,
      transaction_backfill_cursor: transactionSync.next_from_id, esi_transaction_window_exhausted: transactionSync.source_window_exhausted },
    freshness: { wallet: balance.freshness, transactions: transactionSync.freshness, journal: journalFreshness },
  };
}

export function orderEvidence(snapshots, history, active) {
  const seen = new Map();
  const evidence = [...history, ...active];
  for (const snapshot of [...snapshots].sort((a, b) => a.at.localeCompare(b.at))) {
    const ids = new Set(snapshot.orders.map((row) => row.order_id));
    for (const [id, order] of seen) {
      if (!ids.has(id)) {
        evidence.push({ ...order, first_missing_at: snapshot.at });
        seen.delete(id);
      }
    }
    for (const row of snapshot.orders) {
      const observed = seen.get(row.order_id);
      if (!observed || observed.issued !== row.issued || observed.price !== row.price || observed.volume_remain !== row.volume_remain) evidence.push(row);
      seen.set(row.order_id, row);
    }
  }
  return evidence;
}

export function listingEstimate(price, quantity, basis, tax, additionalFee = 0) {
  const proceeds = isk(price * quantity * (1 - tax / 100));
  const full = basis?.fifo_matched_quantity === quantity;
  const costs = additionalFee + (basis?.historical_listing_fees_remaining_isk ?? 0);
  return {
    asking_price_isk: price, gross_asking_value_isk: isk(price * quantity), expected_after_tax_proceeds_isk: proceeds,
    estimated_unrealized_profit_isk: full ? isk(proceeds - basis.fifo_cost_isk - costs) : null,
    break_even_sell_price_isk: full ? profitability({ buy_price: (basis.fifo_cost_isk + costs) / quantity,
      sell_price: price, quantity, buy_mode: 'immediate', sell_mode: 'immediate', sales_tax_percent: tax }).minimum_break_even_sell_tick_isk : null,
  };
}

function liquidationEstimate(liquidation, quantity, basis, sunkFees) {
  const cost = quantity && basis?.fifo_matched_quantity === quantity ? basis.fifo_cost_isk : null;
  const complete = liquidation?.quantity_covered === quantity;
  const profit = complete && cost != null ? isk(liquidation.net_isk - cost) : null;
  return { status: !liquidation ? 'unknown' : complete ? 'full' : 'partial', requested_quantity: quantity,
    quantity_covered: liquidation?.quantity_covered ?? null, quantity_uncovered: liquidation?.quantity_uncovered ?? null,
    proceeds_after_tax_isk: liquidation?.net_isk ?? null, sales_tax_isk: liquidation?.sales_tax_isk ?? null,
    acquisition_cost_isk: cost, sunk_held_order_fees_isk: sunkFees, incremental_listing_fees_isk: 0,
    profit_before_sunk_listing_fees_isk: profit, profit_after_known_sunk_listing_fees_isk: profit !== null && sunkFees !== null
      ? isk(profit - sunkFees) : null };
}

function tracedInventoryAge(lots, quantity) {
  let units = 0;
  let seconds = 0;
  let oldest = null;
  for (const lot of lots ?? []) {
    const use = Math.min(lot.quantity, quantity - units);
    if (use <= 0) break;
    const age = Math.max(0, (Date.now() - Date.parse(lot.date)) / time.second);
    if (!Number.isFinite(age)) continue;
    units += use;
    seconds += age * use;
    oldest = !oldest || lot.date < oldest ? lot.date : oldest;
  }
  return { traced_quantity: units, oldest_acquisition_at: oldest, average_seconds: units ? Math.round(seconds / units) : null };
}

export function orderChanges(snapshots, history, since) {
  const live = new Map();
  const disappearances = new Map();
  const changes = [];
  const reprices = [];
  const newlyObserved = [];
  let previouslyActive = new Set();
  let baseline = false;
  for (const snapshot of [...snapshots].sort((a, b) => a.at.localeCompare(b.at))) {
    const observed = new Set(snapshot.orders.map((order) => order.order_id));
    for (const order of snapshot.orders) {
      const previous = live.get(order.order_id);
      if (snapshot.at >= since && baseline && !previous) newlyObserved.push({
        order_id: order.order_id, type_id: order.type_id, observed_at: snapshot.at, quantity: order.volume_remain, is_buy_order: order.is_buy_order,
      });
      if (snapshot.at >= since && previous && previous.order.price !== order.price) reprices.push({
        order_id: order.order_id, type_id: order.type_id, observed_at: snapshot.at, previous_price_isk: previous.order.price, price_isk: order.price,
      });
      if (snapshot.at >= since && previous && order.volume_remain < previous.order.volume_remain) {
        changes.push({ order_id: order.order_id, type_id: order.type_id, previous_observation: previous.at,
          observed_at: snapshot.at, quantity_reduction: previous.order.volume_remain - order.volume_remain });
      }
      live.set(order.order_id, { at: snapshot.at, order });
      disappearances.delete(order.order_id);
    }
    for (const id of previouslyActive) {
      if (!observed.has(id) && !disappearances.has(id)) disappearances.set(id, snapshot.at);
    }
    previouslyActive = observed;
    baseline = true;
  }
  const terminal = history.filter((order) => order.first_observed_at >= since).map((order) => ({
    order_id: order.order_id, type_id: order.type_id, state: order.state,
    quantity_remaining: order.volume_remain, quantity_removed_or_filled: order.volume_total - order.volume_remain,
    last_seen_active_at: live.get(order.order_id)?.at ?? null, first_observed_at: order.first_observed_at,
  }));
  const finished = new Set(history.map((order) => order.order_id));
  const pending = [...disappearances].filter(([id, at]) => at >= since && !finished.has(id))
    .map(([order_id, first_missing_at]) => ({ order_id, first_missing_at, type_id: live.get(order_id).order.type_id }));
  return {
    observed_quantity_reductions: changes.reverse().slice(0, 40), total_quantity_reductions: changes.length,
    first_observed_terminal_orders: terminal.sort((a, b) => b.first_observed_at.localeCompare(a.first_observed_at)).slice(0, 40),
    terminal_state_counts: terminal.reduce((counts, row) => ({ ...counts, [row.state]: (counts[row.state] || 0) + 1 }), {}),
    disappeared_pending_history: pending.slice(0, 40), pending_count: pending.length,
    observed_reprices: reprices.reverse().slice(0, 40),
    newly_observed_listings: newlyObserved.reverse().slice(0, 40),
    note: 'Order changes are timed by local observations. Terminal orders first seen during the period may have ended earlier. Wallet transactions lack order IDs, so individual executions are not assigned to a specific order.',
  };
}

export class Portfolio {
  constructor(wallet, market, character, universe) {
    Object.assign(this, { wallet, market, character, universe });
  }

  ledger(account, from, active, includePersonal) {
    const owner = orderHistoryOwner(account);
    const store = this.wallet.store;
    const load = () => {
      const personal = account.corporation_id ? this.wallet.personalRecords(account) : null;
      const personalOwner = orderHistoryOwner({ id: account.id, clientId: account.clientId });
      const source = this.wallet.owner?.(account);
      return { recorded: this.wallet.records(account), snapshots: store.history(owner, 'active_orders'), terminal: store.history(owner, 'terminal_orders'),
        personal, personalSnapshots: personal ? store.history(personalOwner, 'active_orders') : [],
        personalTerminal: personal ? store.history(personalOwner, 'terminal_orders') : [],
        freshness: { transactions: source && store.get?.(`private:ledger-source:${source}:transactions`),
          journal: source && store.get?.(`private:ledger-source:${source}:journal`) } };
    };
    const { recorded, snapshots, terminal, personal: retainedPersonal, personalSnapshots, personalTerminal, freshness } =
      store.readSnapshot ? store.readSnapshot(load) : load();
    const personal = includePersonal ? retainedPersonal : null;
    const personalOrders = personal ? orderEvidence(personalSnapshots, personalTerminal, []) : [];
    const fifo = reconcile(recorded.transactions, recorded.journal, from, personal, {
      wallet: walletLabel(account), characterId: account.id, orders: orderEvidence(snapshots, terminal, active), personalOrders,
    });
    const reservations = reserveListingBasis(fifo.lots, active);
    for (const [id, basis] of reservations.byOrder) {
      basis.historical_listing_fees_remaining_isk = fifo.order_fee_balance.get(String(id)) ?? null;
    }
    const candidates = new Map();
    if (retainedPersonal?.transactions.length && !includePersonal) {
      const held = reconcile(retainedPersonal.transactions, retainedPersonal.journal, from, null).lots;
      const newest = personalSnapshots.sort((a, b) => a.at.localeCompare(b.at)).at(-1)?.orders ?? [];
      const remaining = reserveListingBasis(held, newest).rest;
      const missing = active.filter((order) => !order.is_buy_order && !reservations.byOrder.get(order.order_id)?.fifo_matched_quantity);
      const counts = new Map();
      for (const { type_id } of missing) counts.set(type_id, (counts.get(type_id) ?? 0) + 1);
      for (const order of missing) {
        if (counts.get(order.type_id) !== 1) continue;
        const sameSource = (remaining.get(order.type_id) ?? []).filter((row) => row.quantity === order.volume_remain
          && row.location_id != null && String(row.location_id) === String(order.location_id) && row.date <= order.issued);
        if (sameSource.length === 1) {
          const [lot] = sameSource;
          candidates.set(order.order_id, { confidence: 'possible_only', transaction_id: lot.transaction_id,
            quantity: lot.quantity, purchase_at: lot.date, capital_isk: isk(lot.cost * lot.quantity / 100),
            reason: 'One unmatched personal lot agrees on station, quantity and time. A transfer has not been established.' });
        }
      }
    }
    return { recorded, fifo, personal, snapshots, terminal, candidates, freshness, ...reservations };
  }

  async syncPersonal(account, required) {
    if (!account.corporation_id || !required) return null;
    try {
      const personal = await this.wallet.account({ wallet: 'personal', character_id: account.id });
      const sync = await this.wallet.syncTransactions(personal, undefined, 1);
      const journal = await this.wallet.syncJournal(personal);
      return { status: 'available', transactions_freshness: sync.freshness, journal_freshness: journal };
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      return { status: this.wallet.personalRecords(account)?.transactions.length ? 'retained_only' : 'unavailable', error: error.message };
    }
  }

  async marketDepth({ type_id, location_id, region_id, quantity, alternativeQuantities }, context) {
    if (!location_id || !region_id || !quantity || !context.own) return { status: 'unavailable', error: context.error ?? null };
    const key = `${region_id}:${type_id}`;
    if (!context.books.has(key)) context.books.set(key, Promise.resolve().then(() => this.market.regionBook(type_id, region_id)));
    try {
      const book = await context.books.get(key);
      const eligible = await this.market.eligibleOrders(book.data, location_id, region_id, context.routes);
      const bids = eligible.orders.filter((row) => row.is_buy_order && !context.own.has(row.order_id)).sort((a, b) => b.price - a.price);
      const asks = eligible.orders.filter((row) => !row.is_buy_order && !context.own.has(row.order_id)).sort((a, b) => a.price - b.price);
      return { status: 'available', best_bid_isk: bids[0]?.price ?? null, best_ask_isk: asks[0]?.price ?? null,
        immediate_liquidation: context.tax == null ? null : sellToBids(bids, quantity, context.tax),
        ...(alternativeQuantities && { alternative_liquidations: Object.fromEntries(Object.entries(alternativeQuantities)
          .map(([name, qty]) => [name, qty && context.tax != null ? sellToBids(bids, qty, context.tax) : null])) }),
        unresolved_ranged_buy_orders: eligible.unresolved, freshness: book.freshness };
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      return { status: 'unavailable', error_code: error.code, error: error.message };
    }
  }

  async quoteContext(account, orders, location_id) {
    const context = { tax: null, broker: null, books: new Map(), routes: new Map() };
    const [own, fees] = await Promise.allSettled([this.market.ownOrderIds(account, orders),
      this.character.fees({ character_id: account.id, location_id })]);
    if (own.status === 'fulfilled') context.own = own.value;
    for (const result of [own, fees]) {
      if (result.status === 'fulfilled') continue;
      if (!(result.reason instanceof UserError)) throw result.reason;
      context.error ??= result.reason.message;
    }
    if (!context.error) {
      context.tax = fees.value.sales_tax_percent;
      context.broker = fees.value.broker_percent;
    }
    return context;
  }

  async reviewOrders({ only_noncompetitive = false, include_profitability = true, include_market_history = false, include_personal_cost_basis = false,
    limit = 25, offset = 0, broker_fee_percent, order_id, ...input }) {
    const account = this.wallet.usesCorporation(input) ? await this.wallet.account(input)
      : this.wallet.sso.session(scope, input.character_id);
    const own = await this.market.characterOrders(account, false);
    const active = own.data.filter((row) => account.corporation_id || row.is_corporation !== true)
      .sort((a, b) => String(a.order_id).length - String(b.order_id).length || String(a.order_id).localeCompare(String(b.order_id)));
    const page = order_id ? active.filter((row) => row.order_id === order_id) : active.slice(offset, offset + limit);
    if (order_id && !page.length) throw new UserError('This ID does not appear in your active orders. Use eve_character_orders to find an active order.');
    const epoch = this.wallet.store.get?.('auth:epoch') ?? 0;
    const owner = orderHistoryOwner(account);
    const [ids, names] = await Promise.all([this.market.ownOrderIds(account, own.data),
      this.universe.itemNames(page.map(({ type_id }) => type_id))]);
    const context = { own, ids, names, books: new Map(), routes: new Map(), profitability: include_profitability };
    const fees = new Map();
    const histories = new Map();
    const getFees = (location_id) => {
      if (!fees.has(location_id)) fees.set(location_id, this.character.fees({ character_id: account.id, location_id, broker_fee_percent }));
      return fees.get(location_id);
    };
    const ledger = include_profitability && (account.corporation_id || account.scopes?.includes(walletScope))
      ? this.ledger(account, sinceDate(), active, include_personal_cost_basis) : null;
    const snapshots = [...(ledger?.snapshots ?? this.wallet.store.history(owner, 'active_orders'))].sort((a, b) => a.at.localeCompare(b.at));
    const timings = orderTimings(snapshots, new Set(page.map(({ order_id: id }) => id)));
    const { examined, results } = await reviewPage(page, async (order) => {
      let review;
      try {
        review = await this.market.review(order.order_id, account, getFees, context);
      } catch (error) {
        if (!(error instanceof UserError)) throw error;
        return { order: { ...order, item_name: names.names.get(order.type_id) ?? null },
          error_code: error.code, error: error.message, retry_at: error.retryAt ? new Date(error.retryAt).toISOString() : null };
      }
      const checked = review.market_freshness?.last_checked ?? review.market_freshness?.fetched_at;
      const observation = typeof review.price_competitive === 'boolean' && checked
        ? this.wallet.store.observeOrderCompetition?.(owner, { competitive: review.price_competitive, checked_at: checked,
          order_id: order.order_id, type_id: order.type_id, quantity: order.volume_remain, price: order.price,
          units_ahead: review.units_on_better_priced_orders, competitor_price_isk: review.best_competing_order?.price ?? null,
          wallet: walletLabel(account), character_id: account.id }, epoch) : null;
      if (only_noncompetitive && review.price_competitive === true) return null;
      if (include_profitability && review.fee_inputs) {
        const { sales_tax_percent: tax, broker_percent: broker } = review.fee_inputs;
        const next = review.recommended_reprice_isk;
        const acquisition = ledger?.byOrder.get(order.order_id);
        const quantity = order.volume_remain;
        if (!order.is_buy_order) {
          review.acquisition = acquisition ?? null;
          review.candidate_attribution = ledger?.candidates.get(order.order_id) ?? null;
          review.profitability = {
            current: listingEstimate(order.price, quantity, acquisition, tax),
            repriced: next !== null && review.estimated_relisting_fee_isk !== null
              ? listingEstimate(next, quantity, acquisition, tax, review.estimated_relisting_fee_isk) : null,
          };
        } else if (broker !== null && review.best_opposing_price_isk > 0) {
          const estimate = (buy_price, other_cost_isk) => profitability({ buy_price, sell_price: review.best_opposing_price_isk, quantity,
            buy_mode: 'immediate', sell_mode: 'listing', sales_tax_percent: tax, sell_broker_percent: broker, other_cost_isk });
          review.profitability = { assumption: 'Both sides fill at the order price and the current best visible ask; original buy listing fees may be sunk.',
            current: estimate(order.price, 0), repriced: next !== null && review.estimated_relisting_fee_isk !== null ? estimate(next, review.estimated_relisting_fee_isk) : null };
        }
      }
      if (include_market_history) {
        const key = `${order.region_id}:${order.type_id}`;
        if (!histories.has(key)) histories.set(key, this.market.history(order));
        try {
          const history = await histories.get(key);
          review.market_history = { average_daily_regional_volume: history.average_daily_regional_volume,
            median_daily_price_isk: history.median_daily_price_isk, days_requested: history.days_requested, freshness: history.freshness };
        } catch (error) {
          if (!(error instanceof UserError)) throw error;
          review.market_history = { error_code: error.code, error: error.message };
        }
      }
      const index = this.market.intelligence;
      const retained = index && index.history(index.store.marketHistoryEntry(order.region_id, order.type_id), 14);
      const history = review.market_history?.average_daily_regional_volume !== undefined ? review.market_history : retained;
      review.economic_review = { ...classifyReview(review, observation?.competitive === false ? observation.since_at ?? observation.checked_at : null, history),
        timing: timings.get(order.order_id) ?? null,
        attributable_historical_relisting_paid_isk: ledger?.fifo.order_relisting_paid.get(String(order.order_id)) ?? null,
        historical_median_isk: history?.median_daily_price_isk ?? null,
        regional_daily_volume: history?.average_daily_regional_volume ?? null,
        regional_history_freshness: history?.freshness ?? null };
      if (!order.is_buy_order && history?.median_daily_price_isk && review.fee_inputs) {
        review.economic_review.historical_median_scenario = listingEstimate(history.median_daily_price_isk, order.volume_remain,
          ledger?.byOrder.get(order.order_id), review.fee_inputs.sales_tax_percent);
      }
      if (order.is_buy_order && history?.median_daily_price_isk && review.fee_inputs?.broker_percent != null) {
        review.economic_review.historical_median_scenario = profitability({
          buy_price: order.price, sell_price: history.median_daily_price_isk, quantity: order.volume_remain,
          buy_mode: 'immediate', sell_mode: 'listing', sales_tax_percent: review.fee_inputs.sales_tax_percent,
          sell_broker_percent: review.fee_inputs.broker_percent,
        });
        if (review.economic_review.historical_median_scenario.net_profit_isk <= 0 && !history.freshness?.stale
            && review.economic_review.classification !== 'review_exit') {
          review.economic_review.classification = 'margin_at_risk';
          review.economic_review.reason = 'The regional median exit price yields a loss at the current buy price and estimated fees.';
        }
      }
      return review;
    });
    results.sort((a, b) => Number(b.price_competitive === false) - Number(a.price_competitive === false)
      || (b.units_on_better_priced_orders ?? 0) - (a.units_on_better_priced_orders ?? 0) || String(a.order.order_id).localeCompare(String(b.order.order_id)));
    if (order_id) {
      const result = results[0];
      if (result?.error) throw new UserError(result.error, { code: result.error_code, retryAt: Date.parse(result.retry_at) || undefined });
      return { ...result, data_quality: tradingView({ ...ledger?.freshness, active_orders: own.freshness, market_book: result?.market_freshness },
        basisGap(result?.order?.is_buy_order === false && result.acquisition?.fifo_cost_isk == null ? 1 : 0, ledger?.freshness ?? {}, own.freshness)) };
    }
    const dataQuality = tradingView({ ...ledger?.freshness, active_orders: own.freshness,
      market_books: freshnessRange(results.map((row) => row.market_freshness)),
      market_history: freshnessRange(results.map((row) => row.market_history?.freshness ?? row.economic_review?.regional_history_freshness)) },
      basisGap(include_profitability ? results.filter((row) => row.order.is_buy_order === false && row.acquisition?.fifo_cost_isk == null).length : 0,
        ledger?.freshness ?? {}, own.freshness), results.some((row) => row.error || row.market_history?.error || row.fee_lookup_error)
        ? ['some_order_market_or_fee_inputs'] : []);
    return { character: { id: account.id, name: account.name }, wallet: walletLabel(account), freshness: own.freshness,
      data_quality: dataQuality,
      total_active_orders: active.length, examined, reviews: results, name_lookup_error: names.error,
      partial: examined < page.length || results.some((row) => row.error || row.market_history?.error || row.fee_lookup_error),
      next_offset: offset + examined < active.length ? offset + examined : null,
      priority_note: 'Pages follow order ID. Results on each page rank price competition; priority among orders at the same price is unknown.' };
  }

  async positions({ station = 'Jita', limit = 10, offset = 0, include_market_history = true, include_personal_cost_basis = false, detail, ...input }) {
    const account = await this.wallet.account(input);
    this.wallet.sso.session(assetsScope, account.id);
    const [venue, balance, own, assets] = await Promise.all([
      this.universe.station(station), this.wallet.accountBalance(account),
      this.market.characterOrders(account, false), this.character.fetchTradingAssets(account),
    ]);
    const orders = own.data.filter((row) => account.corporation_id || row.is_corporation !== true);
    const ledger = this.ledger(account, '1970-01-01T00:00:00Z', orders, include_personal_cost_basis);
    const totals = new Map();
    const listedAtStation = new Map();
    const position = (type) => {
      if (!totals.has(type)) totals.set(type, { type_id: type, available_inventory: 0, awaiting_collection: 0,
        active_buy_quantity: 0, active_sell_quantity: 0, known_escrow_isk: 0, missing_escrow_orders: 0,
        gross_asking_value_isk: 0, at_station_quantity: 0, at_station_hangar_quantity: 0,
        listed_basis_known_isk: 0, listed_basis_matched_quantity: 0,
        known_historical_listing_fees_isk: 0, listings_missing_fee_evidence: 0 });
      return totals.get(type);
    };
    for (const group of groupAssets(assets.data)) {
      if (!packagedTradingStock(group)) continue;
      const row = position(group.type_id);
      row.available_inventory += group.packaged_in_hangar;
      row.awaiting_collection += group.packaged_in_corporation_deliveries ?? 0;
      if (group.location_id === venue.location_id) {
        row.at_station_quantity += packagedTradingStock(group);
        row.at_station_hangar_quantity += group.packaged_in_hangar;
      }
    }
    for (const order of orders) {
      const row = position(order.type_id);
      if (order.is_buy_order) {
        row.active_buy_quantity += order.volume_remain;
        if (Number.isFinite(order.escrow)) row.known_escrow_isk += order.escrow;
        else row.missing_escrow_orders += 1;
      } else {
        row.active_sell_quantity += order.volume_remain;
        row.gross_asking_value_isk += order.price * order.volume_remain;
        const basis = ledger.byOrder.get(order.order_id);
        row.listed_basis_known_isk += basis?.fifo_cost_isk ?? 0;
        row.listed_basis_matched_quantity += basis?.fifo_matched_quantity ?? 0;
        if (basis?.historical_listing_fees_remaining_isk == null) row.listings_missing_fee_evidence += 1;
        else row.known_historical_listing_fees_isk += basis.historical_listing_fees_remaining_isk;
        if (order.location_id === venue.location_id) {
          const local = listedAtStation.get(order.type_id) ?? { quantity: 0, fifo_matched_quantity: 0, fifo_cost_isk: 0, sunk: 0 };
          local.quantity += order.volume_remain;
          local.fifo_matched_quantity += basis?.fifo_matched_quantity ?? 0;
          local.fifo_cost_isk += basis?.fifo_cost_isk ?? 0;
          local.sunk = local.sunk === null || basis?.historical_listing_fees_remaining_isk == null
            ? null : local.sunk + basis.historical_listing_fees_remaining_isk;
          listedAtStation.set(order.type_id, local);
        }
      }
    }
    for (const product of ledger.fifo.products) position(product.type_id).realized_to_date = product;
    const sorted = [...totals.values()].sort((a, b) => a.type_id - b.type_id);
    const page = sorted.slice(offset, offset + limit);
    const [names, quote] = await Promise.all([this.universe.itemNames(page.map(({ type_id }) => type_id)),
      this.quoteContext(account, orders, venue.location_id)]);
    const { results: positions } = await reviewPage(page, async (row) => {
      const holdings = row.available_inventory + row.awaiting_collection;
      const stock = inventoryBasis(ledger.rest.get(row.type_id), holdings);
      const listed = row.active_sell_quantity;
      const local = listedAtStation.get(row.type_id);
      const localListed = local?.quantity ?? 0;
      const awaiting = row.at_station_quantity - row.at_station_hangar_quantity;
      const knownCost = (stock.fifo_cost_isk ?? 0) + row.listed_basis_known_isk;
      const unknownQuantity = stock.unknown_basis_quantity + listed - row.listed_basis_matched_quantity;
      const historyLookup = include_market_history ? this.market.history({ type_id: row.type_id, region_id: venue.region_id })
        .then((stats) => ({ average_daily_regional_volume: stats.average_daily_regional_volume,
          days_requested: stats.days_requested, freshness: stats.freshness }))
        .catch((error) => {
          if (!(error instanceof UserError)) throw error;
          return { error_code: error.code, error: error.message };
        }) : null;
      const [depth, history] = await Promise.all([
        this.marketDepth({ ...venue, type_id: row.type_id, quantity: row.at_station_quantity || 1,
          alternativeQuantities: localListed || awaiting ? { listed: localListed, combined: localListed + row.at_station_quantity,
            hangar: row.at_station_hangar_quantity } : null }, quote), historyLookup,
      ]);
      const listing = listed && quote.tax != null ? listingEstimate(row.gross_asking_value_isk / listed, listed, {
        fifo_matched_quantity: row.listed_basis_matched_quantity, fifo_cost_isk: row.listed_basis_known_isk,
        historical_listing_fees_remaining_isk: row.known_historical_listing_fees_isk,
      }, quote.tax) : null;
      let stockEstimate = null;
      if (holdings && depth.best_ask_isk != null && quote.tax != null && quote.broker != null) {
        const value = depth.best_ask_isk * holdings;
        const brokerFee = isk(Math.max(100, value * quote.broker / 100));
        stockEstimate = listingEstimate(depth.best_ask_isk, holdings, stock, quote.tax, brokerFee);
        stockEstimate.estimated_listing_fee_isk = brokerFee;
        stockEstimate.expected_sale_proceeds_after_fees_isk = isk(stockEstimate.expected_after_tax_proceeds_isk - brokerFee);
        stockEstimate.break_even_sell_price_isk = stock.fifo_matched_quantity === holdings ? profitability({
          buy_price: stock.fifo_cost_isk / holdings, sell_price: depth.best_ask_isk, quantity: holdings,
          buy_mode: 'immediate', sell_mode: 'listing', sales_tax_percent: quote.tax, sell_broker_percent: quote.broker,
        }).minimum_break_even_sell_tick_isk : null;
      }
      const cachedHistory = this.market.intelligence;
      const regional = cachedHistory?.history(cachedHistory.store.marketHistoryEntry(venue.region_id, row.type_id), 14);
      const median = regional?.median_daily_price_isk ?? null;
      const localStockBasis = row.at_station_quantity === holdings ? stock : null;
      const combinedBasis = local?.fifo_matched_quantity === localListed
        && (row.at_station_quantity === 0 || localStockBasis?.fifo_matched_quantity === row.at_station_quantity)
        ? { fifo_matched_quantity: localListed + row.at_station_quantity, fifo_cost_isk: isk(local.fifo_cost_isk + (localStockBasis?.fifo_cost_isk ?? 0)) } : null;
      const valuation = { historical_reference_scope: 'Selected station region. Gross regional price reference before any fees.',
        historical_median_unit_price_isk: median, history_freshness: regional?.freshness ?? null,
        gross_historical_value_at_reference_station_isk: median === null ? null : isk(median * (localListed + row.at_station_quantity)),
        available_hangar_liquidation_at_reference_station: row.at_station_hangar_quantity
          ? liquidationEstimate(awaiting ? depth.alternative_liquidations?.hangar : depth.immediate_liquidation,
            row.at_station_hangar_quantity, awaiting ? null : localStockBasis, 0) : null,
        stock_liquidation_after_collecting_deliveries: awaiting
          ? liquidationEstimate(depth.immediate_liquidation, row.at_station_quantity, localStockBasis, 0) : null,
        listed_liquidation_after_hypothetical_cancellation: localListed
          ? liquidationEstimate(depth.alternative_liquidations?.listed, localListed, local, local.sunk) : null,
        combined_liquidation_after_hypothetical_cancellation: localListed
          ? liquidationEstimate(depth.alternative_liquidations?.combined, localListed + row.at_station_quantity, combinedBasis, local.sunk) : null,
        listed_units_at_other_locations: listed - localListed,
        liquidity_note: 'Individual scenarios reuse the same bids. Use the combined scenario for shared depth. Market Deliveries require collection.' };
      const { alternative_liquidations, ...marketDepth } = depth;
      return { ...row, item_name: names.names.get(row.type_id) ?? null,
        known_escrow_isk: isk(row.known_escrow_isk), gross_asking_value_isk: isk(row.gross_asking_value_isk),
        known_committed_isk: isk(knownCost + row.known_escrow_isk),
        total_isk_committed: unknownQuantity || row.missing_escrow_orders || assets.corporation_deliveries?.status === 'unavailable'
          ? null : isk(knownCost + row.known_escrow_isk),
        inventory_cost_basis: stock, listed_cost_basis_isk: row.listed_basis_matched_quantity ? isk(row.listed_basis_known_isk) : null,
        candidate_attributions: orders.filter((order) => order.type_id === row.type_id && ledger.candidates.has(order.order_id))
          .map(({ order_id }) => ({ order_id, ...ledger.candidates.get(order_id) })),
        cost_basis_confidence: unknownQuantity ? stock.fifo_matched_quantity || row.listed_basis_matched_quantity ? 'partial' : 'unknown' : 'estimated',
        listing, stock_at_reference_ask: stockEstimate, valuation,
        ...(detail === 'full' && { retained_inventory_lots: ledger.rest.get(row.type_id) ?? [], quote_fee_inputs: { tax_percent: quote.tax, broker_percent: quote.broker } }),
        market: { ...marketDepth, immediate_liquidation: row.at_station_quantity ? depth.immediate_liquidation ?? null : null },
        market_history: history, average_holding_seconds: row.realized_to_date?.average_holding_seconds ?? null };
    });
    return { character: { id: account.id, name: account.name }, wallet: walletLabel(account), available_cash_isk: balance.available_isk,
      venue, positions, total_positions: sorted.length, next_offset: offset + positions.length < sorted.length ? offset + positions.length : null,
      partial: positions.length < page.length || positions.some((row) => row.market.status === 'unavailable' || row.market_history?.error),
      name_lookup_error: names.error,
      corporation_deliveries: assets.corporation_deliveries,
      attribution: { available_stock: 'Character personal hangar', awaiting_collection: 'Corporation-wide Market Deliveries',
        cost_basis: ledger.personal ? 'Estimated shared FIFO across the selected division and personal wallet' : 'Retained transactions in the selected wallet' },
      freshness: { wallet: balance.freshness, orders: own.freshness, assets: assets.freshness },
      data_quality: tradingView({ wallet: balance.freshness, active_orders: own.freshness, personal_assets: assets.freshness,
        corporation_deliveries: assets.corporation_deliveries?.freshness, ...ledger.freshness,
        market_books: freshnessRange(positions.map((row) => row.market.freshness)),
        market_history: freshnessRange(positions.map((row) => row.market_history?.freshness ?? row.valuation.history_freshness)) },
      basisGap(orders.filter((order) => !order.is_buy_order && ledger.byOrder.get(order.order_id)?.unknown_basis_quantity > 0).length,
        ledger.freshness, own.freshness), [
        ...(assets.corporation_deliveries?.status === 'unavailable' ? ['corporation_deliveries'] : []),
        ...(positions.some((row) => row.market.status === 'unavailable') ? ['some_market_books'] : []),
        ...(positions.some((row) => row.market_history?.error) ? ['some_market_history'] : []),
      ]),
      note: 'Cash, escrow, acquisition cost, asking value and realized profit are reported separately. Immediate liquidation covers available stock at the selected station. Reference ask scenarios use that station’s fee inputs and exclude hauling.' };
  }

  async performance({ period = '30d', group_by = 'day', include_products = true, history_pages = 2,
    include_personal_cost_basis = false, detail, ...input }) {
    const account = await this.wallet.account(input);
    const days = Number(period.slice(0, -1));
    const from = sinceDate(undefined, days);
    const [sync, journalFreshness, personal] = await Promise.all([
      this.wallet.syncTransactions(account, undefined, history_pages), this.wallet.syncJournal(account), this.syncPersonal(account, include_personal_cost_basis),
    ]);
    const { recorded, fifo } = this.ledger(account, from, [], include_personal_cost_basis);
    const buckets = new Map();
    const bucket = (date) => {
      const day = date.slice(0, 10);
      const at = new Date(`${day}T00:00:00Z`);
      const key = group_by === 'month' ? date.slice(0, 7) : group_by === 'week'
        ? new Date(at.valueOf() - ((at.getUTCDay() + 6) % 7) * time.day).toISOString().slice(0, 10) : day;
      if (!buckets.has(key)) buckets.set(key, { key, sales: [], purchases: 0, proceeds: 0, fees: 0, taxes: 0, relist: 0 });
      return buckets.get(key);
    };
    let grossBuys = 0;
    let grossSales = 0;
    for (const row of recorded.transactions) {
      if (row.is_personal === false || row.date < from) continue;
      const value = row.quantity * row.unit_price;
      if (row.is_buy) { grossBuys += value; bucket(row.date).purchases += value; }
      else { grossSales += value; bucket(row.date).proceeds += value; }
    }
    for (const sale of fifo.sales) bucket(sale.date).sales.push(sale);
    for (const charge of fifo.journal_charges) {
      const series = bucket(charge.date);
      if (charge.field === 'sales_taxes_isk') series.taxes += charge.amount;
      else series.fees += charge.amount;
      if (charge.is_relisting) series.relist += charge.amount;
    }
    const total = summarizeSales(fifo.sales, fifo.unallocated);
    const acquired = total.matched_acquisition_cost_isk;
    const capital = fifo.known_inventory_isk_days;
    const products = include_products ? fifo.products.sort((a, b) => b.sales_proceeds_isk - a.sales_proceeds_isk).slice(0, 50) : [];
    const named = await this.universe.withItemNames(products);
    const valuation = this.wallet.store.history(orderHistoryOwner(account), 'portfolio_snapshot')
      .filter(({ observed_at }) => observed_at >= from).sort((a, b) => a.observed_at.localeCompare(b.observed_at)).slice(-90);
    return { wallet: walletLabel(account), since: from, group_by, personal_basis: personal,
      total: { ...total, gross_market_purchases_isk: isk(grossBuys), gross_market_sales_isk: isk(grossSales),
        fees: fifo.fees, net_roi: acquired && total.net_realized_profit_isk !== null ? total.net_realized_profit_isk / acquired : null,
        estimated_net_roi: acquired && total.estimated_net_realized_profit_isk !== null ? total.estimated_net_realized_profit_isk / acquired : null,
        average_net_profit_per_sale_isk: total.completed_sale_count && total.net_realized_profit_isk !== null
          ? isk(total.net_realized_profit_isk / total.completed_sale_count) : null,
        known_inventory_isk_days: capital, average_known_inventory_capital_isk: capital ? isk(capital / days) : null,
        capital_turnover: capital ? grossSales / (capital / days) : null,
        net_isk_per_day_per_isk_committed: capital && total.net_realized_profit_isk !== null ? total.net_realized_profit_isk / capital : null },
      series: [...buckets.values()].sort((a, b) => a.key.localeCompare(b.key)).map((row) => ({ period: row.key,
        gross_market_purchases_isk: isk(row.purchases), gross_market_sales_isk: isk(row.proceeds), ...summarizeSales(row.sales, fifo.unallocated),
        recorded_fees_isk: isk(row.fees), recorded_sales_taxes_isk: isk(row.taxes), recorded_relisting_isk: isk(row.relist) })),
      products: named.rows, total_products: fifo.products.length, name_lookup_error: named.error,
      historical_portfolio_valuation: valuation.length ? valuation : null,
      ...(detail === 'full' && { fifo_evidence: { sales: [...fifo.sales].reverse().slice(0, 100),
        journal_charges: [...fifo.journal_charges].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 100),
        total_sales: fifo.sales.length, total_charges: fifo.journal_charges.length } }),
      coverage: { first_transaction_at: earliest(recorded.transactions), first_journal_at: earliest(recorded.journal),
        next_transaction_backfill_id: sync.next_from_id, esi_transaction_window_exhausted: sync.source_window_exhausted },
      freshness: { transactions: sync.freshness, journal: journalFreshness },
      data_quality: tradingView({ transactions: sync.freshness, journal: journalFreshness },
        total.unmatched_units ? [{ code: 'REALIZED_SALES_WITH_UNKNOWN_BASIS', units: total.unmatched_units }] : [],
        personal?.status === 'unavailable' ? ['personal_wallet_basis'] : []),
      note: 'Trading income uses market executions only. Capital efficiency uses only known FIFO acquisition costs while held and excludes escrow and unknown opening stock. Period journal charges are separate from costs allocated to executions.' };
  }

  async summarize({ since, history_pages = 2, limit = 10, include_personal_cost_basis = false, detail, ...walletInput }) {
    const from = sinceDate(since);
    const account = await this.wallet.account(walletInput);
    const epoch = this.wallet.store.get('auth:epoch') ?? 0;
    const unavailable = [];
    const fallback = (task, component, defaultValue) => task.catch((error) => {
      if (!(error instanceof UserError)) throw error;
      unavailable.push(component);
      return defaultValue;
    });
    const [balance, transactionSync, journalFreshness, orders, terminal, assets, prices, personalBasis] = await Promise.all([
      this.wallet.accountBalance(account), fallback(this.wallet.syncTransactions(account, undefined, history_pages), 'transactions', {}),
      fallback(this.wallet.syncJournal(account), 'journal', null), this.market.characterOrders(account, false),
      fallback(this.market.characterOrders(account, true), 'historical_orders', {}), this.character.fetchTradingAssets(account),
      fallback(this.universe.get('/markets/prices/'), 'market_prices', { data: [] }), this.syncPersonal(account, include_personal_cost_basis),
    ]);

    const selectedOrders = account.corporation_id ? orders.data : orders.data.filter((row) => row.is_corporation !== true);
    const bids = selectedOrders.filter((row) => row.is_buy_order);
    const asks = selectedOrders.filter((row) => !row.is_buy_order);
    const knownEscrow = bids.filter((row) => Number.isFinite(row.escrow));
    const reportedEscrow = isk(knownEscrow.reduce((total, row) => total + row.escrow, 0));
    const { recorded, fifo, personal: personalRecords, snapshots, terminal: retainedOrders, rest, byOrder, candidates } =
      this.ledger(account, from, selectedOrders, include_personal_cost_basis);
    const ranked = fifo.products.sort((a, b) => b.realized_profit_on_matched_units_isk - a.realized_profit_on_matched_units_isk);
    const archivedTrades = recorded.transactions.filter((trade) => trade.is_personal !== false);
    const periodTrades = archivedTrades.filter((trade) => trade.date >= from);
    const averagePrices = new Map(prices.data.filter((row) => row.average_price > 0).map((row) => [row.type_id, row.average_price]));
    const inventory = new Map();
    const groups = groupAssets(assets.data);
    const owner = orderHistoryOwner(account);
    const observe = (ownership, field, freshness) => this.wallet.store.observeInventory(owner, groups
      .filter((row) => row[field] > 0).map(({ type_id, location_id, [field]: quantity }) => ({ type_id, location_id, quantity, ownership })),
    freshness?.last_checked ?? freshness?.fetched_at, epoch, ownership);
    observe('personal_hangar', 'packaged_in_hangar', assets.freshness);
    if (assets.corporation_deliveries?.status === 'available') observe('corporation_market_deliveries', 'packaged_in_corporation_deliveries',
      assets.corporation_deliveries.freshness);
    for (const row of groups) {
      if (!packagedTradingStock(row)) continue;
      const position = inventory.get(row.type_id) ?? { hangar: 0, deliveries: 0 };
      position.hangar += row.packaged_in_hangar;
      position.deliveries += row.packaged_in_corporation_deliveries ?? 0;
      inventory.set(row.type_id, position);
    }
    const positions = [...inventory].map(([type_id, { hangar, deliveries }]) => {
      const unit = averagePrices.get(type_id) ?? null;
      const quantity = hangar + deliveries;
      const basis = inventoryBasis(rest.get(type_id), quantity);
      return { type_id, quantity, personal_hangar_quantity: hangar, corporation_deliveries_quantity: deliveries, reference_unit_price_isk: unit,
        reference_value_isk: unit === null ? null : isk(unit * quantity), ...basis,
        traced_inventory_age: tracedInventoryAge(rest.get(type_id), quantity),
        unrealized_on_matched_units_isk: unit === null || basis.fifo_cost_isk === null ? null : isk(unit * basis.fifo_matched_quantity - basis.fifo_cost_isk) };
    }).sort((a, b) => (b.reference_value_isk ?? -1) - (a.reference_value_isk ?? -1));
    const activeOrders = [...selectedOrders].sort((a, b) => b.price * b.volume_remain - a.price * a.volume_remain).slice(0, limit);
    const changes = orderChanges(snapshots, retainedOrders, from);
    const changeFields = ['observed_quantity_reductions', 'first_observed_terminal_orders', 'disappeared_pending_history',
      'observed_reprices', 'newly_observed_listings'];
    const { names, error: nameError } = await this.universe.itemNames([
      ...activeOrders, ...positions.slice(0, limit), ...ranked.slice(0, limit), ...changeFields.flatMap((field) => changes[field]),
    ].map(({ type_id }) => type_id));
    const nameRows = (rows) => rows.map((row) => ({ ...row, item_name: names.get(row.type_id) ?? null }));
    for (const field of changeFields) changes[field] = nameRows(changes[field]);
    const stockValue = (field) => isk(positions.reduce((total, row) => total + row[field] * (row.reference_unit_price_isk ?? 0), 0));
    const displayedAsks = activeOrders.filter((order) => !order.is_buy_order);
    const quote = displayedAsks.length ? await this.quoteContext(account, selectedOrders) : null;
    const listed = [];
    const quoteStarted = performance.now();
    for (const order of nameRows(activeOrders)) {
      const basis = byOrder.get(order.order_id);
      if (!basis) { listed.push(order); continue; }
      const depth = performance.now() - quoteStarted < 5_000
        ? await this.marketDepth({ ...order, quantity: order.volume_remain }, quote) : { status: 'deferred' };
      listed.push({ ...order, acquisition: basis, sales_tax_percent: quote.tax, fee_lookup_error: quote.error ?? null,
        candidate_attribution: candidates.get(order.order_id) ?? null,
        proceeds: quote.tax == null ? null : listingEstimate(order.price, order.volume_remain, basis, quote.tax), liquidation: depth });
    }
    const indexedGroups = new Map();
    for (const order of displayedAsks) {
      const { type_id, location_id, region_id } = order;
      const key = `${region_id}:${location_id}:${type_id}`;
      const group = indexedGroups.get(key) ?? { type_id, location_id, region_id, quantity: 0, order_count: 0, gross_ask_isk: 0,
        fifo_matched_quantity: 0, fifo_cost_isk: 0, sunk: 0 };
      const basis = byOrder.get(order.order_id);
      group.quantity += order.volume_remain;
      group.order_count++;
      group.gross_ask_isk += order.price * order.volume_remain;
      group.fifo_matched_quantity += basis?.fifo_matched_quantity ?? 0;
      group.fifo_cost_isk += basis?.fifo_cost_isk ?? 0;
      group.sunk = group.sunk === null || basis?.historical_listing_fees_remaining_isk == null
        ? null : group.sunk + basis.historical_listing_fees_remaining_isk;
      indexedGroups.set(key, group);
    }
    const { results: liquidationGroups } = await reviewPage([...indexedGroups.values()], async (group) => {
      const depth = await this.marketDepth(group, quote);
      const cached = this.market.intelligence;
      const history = cached?.history(cached.store.marketHistoryEntry(group.region_id, group.type_id), 14);
      return { type_id: group.type_id, item_name: names.get(group.type_id) ?? null, region_id: group.region_id, location_id: group.location_id,
        orders: group.order_count, gross_asking_value_isk: isk(group.gross_ask_isk),
        expected_after_tax_listing_proceeds_isk: quote.tax == null ? null : isk(group.gross_ask_isk * (1 - quote.tax / 100)),
        historical_median_gross_value_isk: history?.median_daily_price_isk ? isk(history.median_daily_price_isk * group.quantity) : null,
        history_freshness: history?.freshness ?? null, market_freshness: depth.freshness ?? null,
        unresolved_ranged_buy_orders: depth.unresolved_ranged_buy_orders ?? null,
        liquidation: liquidationEstimate(depth.immediate_liquidation, group.quantity, group, group.sunk) };
    });
    const capitalByType = new Map();
    for (const order of bids) {
      const row = capitalByType.get(order.type_id) ?? { type_id: order.type_id, outstanding_buy_value_isk: 0, known_inventory_cost_isk: 0 };
      row.outstanding_buy_value_isk += order.price * order.volume_remain;
      capitalByType.set(order.type_id, row);
    }
    for (const order of asks) {
      const row = capitalByType.get(order.type_id) ?? { type_id: order.type_id, outstanding_buy_value_isk: 0, known_inventory_cost_isk: 0 };
      row.known_inventory_cost_isk += byOrder.get(order.order_id)?.fifo_cost_isk ?? 0;
      capitalByType.set(order.type_id, row);
    }
    for (const stock of positions) {
      const row = capitalByType.get(stock.type_id) ?? { type_id: stock.type_id, outstanding_buy_value_isk: 0, known_inventory_cost_isk: 0 };
      row.known_inventory_cost_isk += stock.fifo_cost_isk ?? 0;
      capitalByType.set(stock.type_id, row);
    }
    const exposureTotal = [...capitalByType.values()].reduce((sum, row) => sum + row.outstanding_buy_value_isk + row.known_inventory_cost_isk, 0);
    const concentration = [...capitalByType.values()].map((row) => ({
      ...row, outstanding_buy_value_isk: isk(row.outstanding_buy_value_isk), known_inventory_cost_isk: isk(row.known_inventory_cost_isk),
      share_of_known_exposure: exposureTotal ? (row.outstanding_buy_value_isk + row.known_inventory_cost_isk) / exposureTotal : null,
    })).sort((a, b) => b.share_of_known_exposure - a.share_of_known_exposure || a.type_id - b.type_id);
    const categories = new Map();
    for (const row of concentration) {
      const details = this.market.intelligence?.details(10000002, row.type_id);
      const category = details && !details.stale ? details.category_id : null;
      categories.set(category, (categories.get(category) ?? 0) + row.outstanding_buy_value_isk + row.known_inventory_cost_isk);
    }
    const mayOverlap = new Set(liquidationGroups.map(({ region_id, type_id }) => `${region_id}:${type_id}`)).size !== liquidationGroups.length;
    const quoted = liquidationGroups.filter(({ liquidation }) => liquidation.proceeds_after_tax_isk !== null);
    const listingProfits = listed.map((order) => order.proceeds?.estimated_unrealized_profit_isk).filter(Number.isFinite);
    const previousCash = this.wallet.store.history(orderHistoryOwner(account), 'portfolio_snapshot')
      .filter(({ observed_at }) => observed_at <= from).sort((a, b) => b.observed_at.localeCompare(a.observed_at))[0];
    const result = {
      character: { id: account.id, name: account.name }, since: from, available_isk: balance.available_isk,
      wallet: walletLabel(account), order_attribution: account.corporation_id ? 'Orders issued by this character in the selected corporation division' : 'Character orders in the personal wallet',
      capital: { active_buy_order_value_isk: marketValue(bids), esi_reported_buy_escrow_isk: reportedEscrow,
        buy_orders_missing_escrow: bids.length - knownEscrow.length, active_sell_listing_value_isk: marketValue(asks),
        active_buy_orders: bids.length, active_sell_orders: asks.length,
        corporate_orders_visible: account.corporation_id ? orders.data.length : orders.data.length - selectedOrders.length },
      active_orders: listed, name_lookup_error: nameError,
      valuation: { displayed_listed_orders: displayedAsks.length, total_listed_orders: asks.length,
        quoted_listed_orders: liquidationGroups.reduce((sum, row) => sum + (row.liquidation.status === 'unknown' ? 0 : row.orders), 0),
        listed_liquidation_by_location: liquidationGroups, known_exposure_isk: isk(exposureTotal),
        totals: { visible_listed_liquidation_proceeds_isk: !mayOverlap && quoted.length
          ? isk(quoted.reduce((sum, row) => sum + row.liquidation.proceeds_after_tax_isk, 0)) : null,
        liquidation_may_overlap_across_locations: mayOverlap,
        known_inventory_acquisition_cost_isk: isk([...capitalByType.values()].reduce((sum, row) => sum + row.known_inventory_cost_isk, 0)),
        displayed_expected_after_tax_listing_proceeds_isk: quote?.tax == null ? null
          : isk(marketValue(displayedAsks) * (1 - quote.tax / 100)),
        displayed_estimated_listing_profit_isk: listingProfits.length ? isk(listingProfits.reduce((sum, value) => sum + value, 0)) : null,
        displayed_listing_profit_orders: listingProfits.length,
        unmatched_sell_units: asks.reduce((sum, order) => sum + (byOrder.get(order.order_id)?.unknown_basis_quantity ?? order.volume_remain), 0),
        unmatched_stock_units: positions.reduce((sum, row) => sum + row.unknown_basis_quantity, 0),
        gross_list_ask_for_unmatched_units_isk: isk(asks.reduce((sum, order) =>
          sum + order.price * (byOrder.get(order.order_id)?.unknown_basis_quantity ?? order.volume_remain), 0)) },
        concentration_by_item: concentration.slice(0, limit),
        concentration_by_category: [...categories].map(([category_id, value]) => ({
          category_id, known_exposure_isk: isk(value), share_of_known_exposure: exposureTotal ? value / exposureTotal : null,
        })).sort((a, b) => b.known_exposure_isk - a.known_exposure_isk),
        note: 'Listed depth is shared within each item and location group. Ranged bids may overlap across locations. Groups cover the displayed orders.' },
      wallet_reconciliation: walletReconciliation(balance, { ...recorded, transactions: archivedTrades }, transactionSync, journalFreshness),
      inventory: { packaged_hangar_reference_value_isk: stockValue('personal_hangar_quantity'),
        packaged_deliveries_reference_value_isk: assets.corporation_deliveries?.status === 'available' ? stockValue('corporation_deliveries_quantity') : null,
        packaged_stock_reference_value_isk: isk(positions.reduce((total, row) => total + (row.reference_value_isk ?? 0), 0)),
        unpriced_type_count: positions.filter((row) => row.reference_value_isk === null).length,
        positions: nameRows(positions.slice(0, limit)), total_positions: positions.length, corporation_deliveries: assets.corporation_deliveries,
        coverage: assets.corporation_deliveries?.status === 'available' ? 'Packaged units in personal hangars and corporation-wide Market Deliveries. ESI does not identify a wallet division for delivery items.' : 'Packaged units in the character’s personal hangars.',
        personal_wallet_basis: personalBasis,
        fifo_source: !account.corporation_id ? 'Retained personal market purchases and sales.'
          : personalRecords?.transactions.length ? 'Retained trades from the selected corporation division and personal wallet share one FIFO inventory by item type. This assumes both wallets trade the same stock.'
            : 'Retained purchases and sales from the selected corporation division.' },
      realized: { ...summarizeSales(fifo.sales, fifo.unallocated), unallocated_fees_isk: fifo.fees.unallocated_fees_isk,
        gross_market_purchases_isk: isk(periodTrades.filter((row) => row.is_buy).reduce((total, row) => total + row.unit_price * row.quantity, 0)),
        gross_market_sales_isk: isk(periodTrades.filter((row) => !row.is_buy).reduce((total, row) => total + row.unit_price * row.quantity, 0)),
        fees_and_escrow_in_period: fifo.fees, products: nameRows(ranked.slice(0, limit)), total_products: ranked.length,
        note: 'FIFO matches retained purchases per item type across locations. Net after allocated fees is provisional when charges or opening lots are unknown. Period fee totals include allocated and unallocated charges.' },
      order_changes: changes,
      previous_cash_observation: previousCash ? { observed_at: previousCash.observed_at, available_cash_isk: previousCash.available_cash_isk,
        cash_change_isk: isk(balance.available_isk - previousCash.available_cash_isk) } : null,
      ...(detail === 'full' && { valuation_evidence: {
        executions: [...periodTrades].sort(oldestFirst).reverse().slice(0, limit),
        total_executions: periodTrades.length,
        matched_fifo_sales: [...fifo.sales].reverse().slice(0, limit),
      } }),
      retained_history: { transactions: archivedTrades.length, first_transaction_at: earliest(archivedTrades),
        journal_entries: recorded.journal.length, first_journal_at: earliest(recorded.journal),
        next_transaction_backfill_id: transactionSync.next_from_id,
        coverage_note: 'Retention begins with records ESI returned on the first successful reads. Older history and gaps before collection may be unavailable.' },
      freshness: { wallet: balance.freshness, transactions: transactionSync.freshness, journal: journalFreshness,
        active_orders: orders.freshness, historical_orders: terminal.freshness, assets: assets.freshness, reference_prices: prices.freshness },
    };
    if (result.wallet_reconciliation.status !== 'reconciled') this.market.esi?.metrics?.count('wallet_reconciliation_warning');
    const issues = basisGap(asks.filter((order) => byOrder.get(order.order_id)?.unknown_basis_quantity > 0).length,
      { transactions: transactionSync.freshness }, orders.freshness);
    if (result.wallet_reconciliation.status === 'pending_reconciliation') issues.push({
      code: 'WALLET_JOURNAL_BALANCE_MISMATCH', difference_isk: result.wallet_reconciliation.difference_isk,
      timing_may_differ: result.wallet_reconciliation.possible_reason === 'different_source_freshness',
    });
    if (result.capital.buy_orders_missing_escrow) issues.push({ code: 'BUY_ORDER_ESCROW_UNAVAILABLE', orders: result.capital.buy_orders_missing_escrow });
    if (assets.corporation_deliveries?.status === 'unavailable') unavailable.push('corporation_deliveries');
    if (personalBasis?.status === 'unavailable') unavailable.push('personal_wallet_basis');
    for (const { code } of issues) this.market.esi?.metrics?.count(`trading_quality_${code}`);
    if (unavailable.length) this.market.esi?.metrics?.count('trading_quality_PORTFOLIO_PARTIAL');
    result.data_quality = tradingView({ ...result.freshness, corporation_deliveries: assets.corporation_deliveries?.freshness,
      listed_market_books: freshnessRange(liquidationGroups.map((row) => row.market_freshness)),
      listed_market_history: freshnessRange(liquidationGroups.map((row) => row.history_freshness)) }, issues, unavailable.sort());
    result.partial = unavailable.length > 0;
    const now = new Date();
    const hour = now.toISOString().slice(0, 13);
    const auth = this.wallet.sso.session(account.corporation_id ? corporationWalletScope : walletScope, account.id);
    if (auth.id === account.id && !this.wallet.store.hasHistory(owner, 'portfolio_snapshot', hour)) {
      const quotes = result.valuation.listed_liquidation_by_location;
      const independent = new Set(quotes.map(({ type_id, region_id }) => `${type_id}:${region_id}`)).size === quotes.length;
      const knownCost = positions.reduce((sum, row) => sum + (row.fifo_cost_isk ?? 0), 0)
        + [...byOrder.values()].reduce((sum, row) => sum + (row.fifo_cost_isk ?? 0), 0);
      this.wallet.store.transaction(() => {
        if ((this.wallet.store.get('auth:epoch') ?? 0) !== epoch) return;
        this.wallet.store.retain(owner, 'portfolio_snapshot', [[hour, { observed_at: now.toISOString(),
        available_cash_isk: result.available_isk, known_buy_escrow_isk: reportedEscrow, known_inventory_cost_isk: isk(knownCost),
        gross_listed_ask_isk: result.capital.active_sell_listing_value_isk,
        observed_listed_liquidation_proceeds_isk: independent && quotes.some((row) => row.liquidation.proceeds_after_tax_isk !== null)
          ? isk(quotes.reduce((sum, row) => sum + (row.liquidation.proceeds_after_tax_isk ?? 0), 0)) : null,
        listed_liquidation_orders_quoted: result.valuation.quoted_listed_orders, total_sell_orders: asks.length,
        net_realized_profit_isk: result.realized.net_realized_profit_isk,
        realized_period_start: from, external_capital_movements_isk: null,
        coverage: 'Liquidation covers quoted listed groups. Inventory cost includes matched lots. External capital movements are unclassified.',
        }]]);
      });
    }
    return result;
  }
}
