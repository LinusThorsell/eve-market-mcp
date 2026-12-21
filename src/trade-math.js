export const isk = (value) => Number(value.toFixed(2));

export function marketTick(price, direction) {
  const adjacent = Math.round(price * 100) + direction;
  if (adjacent < 1) return null;
  const tick = 10 ** Math.max(0, Math.floor(Math.log10(adjacent)) - 3);
  return (direction > 0 ? Math.ceil(adjacent / tick) : Math.floor(adjacent / tick)) * tick / 100;
}

export function profitability({ buy_price, sell_price, quantity = 1, sales_tax_percent, buy_broker_percent = 0, sell_broker_percent = 0,
  buy_mode = 'immediate', sell_mode = 'listing', other_cost_isk = 0 }) {
  const buyRate = buy_broker_percent / 100;
  const sellRate = sell_broker_percent / 100;
  const taxRate = sales_tax_percent / 100;
  const buyGross = buy_price * quantity;
  const sales = sell_price * quantity;
  const buyFee = buy_mode === 'listing' ? Math.max(100, buyGross * buyRate) : 0;
  const sellFee = sell_mode === 'listing' ? Math.max(100, sales * sellRate) : 0;
  const capital = buyGross + buyFee + other_cost_isk;
  const net = sales * (1 - taxRate) - sellFee;
  const costBudget = net - other_cost_isk;
  const sellFactor = 1 - taxRate - (sell_mode === 'listing' ? sellRate : 0);
  const breakEven = sellFactor <= 0 ? Infinity : sell_mode === 'listing'
    ? Math.max(capital / sellFactor, (capital + 100) / (1 - taxRate)) : capital / sellFactor;
  const maxBuy = buy_mode === 'listing' ? Math.min(costBudget / (1 + buyRate), costBudget - 100) : costBudget;
  const acquisition = isk(capital);
  const committed = isk(acquisition + isk(sellFee));
  const profit = isk(net - capital);
  return {
    quantity, capital_required_isk: acquisition, initial_acquisition_capital_isk: acquisition,
    total_committed_isk: committed, gross_sales_isk: isk(sales), net_sales_isk: isk(net),
    buy_broker_fee_isk: isk(buyFee), sell_broker_fee_isk: isk(sellFee), sales_tax_isk: isk(sales * taxRate),
    other_cost_isk, net_profit_isk: profit, net_roi: capital > 0 ? (net - capital) / capital : null,
    net_roi_on_initial_capital: acquisition > 0 ? profit / acquisition : null,
    net_roi_on_committed_capital: committed > 0 ? profit / committed : null,
    net_margin_percent: sales > 0 ? 100 * (net - capital) / sales : null,
    break_even_sell_unit_price_isk: Number.isFinite(breakEven) ? Math.ceil(breakEven * 100 / quantity) / 100 : null,
    max_break_even_buy_unit_price_isk: maxBuy > 0 ? Math.floor(maxBuy * 100 / quantity) / 100 : null,
    minimum_break_even_sell_tick_isk: Number.isFinite(breakEven) ? marketTick((Math.ceil(breakEven * 100 / quantity) - 1) / 100, 1) : null,
    maximum_profitable_purchase_tick_isk: maxBuy > 0 ? marketTick(Math.ceil(maxBuy * 100 / quantity) / 100, -1) : null,
  };
}

export function relistFee(order, nextPrice, brokerPercent, discountPercent) {
  if (nextPrice === order.price) return 0;
  const rate = brokerPercent / 100;
  const old = order.price * order.volume_remain;
  const next = nextPrice * order.volume_remain;
  return isk(Math.max(100, rate * (Math.max(0, next - old) + (1 - discountPercent / 100) * next)));
}

export function historyStats(daily, days) {
  const ascending = [...daily].sort((a, b) => a.date.localeCompare(b.date));
  const prices = ascending.map(({ average }) => average).filter((price) => price > 0);
  const sorted = [...prices].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const mean = prices.reduce((a, b) => a + b, 0) / prices.length;
  return {
    average_daily_regional_volume: daily.reduce((total, row) => total + row.volume, 0) / days,
    median_daily_price_isk: prices.length ? isk((sorted[middle] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2) : null,
    price_change_percent: prices.length > 1 ? 100 * (prices.at(-1) / prices[0] - 1) : null,
    daily_price_volatility_percent: prices.length > 1
      ? 100 * Math.sqrt(prices.reduce((total, price) => total + (price - mean) ** 2, 0) / prices.length) / mean : null,
  };
}
