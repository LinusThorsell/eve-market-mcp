const pick = (row, keys) => row == null ? row : Object.fromEntries(keys.split(' ').filter((key) => key in row).map((key) => [key, row[key]]));
const profit = (row) => pick(row, 'estimated_unrealized_profit_isk expected_after_tax_proceeds_isk net_profit_isk net_roi break_even_sell_price_isk');
const liquidation = (row) => pick(row, 'status requested_quantity quantity_covered quantity_uncovered proceeds_after_tax_isk acquisition_cost_isk sunk_held_order_fees_isk profit_after_known_sunk_listing_fees_isk');
const scenario = (row) => pick(row, 'sell_unit_price_isk net_profit_isk confidence');
const risk = (row) => pick(row, 'purchase_fill_difficulty bid_to_regional_median_ratio visible_buy_orders visible_sell_orders immediate_liquidation_coverage');
const sizing = (row) => pick(row, 'estimated_regional_units_per_day estimated_regional_participation holding_period_days binding_constraint reduced_for_uncertainty');

function compactValuation(row, reference) {
  if (!row) return null;
  const listed = liquidation(row.listed_liquidation_after_hypothetical_cancellation);
  const combined = liquidation(row.combined_liquidation_after_hypothetical_cancellation);
  const same = listed && combined && JSON.stringify(listed) === JSON.stringify(combined);
  return { ...pick(row, 'historical_median_unit_price_isk gross_historical_value_at_reference_station_isk listed_units_at_other_locations'),
    ...(row.history_freshness && { history_freshness_ref: reference(row.history_freshness) }),
    ...(row.available_hangar_liquidation_at_reference_station && {
      available_hangar_liquidation_at_reference_station: liquidation(row.available_hangar_liquidation_at_reference_station) }),
    ...(listed && { listed_liquidation_after_hypothetical_cancellation: listed }),
    ...(same ? { combined_liquidation_same_as_listed: true } : combined && { combined_liquidation_after_hypothetical_cancellation: combined }),
    ...(row.stock_liquidation_after_collecting_deliveries && {
      stock_liquidation_after_collecting_deliveries: liquidation(row.stock_liquidation_after_collecting_deliveries) }),
  };
}

function sharedFreshness(rows) {
  const freshness_catalog = [];
  const indexes = new Map();
  const ref = (value) => {
    if (!value) return null;
    const key = JSON.stringify(value);
    if (!indexes.has(key)) {
      indexes.set(key, freshness_catalog.length);
      freshness_catalog.push(value);
    }
    return indexes.get(key);
  };
  return { rows: rows(ref), freshness_catalog };
}

export function compactReview(row) {
  return { order: pick(row.order, 'order_id type_id item_name is_buy_order price volume_remain location_id region_id'),
    ...pick(row, 'error_code error retry_at price_competitive better_priced_orders units_on_better_priced_orders same_price_competing_orders same_price_competing_units recommended_reprice_isk estimated_relisting_fee_isk additional_escrow_isk unresolved_ranged_buy_orders next_tick_crosses_visible_order fee_lookup_error name_lookup_error market_freshness'),
    best_competing_price_isk: row.best_competing_order?.price ?? null,
    review: pick(row.economic_review, 'classification reason confidence current_profit_isk repriced_profit_isk profit_change_isk remaining_profit_lost_percent first_observed_noncompetitive_at attributable_historical_relisting_paid_isk'),
    candidate_attribution: row.candidate_attribution,
    market_history: pick(row.market_history, 'average_daily_regional_volume median_daily_price_isk freshness error_code error') };
}

export function compact(summaryType, data, detail) {
  if (detail !== 'summary') return data;
  if (summaryType === 'scan') {
    const { rows, freshness_catalog } = sharedFreshness((reference) => ({ items: data.items.map((row) => ({
      ...pick(row, 'type_id name proposed_buy_isk proposed_sell_isk suggested_quantity maximum_total_committed_isk net_profit_isk net_roi_on_initial_capital net_roi_on_committed_capital ranking_score warnings validation_status unresolved_ranged_buy_orders'),
      history_freshness_ref: reference(row.history_freshness),
      sizing: sizing(row.sizing),
      risk: risk(row.fill_evidence),
      pessimistic_profit_isk: row.scenarios.pessimistic.net_profit_isk,
      pessimistic_sell_isk: row.scenarios.pessimistic.sell_unit_price_isk,
      base_sell_isk: row.scenarios.base.sell_unit_price_isk,
      optimistic_profit_isk: row.scenarios.optimistic.net_profit_isk,
      base_confidence: row.scenarios.base.confidence,
      immediate_liquidation: pick(row.scenarios.immediate_liquidation, 'quantity_covered net_isk net_profit_if_fully_liquidated_isk'),
    })), watchlist: (data.watchlist ?? []).map((row) => ({
      ...pick(row, 'type_id name proposed_buy_isk proposed_sell_isk ask_deviation_percent historical_median_isk reason base_net_roi base_profit_isk pessimistic_profit_isk optimistic_profit_isk warnings'),
      history_freshness_ref: reference(row.history_freshness),
      signal: pick(row.signal, 'evidence_strength execution_price_change_3d_percent recent_to_baseline_volume_ratio recent_prices_support_ask'),
    })) }));
    const { rejected_examples, intelligence, collection, fees, ...page } = data;
    return { ...page, ...rows, freshness_catalog,
      fees: pick(fees, 'broker_percent sales_tax_percent broker_basis freshness standings_freshness'),
      collection: pick(collection, 'status progress_percent snapshot_age_seconds snapshot_stale next_poll_at last_error'),
      intelligence: pick(intelligence, 'universe next_poll_at paused_for_regional_collection'),
    };
  }
  if (summaryType === 'allocation') {
    const { selected, validations, intelligence, watchlist, ...totals } = data;
    const selectedIds = new Set(selected.map(({ type_id }) => type_id));
    const { rows, freshness_catalog } = sharedFreshness((reference) => validations.map((row) => ({
      ...pick(row, selectedIds.has(row.type_id)
        ? 'type_id validation_status validated_at price_changed eligible_bid_units local_ask_units unresolved_ranges'
        : 'type_id name validation_status reason validated_at retry_at price_changed validated_buy_price_isk validated_sell_price_isk unresolved_ranges'),
      freshness_ref: reference(row.freshness),
    })));
    return { ...totals, validations: rows, freshness_catalog, intelligence: pick(intelligence, 'universe next_poll_at'),
      watchlist: watchlist?.map((row) => pick(row, 'type_id name ask_deviation_percent reason warnings')),
      selected: selected.map((row) => ({
        ...pick(row, 'type_id name quantity proposed_buy_isk initial_cash_isk future_listing_fee_reserve_isk total_committed_isk warnings order_slots_reserved ranking_score'),
        sizing: sizing(row.sizing), risk: risk(row.fill_evidence),
        base_return: pick(row.scenario_prices_and_profit.base, 'net_roi_on_initial_capital net_roi_on_committed_capital net_roi_on_reserved_capital'),
        scenario_prices_and_profit: Object.fromEntries(Object.entries(row.scenario_prices_and_profit).map(([name, value]) => [name, scenario(value)])),
        immediate_liquidation: pick(row.immediate_liquidation, 'quantity_covered net_isk net_profit_if_fully_liquidated_isk'),
      })),
    };
  }
  if (summaryType === 'reviews') {
    const { rows, freshness_catalog } = sharedFreshness((reference) => data.reviews.map((row) => {
      const { market_freshness, market_history, ...review } = compactReview(row);
      return { ...review, market_freshness_ref: reference(market_freshness),
        market_history: market_history && { ...pick(market_history, 'average_daily_regional_volume median_daily_price_isk error_code error'),
          freshness_ref: reference(market_history.freshness) } };
    }));
    return { ...data, reviews: rows, freshness_catalog };
  }
  if (summaryType === 'positions') {
    const { rows, freshness_catalog } = sharedFreshness((reference) => data.positions.map((row) => ({
    ...pick(row, 'type_id item_name available_inventory awaiting_collection active_buy_quantity active_sell_quantity known_escrow_isk known_committed_isk listed_cost_basis_isk cost_basis_confidence'),
    inventory_cost_basis: pick(row.inventory_cost_basis, 'fifo_cost_isk fifo_matched_quantity unknown_basis_quantity'),
    listing: profit(row.listing), future_listing_fee_at_reference_ask_isk: row.stock_at_reference_ask?.estimated_listing_fee_isk ?? null,
    market: { ...pick(row.market, 'status error_code error best_bid_isk best_ask_isk unresolved_ranged_buy_orders'),
      freshness_ref: reference(row.market?.freshness) },
    valuation: compactValuation(row.valuation, reference),
    candidate_attributions: row.candidate_attributions?.length ? row.candidate_attributions : undefined,
    realized_to_date: pick(row.realized_to_date, 'net_realized_profit_isk net_after_allocated_fees_isk cost_basis_confidence'),
    })));
    return { ...data, positions: rows, freshness_catalog };
  }
  if (summaryType === 'portfolio') return {
    ...pick(data, 'character wallet since available_isk capital freshness retained_history name_lookup_error data_quality partial'),
    valuation: data.valuation && { ...pick(data.valuation, 'displayed_listed_orders total_listed_orders quoted_listed_orders known_exposure_isk concentration_by_item concentration_by_category totals note'),
      listed_liquidation_by_location: data.valuation.listed_liquidation_by_location.map((row) => ({
        ...pick(row, 'type_id item_name location_id orders expected_after_tax_listing_proceeds_isk unresolved_ranged_buy_orders'),
        liquidation: liquidation(row.liquidation),
      })) },
    wallet_reconciliation: pick(data.wallet_reconciliation, 'status difference_isk possible_reason missing_records_confirmed'),
    active_orders: data.active_orders.map((row) => ({ ...pick(row, 'order_id type_id item_name is_buy_order price volume_remain fee_lookup_error'),
      proceeds: profit(row.proceeds), candidate_attribution: row.candidate_attribution,
      acquisition: pick(row.acquisition, 'fifo_cost_isk fifo_matched_quantity unknown_basis_quantity confidence historical_listing_fees_remaining_isk') })),
    inventory: { ...pick(data.inventory, 'packaged_hangar_reference_value_isk packaged_deliveries_reference_value_isk packaged_stock_reference_value_isk total_positions unpriced_type_count corporation_deliveries fifo_source'),
      positions: data.inventory.positions.map((row) => pick(row, 'type_id item_name quantity personal_hangar_quantity corporation_deliveries_quantity fifo_cost_isk unknown_basis_quantity reference_value_isk')) },
    realized: pick(data.realized, 'gross_realized_profit_isk net_realized_profit_isk net_after_allocated_fees_isk matched_units unmatched_units gross_market_purchases_isk gross_market_sales_isk unallocated_fees_isk cost_basis_confidence fees_and_escrow_in_period note'),
    order_changes: pick(data.order_changes, 'total_quantity_reductions first_observed_terminal_orders terminal_state_counts pending_count observed_reprices newly_observed_listings note'),
  };
  return { ...data, historical_portfolio_valuation: data.historical_portfolio_valuation?.slice(-7) ?? null,
    products: data.products?.map((row) => pick(row,
    'type_id item_name gross_realized_profit_isk net_realized_profit_isk net_after_allocated_fees_isk cost_basis_confidence unmatched_units net_roi')) ?? data.products };
}
