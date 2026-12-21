import { time, UserError } from './config.js';
import { orderHistoryOwner, sinceDate, walletLabel } from './wallet.js';

const byObservation = (a, b) => a.observed_at.localeCompare(b.observed_at) || a.event_id.localeCompare(b.event_id);

export class TradingEvents {
  constructor(wallet, market, universe) {
    Object.assign(this, { wallet, market, universe });
  }

  async list({ since, cursor, limit = 50, detail = 'summary', ...input }) {
    const account = await this.wallet.account(input);
    const wallet = walletLabel(account);
    const owner = orderHistoryOwner(account);
    const store = this.wallet.store;
    const epoch = store.get('auth:epoch') ?? 0;
    const token = cursor ? store.getFresh(`private:event-cursor:${cursor}`, Date.now()) : null;
    if (cursor && (!token || token.owner !== owner || token.epoch !== epoch)) {
      throw new UserError('This event cursor is no longer available for the selected wallet.', { code: 'EVENT_CURSOR_INVALID',
        context: { reason: token ? 'wallet_or_authorization_changed' : 'expired_or_unknown_cursor' } });
    }
    const sync = await Promise.allSettled([
      this.wallet.syncTransactions(account, undefined, 1), this.market.characterOrders(account, false),
      this.market.characterOrders(account, true),
    ]);
    const result = [];
    const add = (kind, id, row, notes) => {
      const observed = row.first_observed_at ?? row.event_at;
      if (!observed) return;
      result.push({ event_id: `${kind}:${id}`, kind, type_id: row.type_id, quantity: row.quantity ?? null,
        order_id: row.order_id ?? null, transaction_id: row.transaction_id ?? null,
        event_at: row.event_at ?? null, observed_at: observed, first_observed_at: row.first_observed_at ?? null,
        latest_observed_at: row.latest_observed_at ?? row.first_observed_at ?? null,
        classification: notes.classification ?? kind,
        confidence: row.confidence ?? 'observed', evidence: notes, source_record: row });
    };
    for (const trade of this.wallet.records(account).transactions) {
      if (trade.is_personal === false) continue;
      add(trade.is_buy ? 'purchase_executed' : 'sale_executed', trade.transaction_id,
        { ...trade, event_at: trade.date }, { source: 'ESI wallet transaction', unit_price_isk: trade.unit_price });
    }
    const seen = new Map();
    const snapshots = store.history(owner, 'active_orders').sort((a, b) => a.at.localeCompare(b.at));
    for (const { at, orders } of snapshots) {
      for (const order of orders) {
        const previous = seen.get(order.order_id);
        seen.set(order.order_id, order);
        if (!previous) continue;
        const identity = `${order.order_id}:${at}`;
        if (previous.price !== order.price) add('order_repriced', identity, { ...order, first_observed_at: at }, {
          previous_price_isk: previous.price, new_price_isk: order.price, source: 'Active order observations',
        });
        if (order.volume_remain > 0 && order.volume_remain < previous.volume_remain) {
          add('order_partially_filled', identity,
            { ...order, quantity: previous.volume_remain - order.volume_remain, first_observed_at: at, confidence: 'inferred' },
            { previous_remaining: previous.volume_remain, remaining: order.volume_remain,
              classification: 'observed_quantity_reduction_possible_partial_fill',
              confirmed_executed_quantity: null,
              source: 'Quantity reduction while still active. Individual executions are unassigned.' });
        }
      }
    }
    for (const row of store.history(owner, 'terminal_orders')) {
      add(row.state === 'cancelled' ? 'order_cancelled' : 'order_closed', row.order_id, row,
        { terminal_state: row.state, remaining_quantity: row.volume_remain,
          classification: row.state === 'expired' ? 'order_expired' : row.state === 'cancelled' ? 'explicit_cancellation'
            : row.state === 'fulfilled' ? 'terminal_fulfilled_state' : 'terminal_state_unknown_execution',
          confirmed_executed_quantity: null, source: 'ESI historical order' });
    }
    for (const row of store.history(owner, 'competition')) {
      add(row.competitive ? 'order_became_competitive' : 'order_became_noncompetitive',
        `${row.order_id}:${row.checked_at}`, { ...row, first_observed_at: row.checked_at },
        { units_ahead: row.units_ahead, source: 'Verified visible order and competing quote' });
    }
    for (const row of store.history(owner, 'quote_observation')) {
      add('market_price_changed', `${row.order_id}:${row.checked_at}`, { ...row, first_observed_at: row.checked_at },
        { previous_price_isk: row.previous_competitor_price_isk, new_price_isk: row.competitor_price_isk,
          source: 'Visible best competing quote for this order side and location' });
    }
    for (const row of store.history(owner, 'inventory_observation')) {
      add('inventory_received', `${row.type_id}:${row.location_id}:${row.ownership}:${row.checked_at}`,
        { ...row, first_observed_at: row.checked_at, confidence: 'inferred' },
        { location_id: row.location_id, ownership: row.ownership,
          source: 'Packaged stock increased between inventory reads. Acquisition source is unknown.' });
    }
    const from = token?.since ?? token?.at ?? (since ? sinceDate(since) : new Date(Date.now() - time.day).toISOString());
    const page = store.eventPage(owner, result.sort(byObservation), token, from, limit, epoch);
    const events = page.rows.map(({ source_record, ...row }) => detail === 'full' ? { ...row, source_record } : row);
    let next = cursor ?? null;
    if (!token || token.sequence !== page.sequence) {
      next = globalThis.crypto.randomUUID();
      store.saveCursor(`private:event-cursor:${next}`, { owner, epoch, since: from,
        sequence: page.sequence, baseline: page.baseline, ...(token?.at && { at: token.at, event_id: token.event_id }) }, Date.now() + time.day);
    }
    const { names, error } = await this.universe.itemNames(events.map(({ type_id }) => type_id).filter(Number.isSafeInteger));
    return { character: { id: account.id, name: account.name }, wallet, since: from, next_cursor: next, name_lookup_error: error,
      has_more: page.has_more,
      events: events.map((row) => ({ ...row, item_name: names.get(row.type_id) ?? null })),
      partial: sync.some((row) => row.status === 'rejected'),
      sync: sync.map((row, i) => ({ source: ['wallet_transactions', 'active_orders', 'historical_orders'][i],
        status: row.status === 'fulfilled' ? 'available' : 'unavailable',
        ...(row.status === 'rejected' && { error_code: row.reason?.code ?? 'DEPENDENCY_FAILED' }) })),
      coverage: 'Ordered by persistent ingestion sequence. Late-arriving executions retain their original event time. Terminal states and quantity reductions use separate evidence from confirmed executions.' };
  }
}
