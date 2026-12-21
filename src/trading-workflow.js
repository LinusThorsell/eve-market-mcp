import { setTimeout as sleep } from 'node:timers/promises';
import { time } from './config.js';
import { compact, compactReview } from './detail.js';
import { opportunityScenarios, quantityWithin, volumeParticipation } from './scanner.js';
import { isk } from './trade-math.js';
import { marketSlots } from './character.js';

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

export function allocateCandidates(candidates, { available, budget, reserve, share, slots, minimum, minProfit = 0, profile, rates }) {
  const cashCap = Math.max(0, Math.min(available, budget ?? Infinity));
  const deployable = Math.max(0, Math.floor((cashCap - reserve) * 100 + 1e-8) / 100);
  const positionCap = Math.floor(deployable * share * 100) / 100;
  const selected = [];
  const rejected = [];
  let remaining = deployable;
  const score = (row) => profile === 'balanced' ? row.ranking_score
    : row.scenarios[profile === 'conservative' ? 'pessimistic' : 'base'].net_profit_isk * (row.fill_evidence?.acquisition_fill_penalty ?? 1);
  for (const candidate of [...candidates].sort((a, b) => score(b) - score(a) || a.type_id - b.type_id)) {
    const { type_id, name, proposed_buy_isk: buy, proposed_sell_isk: sell, history, suggested_quantity: max } = candidate;
    const exposed = Object.values(candidate.existing_exposure ?? {}).some((quantity) => quantity > 0);
    const bindingCapital = remaining < positionCap ? 'shared_cash_with_fees' : 'position_cap_with_fees';
    const quantity = quantityWithin(buy, sell, max, Math.min(remaining, positionCap), rates);
    let reason = exposed ? 'existing_exposure' : selected.length * 2 + 2 > slots ? 'insufficient_order_slots'
      : !quantity ? 'cash_or_position_cap' : null;
    const scenarios = reason ? null : opportunityScenarios(buy, sell, quantity, history, rates, candidate.executable_bids);
    if (!reason && (scenarios.base.net_roi < minimum || scenarios.base.net_profit_isk < minProfit || scenarios.base.net_profit_isk <= 0)) {
      reason = 'base_return_after_resizing';
    }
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
      net_roi_on_initial_capital: scenarios[key].net_roi_on_initial_capital,
      net_roi_on_committed_capital: scenarios[key].net_roi_on_committed_capital, confidence: scenarios[key].confidence,
      net_roi_on_reserved_capital: scenarios[key].net_profit_isk / committed,
    }]));
    const liquidation = scenarios.immediate_liquidation;
    const warnings = (candidate.warnings ?? []).filter((warning) => !['limited_immediate_liquidation_depth', 'immediate_liquidation_loss'].includes(warning));
    if (liquidation?.quantity_covered < quantity) warnings.push('limited_immediate_liquidation_depth');
    else if (liquidation?.net_profit_if_fully_liquidated_isk < 0) warnings.push('immediate_liquidation_loss');
    selected.push({ type_id, name, quantity, proposed_buy_isk: buy, total_committed_isk: committed,
      initial_cash_isk: upfront, future_listing_fee_reserve_isk: future, order_slots_reserved: 2,
      scenario_prices_and_profit: values, warnings, ranking_score: candidate.ranking_score,
      validation: candidate.validation ?? null, immediate_liquidation: liquidation ?? null,
      ...(candidate.fill_evidence && { fill_evidence: { ...candidate.fill_evidence,
        immediate_liquidation_coverage: liquidation ? liquidation.quantity_covered / quantity : null,
      } }),
      ...(candidate.sizing && { sizing: { ...candidate.sizing, final_quantity: quantity,
        binding_constraint: quantity < max ? bindingCapital : candidate.sizing.binding_constraint,
        estimated_regional_participation: volumeParticipation(quantity, candidate.sizing.estimated_regional_units_per_day, candidate.sizing.holding_period_days),
      } }),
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
    const own = await this.scanner.market.characterOrders(account, false, { includeAllDivisions: true });
    const personal = await this.scanner.market.characterOrders({ id: account.id }, false);
    const used = new Set([...(own.issued_in_corporation ?? own.data), ...personal.data].map(({ order_id }) => String(order_id))).size;
    return { ...skills.market_order_slots, used, available: Math.max(0, skills.market_order_slots.maximum - used),
      coverage: 'Visible character orders and character-issued orders in the current corporation.' };
  }

  async allocate({ budget, reserve_isk = 0, max_position_share = .25, max_new_orders = 6, min_net_roi = .15,
    risk_profile = 'balanced', min_unit_price = 0, max_unit_price = 5_000_000, min_net_profit_isk = 0,
    max_volume_participation = .05, holding_period_days = 1, station = 'Jita', validation_limit = 10, ...input }) {
    const account = await this.wallet.account(input);
    const balance = await this.wallet.accountBalance(account);
    const cash = Math.max(0, Math.min(balance.available_isk, budget ?? Infinity) - reserve_isk);
    const options = { available: balance.available_isk, budget, reserve: reserve_isk, share: max_position_share,
      minimum: min_net_roi, minProfit: min_net_profit_isk, profile: risk_profile, slots: 0 };
    if (cash <= 0 || max_new_orders < 2) return { wallet: balance.wallet, status: cash <= 0 ? 'insufficient_cash' : 'insufficient_order_slots',
      order_slots: null, validations: [], ...allocateCandidates([], options) };
    const venue = await this.scanner.universe.station(station);
    const [context, { data: skills, freshness: skillsFreshness }] = await Promise.all([
      this.scanner.tradingContext(account, venue, balance), this.character.fetchSkills(account.id),
    ]);
    const maximum = marketSlots(skills.skills);
    const slots = { used: context.own.size, maximum, available: Math.max(0, maximum - context.own.size),
      freshness: context.reconciliation.freshness, personal_orders_freshness: context.personal?.freshness ?? null, skills_freshness: skillsFreshness,
      coverage: 'Visible character orders and character-issued orders in the current corporation.' };
    options.slots = Math.min(slots.available, max_new_orders);
    const positionCap = Math.floor(cash * max_position_share * 100) / 100;
    const scan = positionCap > 0 && options.slots >= 2
      ? await this.scanner.scan({ ...input, budget: cash, max_item_capital_isk: positionCap, min_net_roi, min_unit_price, max_unit_price,
        min_net_profit_isk, max_volume_participation, holding_period_days, limit: 25 }, context) : null;
    const rates = { buy_mode: 'listing', sell_mode: 'listing', sales_tax_percent: context.fees.sales_tax_percent,
      buy_broker_percent: context.fees.broker_percent, sell_broker_percent: context.fees.broker_percent };
    options.rates = rates;
    const routes = new Map();
    const constraints = { cap: positionCap, minPrice: min_unit_price, maxPrice: max_unit_price, minProfit: min_net_profit_isk, minRoi: min_net_roi,
      participation: max_volume_participation, holdingDays: holding_period_days };
    const shortlist = (scan?.items ?? []).slice(0, Math.min(validation_limit, Math.floor(options.slots / 2) * 2 + 2));
    const validations = [];
    const started = performance.now();
    for (let i = 0; i < shortlist.length && (i === 0 || performance.now() - started < 5_000); i += 3) {
      const batch = shortlist.slice(i, i + 3);
      validations.push(...await Promise.all(batch.map((candidate) =>
        this.scanner.validate(candidate, context, rates, constraints, routes))));
    }
    const sources = [balance.freshness, slots.freshness, slots.personal_orders_freshness, skillsFreshness,
      context.assets.freshness, context.assets.corporation_deliveries?.freshness, context.fees.freshness, context.fees.standings_freshness].filter(Boolean);
    // Leave time for serialization and recheck after sizing, which can discard a quote
    // admitted in an earlier batch without leaving its reserved cash in the plan.
    const expiresSoon = (freshness) => freshness?.stale || !(Date.parse(freshness?.expires_at) > Date.now() + time.second);
    let inputsExpired = sources.some(expiresSoon);
    let ready = validations.filter((row) => row.candidate && !inputsExpired && !expiresSoon(row.freshness));
    let plan = allocateCandidates(ready.map((row) => row.candidate), options);
    while (ready.length) {
      inputsExpired = sources.some(expiresSoon);
      const current = inputsExpired ? [] : ready.filter((row) => !expiresSoon(row.freshness));
      if (current.length === ready.length) break;
      ready = current;
      plan = allocateCandidates(ready.map((row) => row.candidate), options);
    }
    const stillValid = new Set(ready);
    const status = options.slots < 2 ? 'insufficient_order_slots' : plan.selected.length ? 'validated'
      : shortlist.length ? 'no_validated_allocation' : scan?.status ?? 'no_candidates';
    return { wallet: balance.wallet, venue, risk_profile, status,
      discovery_status: scan?.status ?? null, snapshot_id: scan?.snapshot_id ?? null,
      market_freshness: scan?.market_freshness ?? null, intelligence: scan?.intelligence ?? null, order_slots: slots,
      ranking_coverage: scan?.ranking_coverage ?? null, watchlist: scan?.watchlist ?? [],
      validation_latency_ms: Math.round(performance.now() - started), discovery_candidates: scan?.items.length ?? 0,
      validation_candidate_cap: shortlist.length,
      recommendation_expires_at: plan.selected.length ? [...sources.map(({ expires_at }) => expires_at),
        ...plan.selected.map(({ validation }) => validation.freshness.expires_at)].filter(Boolean).sort()[0] : null,
      validations: validations.map((row) => {
        const { candidate, ...result } = row;
        if (candidate && !stillValid.has(row)) return { ...result, validation_status: 'stale',
          reason: inputsExpired ? 'wallet_order_asset_or_fee_data_expired_or_near_expiry' : 'item_book_expired_or_near_expiry' };
        return result;
      }),
      component_freshness: { wallet: balance.freshness ?? null, assets: context.assets.freshness ?? null,
        deliveries: context.assets.corporation_deliveries?.freshness ?? null, fees: context.fees.freshness ?? null,
        fee_standings: context.fees.standings_freshness ?? null },
      discovery_only: (scan?.items ?? []).slice(validations.length).map(({ type_id, name }) => ({ type_id, name, validation_status: 'discovery_only' })),
      ...plan,
      note: 'Reserve is subtracted from the lesser of budget and wallet balance. The plan reserves two slots per item and future listing fees. Validated prices use eligible item-specific ESI books within their cache lifetimes. Scenario totals assume full fills.' };
  }

  async brief({ period = '24h', station, include_personal = true, include_order_review = true, include_opportunities = true,
    detail = 'summary', trading_account, include_personal_cost_basis = false, ...input } = {}) {
    const since = new Date(Date.now() - Number(period.slice(0, -1)) * (period.endsWith('h') ? time.hour : time.day)).toISOString();
    if (trading_account) {
      const profile = this.scope.profile(trading_account);
      const ledger = this.scope.report({ trading_account, since, detail, limit: detail === 'full' ? 30 : 8 });
      const reference = station ?? profile.reference_station;
      const selections = this.scope.selectable(profile);
      const anchor = selections.find((selection) => selection.wallet === 'corporation') ?? selections[0];
      const [combined, individual] = await Promise.allSettled([ledger, this.brief({ ...anchor, period, station: reference,
        detail, include_personal, include_personal_cost_basis: profile.shared_fifo && profile.include_personal_wallet,
        include_order_review, include_opportunities })]);
      return { trading_account, since, unified_ledger: combined.value ?? null, reference_wallet_brief: individual.value ?? null,
        partial: [combined, individual].some((row) => row.status === 'rejected' || row.value?.partial),
        status_by_section: { unified_ledger: combined.status, reference_wallet_brief: individual.status },
        warnings: [...(combined.value?.warnings ?? []), ...(individual.value?.warnings ?? []),
          ...[['unified_ledger', combined], ['reference_wallet_brief', individual]].filter(([, state]) => state.status === 'rejected')
            .map(([section, state]) => ({ section, code: state.reason?.code ?? 'DEPENDENCY_FAILED' }))],
        scope_note: 'The ledger contains combined realized profit and balances. The reference wallet figures overlap with the ledger. Inventory, escrow, slots and budget are shown once for the reference wallet.' };
    }
    const account = await this.wallet.account(input);
    const extended = detail === 'full';
    const tasks = {
      balance: this.wallet.accountBalance(account),
      portfolio: this.portfolio.summarize({ ...input, since, limit: extended ? 20 : 6, include_personal_cost_basis }),
      slots: this.slots(account),
      recent_executions: this.wallet.list('transaction', { ...input, since, limit: extended ? 25 : 8, backfill_pages: 1 }),
    };
    if (include_personal && account.corporation_id) {
      tasks.personal_executions = this.wallet.list('transaction', { character_id: account.id, wallet: 'personal', since,
        limit: extended ? 20 : 5, backfill_pages: 1 });
    }
    if (include_order_review) tasks.order_review = this.portfolio.reviewOrders({ ...input, limit: extended ? 25 : 12,
      include_profitability: true, include_personal_cost_basis });
    if (include_opportunities) tasks.opportunities = Promise.race([
      this.allocate({ ...input, station: station ?? 'Jita', max_new_orders: extended ? 8 : 4, validation_limit: extended ? 8 : 4 }),
      sleep(2_800, { status: 'pending', selected: [] }, { ref: false }),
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
    let opportunities = data.opportunities;
    if (opportunities?.status === 'validated' && Date.parse(opportunities.recommendation_expires_at) <= Date.now() + time.second) {
      opportunities = { status: 'stale_validation', selected: [], snapshot_id: opportunities.snapshot_id,
        market_freshness: opportunities.market_freshness, ranking_coverage: opportunities.ranking_coverage,
        recommendation_expires_at: opportunities.recommendation_expires_at, watchlist: opportunities.watchlist };
    }
    const portfolio = data.portfolio;
    const valuation = portfolio?.valuation;
    const quality = portfolio?.data_quality;
    for (const issue of quality?.issues ?? []) warnings.push({ section: 'portfolio', ...issue });
    for (const component of quality?.unavailable_components ?? []) warnings.push({ section: 'portfolio', code: 'SOURCE_UNAVAILABLE', component });
    if (valuation?.totals.unmatched_stock_units > 0) warnings.push({ section: 'portfolio', code: 'STOCK_ACQUISITION_COST_UNKNOWN',
      units: valuation.totals.unmatched_stock_units });
    if (valuation?.quoted_listed_orders < valuation?.total_listed_orders) warnings.push({ section: 'portfolio', code: 'VALUATION_COVERAGE_INCOMPLETE',
      quoted_orders: valuation.quoted_listed_orders, total_orders: valuation.total_listed_orders });
    if (opportunities?.market_freshness?.stale) warnings.push({ section: 'opportunities', code: 'DISCOVERY_SNAPSHOT_STALE',
      expires_at: opportunities.market_freshness.expires_at });
    const fraction = opportunities?.ranking_coverage?.usable_history_fraction;
    if (fraction != null && fraction < .5) warnings.push({ section: 'opportunities', code: 'LIMITED_HISTORICAL_COVERAGE', usable_history_fraction: fraction });
    const opportunityPending = ['pending', 'loading_regional_snapshot', 'regional_snapshot_failed', 'enriching_index',
      'no_validated_allocation', 'stale_validation'].includes(opportunities?.status);
    if (opportunityPending) warnings.push({ section: 'opportunities', code: opportunities.status.toUpperCase(),
      recovery: 'Check scanner coverage or retry allocation when the source is ready.' });
    if (data.order_review?.partial) warnings.push({ section: 'order_review', code: 'ORDER_REVIEW_PARTIAL' });
    const report = !portfolio ? null : detail === 'summary' ? {
      inventory: { packaged_reference_value_isk: portfolio.inventory.packaged_stock_reference_value_isk,
        deliveries_reference_value_isk: portfolio.inventory.packaged_deliveries_reference_value_isk,
        unpriced_type_count: portfolio.inventory.unpriced_type_count, total_types: portfolio.inventory.total_positions,
        deliveries_status: portfolio.inventory.corporation_deliveries?.status ?? null },
      valuation: portfolio.valuation.totals,
      known_exposure_including_buy_orders_isk: portfolio.valuation.known_exposure_isk,
      listing_coverage: { quoted_orders: portfolio.valuation.quoted_listed_orders, total_orders: portfolio.valuation.total_listed_orders },
      realized: { gross_profit_isk: portfolio.realized.gross_realized_profit_isk,
        net_profit_isk: portfolio.realized.net_realized_profit_isk,
        estimated_net_profit_isk: portfolio.realized.estimated_net_realized_profit_isk,
        unknown_basis_units: portfolio.realized.unmatched_units, unallocated_fees_isk: portfolio.realized.unallocated_fees_isk,
        cost_basis_confidence: portfolio.realized.cost_basis_confidence },
      reconciliation: portfolio.wallet_reconciliation?.status ?? null,
      data_quality: quality && { status: quality.status, generation: quality.generation, freshness: quality.freshness,
        source_check_span_seconds: quality.source_check_span_seconds },
    } : compact('portfolio', portfolio, detail);
    const changes = portfolio?.order_changes;
    const attentionPage = extended ? attention : attention.slice(0, 5).map(briefAttention);
    return { since, wallet: data.balance?.wallet ?? portfolio?.wallet ?? null,
      available_cash_isk: data.balance?.available_isk ?? portfolio?.available_isk ?? null,
      cash_before_new_reserves_isk: data.balance?.available_isk ?? portfolio?.available_isk ?? null,
      buy_escrow_isk: portfolio?.capital.esi_reported_buy_escrow_isk ?? null, order_slots: data.slots ?? null,
      portfolio: report,
      changes: changes ? { cancelled_or_closed: changes.first_observed_terminal_orders.slice(0, 5),
        terminal_state_counts: changes.terminal_state_counts, reprices: changes.observed_reprices.slice(0, 5),
        newly_observed_listings: changes.newly_observed_listings.slice(0, 5),
        quantity_reductions: changes.total_quantity_reductions, previous_cash_observation: portfolio.previous_cash_observation } : null,
      recent_executions: extended ? data.recent_executions ?? null : trades(data.recent_executions) ?? null,
      personal_executions: extended ? data.personal_executions ?? null : trades(data.personal_executions) ?? null,
      orders_requiring_attention: attentionPage, orders_attention_coverage: { shown: attentionPage.length, matched: attention.length,
        active_orders_examined: data.order_review?.examined ?? null, total_active_orders: data.order_review?.total_active_orders ?? null },
      opportunities: opportunities ? extended ? opportunities : {
        status: opportunities.status, snapshot_id: opportunities.snapshot_id, discovery_candidates: opportunities.discovery_candidates,
        freshness: opportunities.market_freshness, ranking_coverage: opportunities.ranking_coverage,
        recommendation_expires_at: opportunities.recommendation_expires_at ?? null,
        total_suggested_commitment_isk: opportunities.total_committed_isk, items: opportunities.selected?.map((row) => ({
          type_id: row.type_id, name: row.name, quantity: row.quantity, maximum_total_committed_isk: row.total_committed_isk,
          pessimistic_profit_isk: row.scenario_prices_and_profit.pessimistic.net_profit_isk,
          base_profit_isk: row.scenario_prices_and_profit.base.net_profit_isk,
          optimistic_profit_isk: row.scenario_prices_and_profit.optimistic.net_profit_isk,
          immediate_liquidation_profit_isk: row.immediate_liquidation?.net_profit_if_fully_liquidated_isk ?? null,
          warnings: row.warnings, validation: row.validation && { validation_status: row.validation.validation_status,
            validated_at: row.validation.validated_at, freshness: row.validation.freshness, price_changed: row.validation.price_changed },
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
      warnings, partial_reasons: warnings.map(({ section, code, retry_at, component, recovery }) => ({ section, code, retry_at, component, recovery })),
      partial: warnings.length > 0 || Boolean(data.order_review?.partial) || Boolean(portfolio?.partial)
        || Boolean(opportunities && ['pending', 'loading_regional_snapshot', 'regional_snapshot_failed', 'enriching_index'].includes(opportunities.status)),
      scope_note: 'Personal executions are shown separately in corporation mode. Shared cost basis does not make the personal executions division revenue.' };
  }
}
