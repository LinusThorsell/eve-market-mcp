import { groupAssets } from './character.js';
import { inventoryBasis, orderHistoryOwner, reconcile, sinceDate, walletLabel } from './wallet.js';
import { isk } from './trade-math.js';

export function orderChanges(snapshots, history, since) {
  const live = new Map();
  const disappearances = new Map();
  const changes = [];
  let previouslyActive = new Set();
  for (const snapshot of [...snapshots].sort((a, b) => a.at.localeCompare(b.at))) {
    const observed = new Set(snapshot.orders.map((order) => order.order_id));
    for (const order of snapshot.orders) {
      const previous = live.get(order.order_id);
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
    note: 'Order changes are timed by local observations. Terminal orders first seen during the period may have ended earlier. Wallet transactions lack order IDs, so individual executions are not assigned to a specific order.',
  };
}

export class Portfolio {
  constructor(wallet, market, character, universe) {
    Object.assign(this, { wallet, market, character, universe });
  }

  async summarize({ since, history_pages = 2, limit = 10, ...walletInput }) {
    const from = sinceDate(since);
    const account = await this.wallet.account(walletInput);
    const balance = await this.wallet.accountBalance(account);
    const transactionSync = await this.wallet.syncTransactions(account, undefined, history_pages);
    const journalFreshness = await this.wallet.syncJournal(account);
    const orders = await this.market.characterOrders(account, false);
    const terminal = await this.market.characterOrders(account, true);
    const assets = await this.character.fetchAssets(account.id);
    const prices = await this.universe.get('/markets/prices/');

    const selectedOrders = account.corporation_id ? orders.data : orders.data.filter((row) => row.is_corporation !== true);
    const bids = selectedOrders.filter((row) => row.is_buy_order);
    const asks = selectedOrders.filter((row) => !row.is_buy_order);
    const value = (rows) => isk(rows.reduce((total, row) => total + row.price * row.volume_remain, 0));
    const knownEscrow = bids.filter((row) => Number.isFinite(row.escrow));
    const reportedEscrow = isk(knownEscrow.reduce((total, row) => total + row.escrow, 0));
    const recorded = this.wallet.records(account);
    const fifo = reconcile(recorded.transactions, recorded.journal, from);
    const ranked = fifo.products.sort((a, b) => b.realized_profit_on_matched_units_isk - a.realized_profit_on_matched_units_isk);
    const realized = ranked.reduce((total, row) => total + row.realized_profit_on_matched_units_isk, 0);
    const archivedTrades = recorded.transactions.filter((trade) => trade.is_personal !== false);
    const periodTrades = archivedTrades.filter((trade) => trade.date >= from);
    const earliest = (rows) => rows.reduce((first, row) => !first || row.date < first ? row.date : first, null);
    const averagePrices = new Map(prices.data.filter((row) => row.average_price > 0).map((row) => [row.type_id, row.average_price]));
    const inventory = new Map();
    for (const row of groupAssets(assets.data)) {
      if (row.packaged_in_hangar) inventory.set(row.type_id, (inventory.get(row.type_id) || 0) + row.packaged_in_hangar);
    }
    const positions = [...inventory].map(([type_id, quantity]) => {
      const unit = averagePrices.get(type_id) ?? null;
      const basis = inventoryBasis(fifo.lots.get(type_id), quantity);
      return { type_id, quantity, reference_unit_price_isk: unit,
        reference_value_isk: unit === null ? null : isk(unit * quantity), ...basis,
        unrealized_on_matched_units_isk: unit === null || basis.fifo_cost_isk === null ? null : isk(unit * basis.fifo_matched_quantity - basis.fifo_cost_isk) };
    }).sort((a, b) => (b.reference_value_isk ?? -1) - (a.reference_value_isk ?? -1));
    const owner = orderHistoryOwner(account);
    return {
      character: { id: account.id, name: account.name }, since: from, available_isk: balance.available_isk,
      wallet: walletLabel(account), order_attribution: account.corporation_id ? 'Orders issued by this character in the selected corporation division' : 'Character orders in the personal wallet',
      capital: { active_buy_order_value_isk: value(bids), esi_reported_buy_escrow_isk: reportedEscrow,
        buy_orders_missing_escrow: bids.length - knownEscrow.length, active_sell_listing_value_isk: value(asks),
        active_buy_orders: bids.length, active_sell_orders: asks.length,
        corporate_orders_visible: account.corporation_id ? orders.data.length : orders.data.length - selectedOrders.length },
      active_orders: [...selectedOrders].sort((a, b) => b.price * b.volume_remain - a.price * a.volume_remain).slice(0, limit),
      inventory: { packaged_hangar_reference_value_isk: isk(positions.reduce((total, row) => total + (row.reference_value_isk ?? 0), 0)),
        unpriced_type_count: positions.filter((row) => row.reference_value_isk === null).length,
        positions: positions.slice(0, limit), total_positions: positions.length,
        coverage: 'Packaged units in the character’s personal hangars. Corporation Market Deliveries are outside this valuation.',
        fifo_source: account.corporation_id ? 'Selected corporation division’s retained purchases and sales. Cost allocation assumes this character holds the trading stock.' : 'Retained personal market purchases and sales.' },
      realized: { realized_profit_on_matched_units_isk: isk(realized), matched_units: ranked.reduce((total, row) => total + row.matched_units, 0),
        unmatched_units: ranked.reduce((total, row) => total + row.unmatched_units, 0),
        gross_market_purchases_isk: isk(periodTrades.filter((row) => row.is_buy).reduce((total, row) => total + row.unit_price * row.quantity, 0)),
        gross_market_sales_isk: isk(periodTrades.filter((row) => !row.is_buy).reduce((total, row) => total + row.unit_price * row.quantity, 0)),
        fees_and_escrow_in_period: fifo.fees, products: ranked.slice(0, limit), total_products: ranked.length,
        note: 'FIFO uses retained purchases per item type across locations. Matched profit includes fees with an explicit wallet transaction link. Period fees also include unlinked costs and should not be deducted from matched profit a second time without reconciling them. Non-market inputs and unknown starting inventory can leave cost basis incomplete.' },
      order_changes: orderChanges(this.wallet.store.history(owner, 'active_orders'), this.wallet.store.history(owner, 'terminal_orders'), from),
      retained_history: { transactions: archivedTrades.length, first_transaction_at: earliest(archivedTrades),
        journal_entries: recorded.journal.length, first_journal_at: earliest(recorded.journal),
        next_transaction_backfill_id: transactionSync.next_from_id,
        coverage_note: 'Retention begins with records ESI returned on the first successful reads. Older history and gaps before collection may be unavailable.' },
      freshness: { wallet: balance.freshness, transactions: transactionSync.freshness, journal: journalFreshness,
        active_orders: orders.freshness, historical_orders: terminal.freshness, assets: assets.freshness, reference_prices: prices.freshness },
    };
  }
}
