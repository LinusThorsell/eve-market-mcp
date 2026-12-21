import { setTimeout as sleep } from 'node:timers/promises';
import { time } from './config.js';
import { compact, compactReview } from './detail.js';
import { opportunityScenarios, quantityWithin } from './scanner.js';
import { isk } from './trade-math.js';

function briefAttention(row) {
  const { order, review } = compactReview(row);
  return { order, classification: review?.classification ?? 'insufficient_data',
    reason: review?.reason ?? row.error ?? null, confidence: review?.confidence ?? 'limited',
    current_profit_isk: review?.current_profit_isk ?? null, change_if_repriced_isk: review?.profit_change_isk ?? null,
    remaining_profit_lost_percent: review?.remaining_profit_lost_percent ?? null,
    recommended_reprice_isk: row.recommended_reprice_isk ?? null, incremental_fee_isk: row.estimated_relisting_fee_isk ?? null,
    additional_escrow_isk: row.additional_escrow_isk ?? null, units_ahead: row.units_on_better_priced_orders ?? null,
    same_price_units: row.same_price_competing_units ?? null, unresolved_ranges: row.unresolved_ranged_buy_orders ?? null,
    crosses_opposing_book: row.next_tick_crosses_visible_order ?? null, market_freshness: row.market_freshness ?? null };
}

export function allocateCandidates(candidates, { available, budget, reserve, share, slots, minimum, profile, rates }) {
  const cashCap = Math.max(0, Math.min(available, budget ?? Infinity));
  const deployable = Math.max(0, isk(cashCap - reserve));
  const positionCap = Math.floor(deployable * share * 100) / 100;
  const selected = [];
  const rejected = [];
  let remaining = deployable;
  const score = (row) => profile === 'conservative' ? row.scenarios.pessimistic.net_profit_isk
    : profile === 'aggressive' ? row.scenarios.base.net_profit_isk : row.ranking_score;
  for (const candidate of [...candidates].sort((a, b) => score(b) - score(a) || a.type_id - b.type_id)) {
    const { type_id, name, proposed_buy_isk: buy, proposed_sell_isk: sell, history, suggested_quantity: max } = candidate;
    const exposed = Object.values(candidate.existing_exposure ?? {}).some((quantity) => quantity > 0);
    const quantity = quantityWithin(buy, sell, max, Math.min(remaining, positionCap), rates);
    let reason = exposed ? 'existing_exposure' : selected.length * 2 + 2 > slots ? 'insufficient_order_slots'
      : !quantity ? 'cash_or_position_cap' : null;
    const scenarios = reason ? null : opportunityScenarios(buy, sell, quantity, history, rates);
    if (!reason && (scenarios.base.net_roi < minimum || scenarios.base.net_profit_isk <= 0)) reason = 'base_return_after_resizing';
    if (!reason && profile === 'conservative' && (scenarios.pessimistic.net_profit_isk <= 0 || history.freshness?.stale)) {
      reason = 'pessimistic_profit_or_history_freshness';
    }
    if (reason) { rejected.push({ type_id, name, reason }); continue; }
    const upfront = scenarios.base.capital_required_isk;
    const future = scenarios.optimistic.sell_broker_fee_isk;
    const committed = isk(upfront + future);
    remaining = isk(remaining - committed);
    const values = Object.fromEntries(['pessimistic', 'base', 'optimistic'].map((key) => [key, {
      sell_unit_price_isk: scenarios[key].sell_unit_price_isk, net_profit_isk: scenarios[key].net_profit_isk,
      net_roi_on_committed_capital: scenarios[key].net_roi_on_committed_capital, confidence: scenarios[key].confidence,
    }]));
    selected.push({ type_id, name, quantity, proposed_buy_isk: buy, total_committed_isk: committed,
      initial_cash_isk: upfront, future_listing_fee_reserve_isk: future, order_slots_reserved: 2,
      scenario_prices_and_profit: values, warnings: candidate.warnings, ranking_score: candidate.ranking_score,
      rationale: 'Ranked on supported scenarios and resized to fit shared cash and the per-item cap.' });
  }
  const total = (key) => isk(selected.reduce((sum, row) => sum + row[key], 0));
  return { cash_available_isk: available, cash_cap_including_reserve_isk: cashCap, requested_cash_reserve_isk: reserve,
    deployable_isk: deployable, per_item_cap_isk: positionCap, initial_cash_required_isk: total('initial_cash_isk'),
    future_listing_fee_reserve_isk: total('future_listing_fee_reserve_isk'), total_committed_isk: total('total_committed_isk'),
    remaining_cash_isk: isk(available - total('total_committed_isk')), unallocated_deployable_isk: remaining,
    order_slots_required: selected.length * 2, order_slots_available_for_plan: slots, distinct_items: selected.length,
    largest_position_share_of_deployable: deployable ? Math.max(0, ...selected.map((row) => row.total_committed_isk / deployable)) : null,
    scenario_profit_isk: Object.fromEntries(['pessimistic', 'base', 'optimistic'].map((key) => [
      key, isk(selected.reduce((sum, row) => sum + row.scenario_prices_and_profit[key].net_profit_isk, 0)),
    ])), selected, rejected };
}

export class TradingWorkflow {
  constructor(portfolio, scanner, wallet, character, scope) {
    Object.assign(this, { portfolio, scanner, wallet, character, scope });
  }

  async slots(account) {
    const skills = await this.character.skills({ character_id: account.id, trade_only: true, limit: 1 });
    if (!account.corporation_id) return skills.market_order_slots;
    const own = await this.scanner.market.characterOrders(account, false);
    const personal = await this.scanner.market.characterOrders({ id: account.id }, false);
    const used = new Set([...own.data, ...personal.data].map(({ order_id }) => order_id)).size;
    return { ...skills.market_order_slots, used, available: Math.max(0, skills.market_order_slots.maximum - used),
      coverage: 'Visible character orders and orders issued in the selected corporation division.' };
  }

  async allocate({ budget, reserve_isk = 0, max_position_share = .25, max_new_orders = 6, min_net_roi = .15,
    risk_profile = 'balanced', ...input }) {
    const account = await this.wallet.account(input);
    const [balance, slots] = await Promise.all([this.wallet.accountBalance(account), this.slots(account)]);
    const cash = Math.max(0, Math.min(balance.available_isk, budget ?? Infinity) - reserve_isk);
    const positionCap = cash * max_position_share;
    const scan = positionCap > 0 && Math.min(slots.available, max_new_orders) >= 2
      ? await this.scanner.scan({ ...input, budget: cash, max_item_capital_isk: positionCap, min_net_roi, limit: 25 }) : null;
    const rates = scan?.fees && { buy_mode: 'listing', sell_mode: 'listing', sales_tax_percent: scan.fees.sales_tax_percent,
      buy_broker_percent: scan.fees.broker_percent, sell_broker_percent: scan.fees.broker_percent };
    return { wallet: balance.wallet, venue: scan?.venue ?? null, risk_profile,
      status: scan?.status ?? 'insufficient_cash_or_slots', snapshot_id: scan?.snapshot_id ?? null,
      market_freshness: scan?.market_freshness ?? null, intelligence: scan?.intelligence ?? null, order_slots: slots,
      ...allocateCandidates(scan?.items ?? [], { available: balance.available_isk, budget, reserve: reserve_isk,
        share: max_position_share, slots: Math.min(slots.available, max_new_orders), minimum: min_net_roi, profile: risk_profile, rates }),
      note: 'Reserve is subtracted from the lesser of the budget and wallet balance. Two slots per item cover separate buy and sell listings. Candidates come from the current ranked page. Scenario totals assume full fills.' };
  }

  async brief({ period = '24h', station, include_personal = true, include_order_review = true, include_opportunities = true,
    detail = 'summary', trading_account, ...input } = {}) {
    const since = new Date(Date.now() - Number(period.slice(0, -1)) * (period.endsWith('h') ? time.hour : time.day)).toISOString();
    if (trading_account) {
      const profile = this.scope.profile(trading_account);
      const ledger = this.scope.report({ trading_account, since, detail, limit: detail === 'full' ? 30 : 8 });
      const reference = station ?? profile.reference_station;
      const selections = this.scope.selectable(profile);
      const anchor = selections.find((selection) => selection.wallet === 'corporation') ?? selections[0];
      const [combined, individual] = await Promise.allSettled([ledger, this.brief({ ...anchor, period, station: reference,
        detail, include_personal, include_order_review, include_opportunities })]);
      return { trading_account, since, unified_ledger: combined.value ?? null, reference_wallet_brief: individual.value ?? null,
        partial: [combined, individual].some((row) => row.status === 'rejected' || row.value?.partial),
        status_by_section: { unified_ledger: combined.status, reference_wallet_brief: individual.status },
        scope_note: 'The ledger deduplicates selected wallet executions. Inventory, escrow, slots and budget remain scoped to the reference wallet.' };
    }
    const account = await this.wallet.account(input);
    const extended = detail === 'full';
    const tasks = {
      balance: this.wallet.accountBalance(account),
      portfolio: this.portfolio.summarize({ ...input, since, limit: extended ? 20 : 6, include_personal_cost_basis: include_personal }),
      slots: this.slots(account),
      recent_executions: this.wallet.list('transaction', { ...input, since, limit: extended ? 25 : 8, backfill_pages: 1 }),
    };
    if (include_personal && account.corporation_id) {
      tasks.personal_executions = this.wallet.list('transaction', { character_id: account.id, wallet: 'personal', since,
        limit: extended ? 20 : 5, backfill_pages: 1 });
    }
    if (include_order_review) tasks.order_review = this.portfolio.reviewOrders({ ...input, limit: extended ? 25 : 12, include_profitability: true });
    if (include_opportunities) tasks.opportunities = Promise.race([
      this.scanner.scan({ ...input, station: station ?? 'Jita', limit: extended ? 10 : 4 }),
      sleep(1_800, { status: 'pending', items: [] }, { ref: false }),
    ]);
    const entries = Object.entries(tasks);
    const settled = await Promise.allSettled(entries.map(([, task]) => task));
    const data = {};
    const warnings = [];
    for (const [i, state] of settled.entries()) {
      const section = entries[i][0];
      if (state.status === 'fulfilled') data[section] = state.value;
      else warnings.push({ section, code: state.reason?.code ?? 'DEPENDENCY_FAILED',
        retry_at: state.reason?.retryAt ? new Date(state.reason.retryAt).toISOString() : null });
    }
    const trades = (value) => value?.transactions?.map((row) => ({
      transaction_id: row.transaction_id, item_name: row.item_name, type_id: row.type_id, date: row.date,
      is_buy: row.is_buy, quantity: row.quantity, unit_price_isk: row.unit_price,
    }));
    const attention = [...(data.order_review?.reviews ?? [])]
      .filter((row) => row.price_competitive !== true || row.economic_review?.classification === 'review_exit')
      .sort((a, b) => Math.abs(b.economic_review?.profit_change_isk ?? 0) - Math.abs(a.economic_review?.profit_change_isk ?? 0));
    const opportunities = data.opportunities;
    const portfolio = data.portfolio;
    const report = portfolio ? compact('portfolio', portfolio, detail) : null;
    if (report && detail === 'summary') {
      delete report.active_orders;
      report.valuation.listed_liquidation_by_location = report.valuation.listed_liquidation_by_location.map((row) => ({
        type_id: row.type_id, item_name: row.item_name, location_id: row.location_id,
        expected_after_tax_listing_proceeds_isk: row.expected_after_tax_listing_proceeds_isk,
        liquidation: row.liquidation, unresolved_ranged_buy_orders: row.unresolved_ranged_buy_orders,
      }));
    }
    return { since, wallet: data.balance?.wallet ?? portfolio?.wallet ?? null,
      available_cash_isk: data.balance?.available_isk ?? portfolio?.available_isk ?? null,
      cash_before_new_reserves_isk: data.balance?.available_isk ?? portfolio?.available_isk ?? null,
      buy_escrow_isk: portfolio?.capital.esi_reported_buy_escrow_isk ?? null, order_slots: data.slots ?? null,
      portfolio: report,
      recent_executions: extended ? data.recent_executions ?? null : trades(data.recent_executions) ?? null,
      personal_executions: extended ? data.personal_executions ?? null : trades(data.personal_executions) ?? null,
      orders_requiring_attention: extended ? attention : attention.slice(0, 5).map(briefAttention),
      opportunities: opportunities ? extended ? opportunities : {
        status: opportunities.status, snapshot_id: opportunities.snapshot_id, qualified_candidates: opportunities.qualified_candidates,
        freshness: opportunities.market_freshness, items: opportunities.items?.map((row) => ({
          type_id: row.type_id, name: row.name, quantity: row.suggested_quantity, maximum_total_committed_isk: row.maximum_total_committed_isk,
          pessimistic_profit_isk: row.scenarios.pessimistic.net_profit_isk, base_profit_isk: row.net_profit_isk, warnings: row.warnings,
        })) ?? [],
        watchlist: (opportunities.watchlist ?? []).slice(0, 2).map((row) => ({
          type_id: row.type_id, name: row.name, ask_deviation_percent: row.ask_deviation_percent, reason: row.reason,
          quantity_assumed: row.quantity_assumed, base_net_roi: row.base_net_roi, base_profit_isk: row.base_profit_isk,
          pessimistic_profit_isk: row.pessimistic_profit_isk, optimistic_profit_isk: row.optimistic_profit_isk,
          warnings: row.warnings,
        })),
      } : null,
      freshness: { wallet: data.balance?.freshness ?? null, recent_executions: data.recent_executions?.freshness ?? null,
        personal_executions: data.personal_executions?.freshness ?? null },
      warnings, partial: warnings.length > 0 || Boolean(data.order_review?.partial)
        || Boolean(opportunities && opportunities.status !== 'complete'),
      scope_note: 'Personal executions are shown separately in corporation mode. Shared cost basis does not make the personal executions division revenue.' };
  }
}
