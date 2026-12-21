import { time } from './config.js';

const feeTypes = new Set(['brokers_fee', 'transaction_tax', 'market_provider_tax', 'market_security_tax']);
const relist = /\b(?:relist(?:ing|ed)?|modif(?:ied|ying|ication))\b/i;
const cents = (isk) => Math.round(100 * isk);
const isk = (value) => Math.round(value) / 100;
const decimal = /^\d+$/;
const validTrade = (trade) => trade.is_personal !== false && Number.isSafeInteger(trade.quantity) && trade.quantity > 0
  && Number.isFinite(trade.unit_price) && Number.isFinite(Date.parse(trade.date));

export const oldestFirst = (a, b) => Date.parse(a.date) - Date.parse(b.date)
  || String(a.transaction_id ?? a.id).length - String(b.transaction_id ?? b.id).length
  || String(a.transaction_id ?? a.id).localeCompare(String(b.transaction_id ?? b.id));

function uniqueBy(rows, idOf) {
  const seen = new Set();
  return rows.filter((row) => {
    const id = idOf(row);
    if (id == null) return true;
    const key = String(id);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function add(map, key, value) {
  const rows = map.get(key) ?? [];
  rows.push(value);
  map.set(key, rows);
}

const orderKey = (row) => `${row.type_id}:${row.location_id}:${Boolean(row.is_buy_order ?? row.is_buy)}`;
const isTax = (entry) => entry.ref_type === 'transaction_tax' || entry.ref_type === 'market_security_tax';
const identifyFee = (entry) => ({ amount: -cents(entry.amount ?? 0), tax: isTax(entry), relist: entry.ref_type === 'brokers_fee' && relist.test(entry.description ?? '') });

function orderIndex(rows) {
  const orders = new Map();
  const byMarket = new Map();
  for (const row of rows) {
    if (!row.order_id || !Number.isSafeInteger(row.volume_total) || row.volume_total <= 0) continue;
    const id = String(row.order_id);
    const order = orders.get(id) ?? { id, observations: [], filled: 0 };
    order.observations.push(row);
    orders.set(id, order);
  }
  for (const order of orders.values()) {
    order.observations.sort((a, b) => Date.parse(a.issued) - Date.parse(b.issued));
    order.first = order.observations[0];
    order.terminal = order.observations.findLast((row) => row.state) ?? null;
    order.capacity = order.observations.reduce((capacity, row) => Math.max(capacity, row.volume_total - row.volume_remain,
      row.first_missing_at ? row.volume_total : 0), 0);
    add(byMarket, orderKey(order.first), order);
  }
  return { orders, byMarket };
}

function matchOrder(trade, index) {
  if (trade.order_id != null) {
    const order = index.orders.get(String(trade.order_id));
    return order && orderKey(order.first) === orderKey(trade) ? order : null;
  }
  const date = Date.parse(trade.date);
  const candidates = (index.byMarket.get(orderKey(trade)) ?? []).filter((order) => {
    const matching = order.observations.findLast((row) => Date.parse(row.issued) <= date);
    return matching && matching.price === trade.unit_price && (!matching.first_missing_at || date <= Date.parse(matching.first_missing_at)) &&
      (!matching.duration || date <= Date.parse(matching.issued) + matching.duration * time.day)
      && order.capacity >= order.filled + trade.quantity;
  });
  return candidates.length === 1 ? candidates[0] : null;
}

function nearbySale(entry, byReference) {
  if (!isTax(entry) || !decimal.test(String(entry.id))) return null;
  const candidates = new Set();
  const ref = BigInt(entry.id);
  for (let gap = -2n; gap <= 2n; gap += 1n) {
    for (const trade of byReference.get(String(ref + gap)) ?? []) {
      if (!trade.is_buy && Math.abs(Date.parse(entry.date) - Date.parse(trade.date)) <= time.second
          && (!entry.first_party_id || !trade.client_id || entry.first_party_id !== trade.client_id)) candidates.add(trade);
    }
  }
  return candidates.size === 1 ? [...candidates][0] : null;
}

function listingOrder(entry, orders, characterId) {
  if (entry.ref_type !== 'brokers_fee' || relist.test(entry.description ?? '') || !characterId) return null;
  if (![entry.first_party_id, entry.second_party_id].some((id) => String(id) === String(characterId))) return null;
  const candidates = [...orders.values()].filter(({ first }) => {
    const amount = -(entry.amount ?? 0);
    return Math.abs(Date.parse(first.issued) - Date.parse(entry.date)) <= time.second
      && amount >= 100 && amount <= Math.max(100, first.price * first.volume_total * 0.1);
  });
  return candidates.length === 1 ? candidates[0] : null;
}

function priceFees(transactions, journal, since, orderRows, characterId) {
  const byId = new Map();
  const byReference = new Map();
  for (const trade of transactions) {
    add(byId, String(trade.transaction_id), trade);
    if (trade.journal_ref_id != null) add(byReference, String(trade.journal_ref_id), trade);
  }
  const index = orderIndex(orderRows ?? []);
  const tradeFees = new Map();
  const orderFees = new Map();
  const relistingByOrder = new Map();
  const charges = [];
  const period = { broker_fees_isk: 0, sales_taxes_isk: 0, provider_fees_isk: 0, net_escrow_movements_isk: 0,
    identified_relisting_fees_isk: 0, unallocated_fees_isk: 0, unallocated_fee_count: 0, unknown_fee_amount_count: 0 };
  for (const entry of uniqueBy(journal, ({ id }) => id)) {
    const amount = cents(entry.amount ?? 0);
    const inPeriod = entry.date >= since;
    if (inPeriod && entry.ref_type === 'market_escrow') period.net_escrow_movements_isk += amount;
    if (!feeTypes.has(entry.ref_type)) continue;
    if (!Number.isFinite(entry.amount)) {
      if (inPeriod) {
        period.unknown_fee_amount_count += 1;
        period.unallocated_fee_count += 1;
      }
      continue;
    }
    const fee = identifyFee(entry);
    const field = fee.tax ? 'sales_taxes_isk' : entry.ref_type === 'brokers_fee' ? 'broker_fees_isk' : 'provider_fees_isk';
    const context = String(entry.context_id);
    const direct = entry.context_id_type === 'market_transaction_id'
      ? new Set([...(byId.get(context) ?? []), ...(byReference.get(context) ?? [])]) : null;
    const linkedTrade = direct?.size === 1 ? [...direct][0] : null;
    const inferredTrade = !linkedTrade && !entry.context_id ? nearbySale(entry, byReference) : null;
    const linkedOrder = entry.context_id_type === 'market_order_id' ? index.orders.get(context) : null;
    const inferredOrder = !linkedTrade && !linkedOrder && !entry.context_id ? listingOrder(entry, index.orders, characterId) : null;
    const order = linkedOrder ?? inferredOrder;
    const trade = linkedTrade ?? inferredTrade;
    if (linkedOrder && fee.relist) relistingByOrder.set(linkedOrder.id, (relistingByOrder.get(linkedOrder.id) ?? 0) + fee.amount);
    let orderUnits = order?.first.volume_total;
    if (order && fee.relist) {
      orderUnits = order.observations.reduce((remaining, row) =>
        Math.abs(Date.parse(row.issued) - Date.parse(entry.date)) <= time.second ? Math.max(remaining, row.volume_remain) : remaining, 0);
    }
    if (trade) add(tradeFees, trade, { ...fee, confidence: linkedTrade ? 'exact' : 'inferred' });
    else if (order && orderUnits > 0) {
      add(orderFees, order.id, { ...fee, units: orderUnits, date: entry.date, confidence: linkedOrder ? 'exact' : 'inferred' });
    } else if (inPeriod) {
      period.unallocated_fees_isk += fee.amount;
      period.unallocated_fee_count += 1;
    }
    if (inPeriod) {
      period[field] += fee.amount;
      if (fee.relist) period.identified_relisting_fees_isk += fee.amount;
      charges.push({ date: entry.date, field, amount: isk(fee.amount), is_relisting: fee.relist });
    }
  }
  return { index, tradeFees, orderFees, relistingByOrder, charges, fees: Object.fromEntries(Object.entries(period)
    .map(([key, value]) => [key, key.endsWith('_isk') ? isk(value) : value])) };
}

function takeFees(trade, model) {
  const direct = model.tradeFees.get(trade) ?? [];
  const order = matchOrder(trade, model.index);
  const distributed = [];
  if (order) {
    order.filled += trade.quantity;
    for (const fee of model.orderFees.get(order.id) ?? []) {
      if (fee.date > trade.date) continue;
      const units = Math.min(trade.quantity, fee.units - (fee.allocated ?? 0));
      if (units <= 0) continue;
      fee.allocated = (fee.allocated ?? 0) + units;
      distributed.push({ ...fee, amount: fee.amount * units / fee.units, confidence: trade.order_id ? fee.confidence : 'inferred' });
    }
  }
  const result = { commission: 0, tax: 0, relist: 0, taxObserved: false, commissionObserved: false, inferred: false };
  for (const fee of [...direct, ...distributed]) {
    if (fee.tax) { result.tax += fee.amount; result.taxObserved = true; }
    else if (fee.relist) result.relist += fee.amount;
    else { result.commission += fee.amount; result.commissionObserved = true; }
    result.inferred ||= fee.confidence !== 'exact';
  }
  return result;
}

function takeLots(lots, quantity, start = 0) {
  let remaining = quantity;
  const matched = [];
  for (let index = start; index < lots.length && remaining; index += 1) {
    const lot = lots[index];
    const units = Math.min(lot.quantity, remaining);
    if (!units) continue;
    matched.push({ ...lot, quantity: units });
    lot.quantity -= units;
    remaining -= units;
  }
  return { lots: matched, remaining };
}

function lotTotals(lots) {
  return lots.reduce((total, lot) => {
    total.gross += (lot.gross ?? lot.cost) * lot.quantity;
    total.fees += (lot.fees ?? 0) * lot.quantity;
    total.relist += (lot.relist ?? 0) * lot.quantity;
    total.cost += lot.cost * lot.quantity;
    total.quantity += lot.quantity;
    return total;
  }, { gross: 0, fees: 0, relist: 0, cost: 0, quantity: 0 });
}

function rollupSales(events, unallocated) {
  const byType = new Map();
  for (const event of events) add(byType, event.type_id, event);
  return [...byType].map(([type_id, rows]) => ({ type_id, ...summarizeSales(rows, unallocated) }));
}

export function summarizeSales(rows, unallocated = false) {
  const total = (field) => Math.round(rows.reduce((sum, row) => sum + (row[field] ?? 0), 0) * 100) / 100;
  const matched = total('matched_units');
  const unmatched = total('unmatched_units');
  const gross = matched ? total('gross_realized_profit_isk') : null;
  const allocatedNet = matched ? total('net_after_allocated_fees_isk') : null;
  const taxesUnknown = rows.some((row) => row.matched_units && !row.tax_observed);
  const complete = matched > 0 && !unmatched && !taxesUnknown && !unallocated && rows.every((row) => row.fees_complete);
  const inferred = rows.some((row) => row.cost_basis_confidence === 'estimated');
  return {
    completed_sale_count: rows.length, sold_units: total('sold_units'), matched_units: matched, unmatched_units: unmatched,
    sales_proceeds_isk: total('sales_proceeds_isk'), matched_acquisition_cost_isk: total('matched_acquisition_cost_isk'),
    matched_sales_fees_isk: total('matched_sales_fees_isk'),
    gross_realized_profit_isk: gross, allocated_acquisition_fees_isk: total('allocated_acquisition_fees_isk'),
    allocated_sale_fees_isk: total('allocated_sale_fees_isk'), sales_taxes_isk: taxesUnknown ? null : total('sales_taxes_isk'),
    observed_sales_taxes_isk: total('sales_taxes_isk'), allocated_relisting_fees_isk: total('allocated_relisting_fees_isk'),
    net_after_allocated_fees_isk: allocatedNet, net_realized_profit_isk: complete ? allocatedNet : null,
    estimated_net_realized_profit_isk: matched && !unmatched && !taxesUnknown ? allocatedNet : null,
    realized_profit_on_matched_units_isk: allocatedNet ?? 0,
    cost_basis_confidence: !matched ? 'unknown' : unmatched ? 'partial' : inferred || !complete ? 'estimated' : 'exact',
    fees_fully_allocated: complete,
    average_holding_seconds: matched ? total('holding_unit_seconds') / matched : null,
  };
}

export function reconcile(transactions, journal, since, personalRecords, options = {}) {
  const primary = uniqueBy(transactions.filter(validTrade), ({ transaction_id }) => transaction_id);
  const main = priceFees(primary, journal, since, options.orders, options.characterId);
  const sourceModels = [{ wallet: options.wallet ?? 'selected', model: main }];
  let unallocated = main.fees.unallocated_fee_count > 0;
  let stream = primary.map((trade) => ({ trade, model: main, wallet: options.wallet ?? 'selected', report: true }));
  if (personalRecords) {
    const ids = new Set(primary.map(({ transaction_id }) => String(transaction_id)));
    const personal = uniqueBy(personalRecords.transactions.filter((trade) => validTrade(trade) && !ids.has(String(trade.transaction_id))), ({ transaction_id }) => transaction_id);
    const extra = priceFees(personal, personalRecords.journal, since, options.personalOrders, options.characterId);
    unallocated ||= extra.fees.unallocated_fee_count > 0;
    stream = stream.concat(personal.map((trade) => ({ trade, model: extra, wallet: { mode: 'personal', attribution: 'Character wallet activity' }, report: false })));
  }
  for (const source of options.additionalSources ?? []) {
    const valid = uniqueBy(source.transactions.filter(validTrade), ({ transaction_id }) => transaction_id);
    const model = priceFees(valid, source.journal, since, source.orders, source.characterId);
    unallocated ||= model.fees.unallocated_fee_count > 0;
    stream.push(...valid.map((trade) => ({ trade, model, wallet: source.wallet, report: true })));
    sourceModels.push({ wallet: source.wallet, model });
  }
  const pools = new Map();
  const sales = [];
  const periodStart = Date.parse(since);
  const capitalFor = (lot, through) => lot.cost * lot.quantity * Math.max(0, through - Math.max(periodStart, Date.parse(lot.date))) / time.day;
  let capitalDays = 0;
  for (const { trade, model, wallet, report } of stream.sort((a, b) => oldestFirst(a.trade, b.trade))) {
    const { quantity, unit_price, type_id } = trade;
    if (!pools.has(type_id)) pools.set(type_id, { lots: [], head: 0 });
    const pool = pools.get(type_id);
    const fees = takeFees(trade, model);
    const price = cents(unit_price);
    if (trade.is_buy) {
      const acquisition = (fees.commission + fees.tax) / quantity;
      pool.lots.push({ quantity, gross: price, fees: acquisition, relist: fees.relist / quantity,
        cost: price + acquisition + fees.relist / quantity, date: trade.date, transaction_id: String(trade.transaction_id),
        wallet, location_id: trade.location_id, fees_complete: fees.commissionObserved, confidence: fees.inferred ? 'inferred' : 'exact' });
      continue;
    }
    const used = takeLots(pool.lots, quantity, pool.head);
    for (const lot of used.lots) capitalDays += capitalFor(lot, Date.parse(trade.date));
    while (pool.head < pool.lots.length && !pool.lots[pool.head].quantity) pool.head += 1;
    if (!report || trade.date < since) continue;
    const totals = lotTotals(used.lots);
    const fraction = totals.quantity / quantity;
    const gross = price * totals.quantity - totals.gross;
    const net = gross - totals.fees - totals.relist - (fees.commission + fees.tax + fees.relist) * fraction;
    sales.push({ type_id, date: trade.date, transaction_id: String(trade.transaction_id), wallet,
      sold_units: quantity, matched_units: totals.quantity, unmatched_units: used.remaining,
      sales_proceeds_isk: isk(price * quantity), matched_acquisition_cost_isk: isk(totals.cost),
      matched_sales_fees_isk: isk((fees.commission + fees.tax + fees.relist) * fraction),
      gross_realized_profit_isk: fraction ? isk(gross) : null, allocated_acquisition_fees_isk: isk(totals.fees),
      allocated_sale_fees_isk: isk(fees.commission * fraction), sales_taxes_isk: isk(fees.tax * fraction),
      observed_transaction_tax_isk: fees.taxObserved ? isk(fees.tax) : null,
      observed_sale_charges_isk: fees.taxObserved || fees.commissionObserved ? isk(fees.tax + fees.commission + fees.relist) : null,
      allocated_relisting_fees_isk: isk(totals.relist + fees.relist * fraction), net_after_allocated_fees_isk: fraction ? isk(net) : null,
      tax_observed: fees.taxObserved, fees_complete: fees.commissionObserved && used.lots.every((lot) => lot.fees_complete),
      cost_basis_confidence: !fraction ? 'unknown' : used.remaining ? 'partial' : personalRecords || options.additionalSources?.length
        || fees.inferred || used.lots.some((lot) => lot.confidence !== 'exact') ? 'estimated' : 'exact',
      holding_unit_seconds: used.lots.reduce((sum, lot) => sum + lot.quantity * (Date.parse(trade.date) - Date.parse(lot.date)) / time.second, 0) });
  }
  let terminalCharges = 0;
  let deferredCharges = 0;
  const deferredByOrder = new Map();
  for (const [id, fees] of main.orderFees) {
    for (const fee of fees) {
      const unfilled = fee.amount * (fee.units - (fee.allocated ?? 0)) / fee.units;
      if (main.index.orders.get(id).terminal) terminalCharges += unfilled;
      else {
        deferredCharges += unfilled;
        deferredByOrder.set(id, (deferredByOrder.get(id) ?? 0) + unfilled);
      }
    }
  }
  const lots = new Map([...pools].map(([type, pool]) => [type, pool.lots.slice(pool.head)]));
  const now = Date.now();
  for (const pool of lots.values()) for (const lot of pool) capitalDays += capitalFor(lot, now);
  return { products: rollupSales(sales, unallocated), sales, lots, unallocated, known_inventory_isk_days: isk(capitalDays),
    order_fee_balance: new Map([...deferredByOrder].map(([id, value]) => [id, isk(value)])),
    order_relisting_paid: new Map([...main.relistingByOrder].map(([id, value]) => [id, isk(value)])),
    ...(options.additionalSources && { source_fees: sourceModels.map(({ wallet, model }) => ({ wallet, fees: model.fees })) }),
    journal_charges: main.charges,
    fees: { ...main.fees, unrecovered_terminal_order_fees_isk: isk(terminalCharges), deferred_order_fees_isk: isk(deferredCharges) } };
}

export function inventoryBasis(lots, quantity) {
  const { lots: taken, remaining } = takeLots((lots ?? []).map((lot) => ({ ...lot })), quantity);
  const total = lotTotals(taken);
  return { fifo_matched_quantity: total.quantity, unknown_basis_quantity: remaining, fifo_cost_isk: total.quantity ? isk(total.cost) : null };
}

export function reserveListingBasis(lots, orders) {
  const rest = new Map([...lots].map(([type, pool]) => [type, pool.map((lot) => ({ ...lot }))]));
  const byOrder = new Map();
  const listings = orders.filter((order) => !order.is_buy_order && order.volume_remain > 0);
  listings.sort((a, b) => a.issued.localeCompare(b.issued) || String(a.order_id).localeCompare(String(b.order_id)));
  for (const order of listings) {
    const { lots: matched, remaining } = takeLots(rest.get(order.type_id) ?? [], order.volume_remain);
    const total = lotTotals(matched);
    byOrder.set(order.order_id, {
      fifo_matched_quantity: total.quantity, unknown_basis_quantity: remaining,
      fifo_cost_isk: total.quantity ? isk(total.cost) : null,
      average_acquisition_cost_isk: total.quantity ? isk(total.cost / total.quantity) : null,
      allocated_acquisition_fees_isk: total.quantity ? isk(total.fees + total.relist) : null,
      confidence: !total.quantity ? 'unknown' : remaining ? 'partial' : 'estimated',
      provenance: 'Remaining FIFO purchases assigned once, in listing order by item type.',
      lots: matched.map((lot) => ({ transaction_id: lot.transaction_id, acquired_at: lot.date, wallet: lot.wallet,
        quantity: lot.quantity, purchase_price_per_unit_isk: isk(lot.gross),
        allocated_fees_isk: isk((lot.fees + lot.relist) * lot.quantity), fee_coverage: lot.fees_complete ? 'observed' : 'unknown',
        fee_attribution: lot.confidence })),
    });
  }
  return { rest, byOrder };
}
