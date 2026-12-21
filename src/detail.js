const pick = (row, keys) => row == null ? row : Object.fromEntries(keys.split(' ').filter((key) => key in row).map((key) => [key, row[key]]));
const profit = (row) => pick(row, 'estimated_unrealized_profit_isk expected_after_tax_proceeds_isk net_profit_isk net_roi break_even_sell_price_isk');
const depth = (row) => row && { ...pick(row, 'status error error_code best_bid_isk best_ask_isk unresolved_ranged_buy_orders freshness'),
  immediate_liquidation: pick(row.immediate_liquidation, 'quantity_covered quantity_uncovered net_isk sales_tax_isk') };

export function compactReview(row) {
  return { order: pick(row.order, 'order_id type_id item_name is_buy_order price volume_remain location_id region_id'),
    ...pick(row, 'error_code error retry_at price_competitive better_priced_orders units_on_better_priced_orders same_price_competing_orders same_price_competing_units recommended_reprice_isk estimated_relisting_fee_isk additional_escrow_isk unresolved_ranged_buy_orders next_tick_crosses_visible_order fee_lookup_error name_lookup_error market_freshness'),
    best_competing_price_isk: row.best_competing_order?.price ?? null,
    review: row.economic_review,
    market_history: pick(row.market_history, 'average_daily_regional_volume median_daily_price_isk freshness error_code error') };
}

export function compact(summaryType, data, detail) {
  if (detail !== 'summary') return data;
  if (summaryType === 'reviews') return { ...data, reviews: data.reviews.map(compactReview) };
  if (summaryType === 'positions') return { ...data, positions: data.positions.map((row) => ({
    ...pick(row, 'type_id item_name available_inventory awaiting_collection active_buy_quantity active_sell_quantity known_escrow_isk known_committed_isk listed_cost_basis_isk cost_basis_confidence'),
    inventory_cost_basis: pick(row.inventory_cost_basis, 'fifo_cost_isk fifo_matched_quantity unknown_basis_quantity'),
    listing: profit(row.listing), future_listing_fee_at_reference_ask_isk: row.stock_at_reference_ask?.estimated_listing_fee_isk ?? null,
    market: depth(row.market), valuation: row.valuation,
    realized_to_date: pick(row.realized_to_date, 'net_realized_profit_isk net_after_allocated_fees_isk cost_basis_confidence'),
  })) };
  if (summaryType === 'portfolio') return {
    ...pick(data, 'character wallet since available_isk capital freshness retained_history name_lookup_error valuation'),
    wallet_reconciliation: pick(data.wallet_reconciliation, 'status difference_isk possible_reason missing_records_confirmed'),
    active_orders: data.active_orders.map((row) => ({ ...pick(row, 'order_id type_id item_name is_buy_order price volume_remain fee_lookup_error'),
      proceeds: profit(row.proceeds), liquidation: depth(row.liquidation),
      acquisition: pick(row.acquisition, 'fifo_cost_isk fifo_matched_quantity unknown_basis_quantity confidence historical_listing_fees_remaining_isk') })),
    inventory: { ...pick(data.inventory, 'packaged_hangar_reference_value_isk packaged_deliveries_reference_value_isk packaged_stock_reference_value_isk total_positions unpriced_type_count corporation_deliveries fifo_source'),
      positions: data.inventory.positions.map((row) => pick(row, 'type_id item_name quantity personal_hangar_quantity corporation_deliveries_quantity fifo_cost_isk unknown_basis_quantity reference_value_isk')) },
    realized: pick(data.realized, 'gross_realized_profit_isk net_realized_profit_isk net_after_allocated_fees_isk matched_units unmatched_units gross_market_purchases_isk gross_market_sales_isk unallocated_fees_isk cost_basis_confidence fees_and_escrow_in_period note'),
    order_changes: pick(data.order_changes, 'total_quantity_reductions first_observed_terminal_orders terminal_state_counts pending_count note'),
  };
  return { ...data, historical_portfolio_valuation: data.historical_portfolio_valuation?.slice(-7) ?? null,
    products: data.products?.map((row) => pick(row,
    'type_id item_name gross_realized_profit_isk net_realized_profit_isk net_after_allocated_fees_isk cost_basis_confidence unmatched_units net_roi')) ?? data.products };
}
