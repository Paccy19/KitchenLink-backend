const mongoose = require('mongoose');
const ApiError = require('../../utils/ApiError');
const models = require('../../models');
const moduleService = require('./moduleService');
const access = require('../../config/kitchenAccess');
const { MINUTE_MS, HOUR_MS, DAY_MS, KIGALI_OFFSET_HOURS } = require('../../utils/time');
const { quantityLabel } = require('../../utils/productUnits');
const storeService = require('./storeService');
const activityService = require('./activityService');

/**
 * Preview-first reports (KITCHEN_MODULES.md §3). One function builds a report
 * for a category and a period; the preview, the PDF, the Excel file and a
 * saved snapshot are all made from that same object, so an export always
 * shows exactly what was reviewed. The existing Reports page
 * (reportService) is unchanged.
 *
 * Revenue policy (one place, `recognise*` below):
 *  - an order counts when it is paid and not cancelled: its dishes and its
 *    store products (one order holds both), never the delivery fee (the rider's);
 *  - programme fees count as paid on their bills (Invoice kind 'programme'), less refunds;
 *  - net sales = gross − discounts − refunds. Pending, unpaid and cancelled
 *    orders are listed with their state, never added to revenue.
 */
const { ObjectId } = mongoose.Types;
const OFFSET_MS = KIGALI_OFFSET_HOURS * HOUR_MS; // Rwanda (UTC+2)
const RECORD_CAP = 10000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/* ------------------------------------------------------------ periods */

const PERIODS = [
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: 'this_week', label: 'This week' },
  { key: 'this_month', label: 'This month' },
  { key: 'this_year', label: 'This year' },
  { key: 'lifetime', label: 'Lifetime' },
  { key: 'date', label: 'One day' },
  { key: 'range', label: 'Date range' },
];

const local = (d) => new Date(d.getTime() + OFFSET_MS);
const fromLocal = (y, m, d) => new Date(Date.UTC(y, m, d) - OFFSET_MS);
const ymd = (d) => local(d).toISOString().slice(0, 10);
const dayLabel = (d) => {
  const l = local(d);
  return `${l.getUTCDate()} ${MONTHS[l.getUTCMonth()]} ${l.getUTCFullYear()}`;
};
const parseYmd = (raw, field) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(raw || ''));
  if (!m) throw ApiError.badRequest(`${field} must be a date (YYYY-MM-DD).`, { [field]: 'expected YYYY-MM-DD' });
  const d = fromLocal(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (ymd(d) !== m[0]) throw ApiError.badRequest(`${field} is not a real date.`, { [field]: 'invalid date' });
  return d;
};

/** { key, label, start (inclusive, null = beginning), end (exclusive) } in Rwanda time. */
function parsePeriod(query = {}, now = new Date()) {
  const key = String(query.period || 'this_month');
  const l = local(now);
  const y = l.getUTCFullYear();
  const m = l.getUTCMonth();
  const d = l.getUTCDate();
  const tomorrow = fromLocal(y, m, d + 1);
  switch (key) {
    case 'today':
      return { key, label: `Today, ${dayLabel(now)}`, start: fromLocal(y, m, d), end: tomorrow };
    case 'yesterday': {
      const s = fromLocal(y, m, d - 1);
      return { key, label: `Yesterday, ${dayLabel(s)}`, start: s, end: fromLocal(y, m, d) };
    }
    case 'this_week': {
      const weekday = (l.getUTCDay() + 6) % 7; // Monday first
      const s = fromLocal(y, m, d - weekday);
      return { key, label: `This week (${dayLabel(s)} – ${dayLabel(now)})`, start: s, end: tomorrow };
    }
    case 'this_month':
      return { key, label: `This month (${MONTHS[m]} ${y})`, start: fromLocal(y, m, 1), end: tomorrow };
    case 'this_year':
      return { key, label: `This year (${y})`, start: fromLocal(y, 0, 1), end: tomorrow };
    case 'lifetime':
      return { key, label: 'Lifetime', start: null, end: tomorrow };
    case 'date': {
      const s = parseYmd(query.date, 'date');
      if (s >= tomorrow) throw ApiError.badRequest('That day is in the future.', { date: 'in the future' });
      return { key, label: dayLabel(s), start: s, end: new Date(s.getTime() + DAY_MS) };
    }
    case 'range': {
      const s = parseYmd(query.from, 'from');
      const e = parseYmd(query.to, 'to');
      if (e < s) throw ApiError.badRequest('The end date is before the start date.', { to: 'before from' });
      if (s >= tomorrow || e >= tomorrow) throw ApiError.badRequest('A report cannot cover future dates.', { to: 'in the future' });
      return { key, label: `${dayLabel(s)} – ${dayLabel(e)}`, start: s, end: new Date(e.getTime() + DAY_MS) };
    }
    default:
      throw ApiError.badRequest('That is not a report period.', { period: `expected one of: ${PERIODS.map((p) => p.key).join(', ')}` });
  }
}

const inPeriod = (field, period) => ({ [field]: { ...(period.start ? { $gte: period.start } : {}), $lt: period.end } });
const within = (date, period) => date && (!period.start || date >= period.start) && date < period.end;

/** Buckets for a chart over time: days (≤ 62 days), months, else years. */
function bucketer(period, firstDate) {
  const start = period.start || firstDate || period.end;
  const days = (period.end - start) / DAY_MS;
  if (days <= 62) return { unit: 'day', key: (d) => ymd(d), label: (k) => `${Number(k.slice(8))} ${MONTHS[Number(k.slice(5, 7)) - 1]}` };
  if (days <= 800) return { unit: 'month', key: (d) => ymd(d).slice(0, 7), label: (k) => `${MONTHS[Number(k.slice(5, 7)) - 1]} ${k.slice(0, 4)}` };
  return { unit: 'year', key: (d) => ymd(d).slice(0, 4), label: (k) => k };
}

function series(rows, period, dateOf, valueOf) {
  const b = bucketer(period, rows.length ? rows.reduce((min, r) => (dateOf(r) < min ? dateOf(r) : min), dateOf(rows[0])) : null);
  const map = new Map();
  for (const r of rows) {
    const k = b.key(dateOf(r));
    map.set(k, (map.get(k) || 0) + valueOf(r));
  }
  return [...map.entries()].sort(([a], [c]) => a.localeCompare(c)).map(([k, v]) => ({ label: b.label(k), value: v }));
}

const sumBy = (rows, keyOf, valueOf = () => 1) => {
  const map = new Map();
  for (const r of rows) {
    const k = keyOf(r) || 'Other';
    map.set(k, (map.get(k) || 0) + valueOf(r));
  }
  return [...map.entries()].map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value);
};

/* ------------------------------------------------------------ money policy */

const ORDER_CLASS_LABEL = {
  completed: 'Completed', in_progress: 'Paid, in progress', pending: 'Pending', unpaid: 'Unpaid (in person)', partially_paid: 'Partially paid', cancelled: 'Cancelled', refunded: 'Refunded',
};

/** The state of a food order for money purposes. */
function orderClass(o) {
  if (o.payment_status === 'refunded') return 'refunded';
  if (o.status === 'cancelled') return 'cancelled';
  if (o.payment_status === 'paid') return ['delivered', 'completed'].includes(o.status) ? 'completed' : 'in_progress';
  if ((o.amount_paid_rwf || 0) > 0) return 'partially_paid';
  return o.payment_method === 'in_person' ? 'unpaid' : 'pending';
}

/** Whether an order's lines count as revenue: paid and not cancelled. */
const recognised = (o) => o.payment_status === 'paid' && o.status !== 'cancelled';
const liveItems = (o) => (o.items || []).filter((i) => i.service_status !== 'cancelled');
/** What an order adds to revenue: its items (dishes and store products), never the delivery fee. */
const recogniseOrder = (o) => (recognised(o) ? o.subtotal_rwf || 0 : 0);
/** The part of that from store products (Product store module). */
const recogniseProducts = (o) => (recognised(o) ? liveItems(o).filter((i) => i.item_type === 'product').reduce((s, i) => s + (i.subtotal_rwf || 0), 0) : 0);
const IN_PERSON_LABEL = Object.fromEntries(access.IN_PERSON_METHODS.map((m) => [m.id, m.label]));
const PAYMENT_METHOD_LABEL = { mobile_money: 'Mobile money', cash: 'Cash', card: 'Card', other: 'Other', in_person: 'In person', bank_transfer: 'Bank transfer', ekash: 'eKash', wallet: 'Wallet' };
const methodName = (m) => PAYMENT_METHOD_LABEL[m] || IN_PERSON_LABEL[m] || m || 'Other';

/* ------------------------------------------------------------ categories */

const CATEGORIES = [
  { key: 'sales', label: 'Sales & revenue', permissions: ['reports.sales', 'reports.financial', 'finance.revenue'] },
  { key: 'orders', label: 'Orders', permissions: ['reports.orders', 'orders.history'] },
  { key: 'transactions', label: 'Financial transactions', advanced: true, permissions: ['reports.financial', 'finance.transactions', 'reports.payments'] },
  { key: 'cashier', label: 'Cashier & till reconciliation', advanced: true, permissions: ['invoices.cashier_reports', 'reports.payments'] },
  { key: 'inventory', label: 'Inventory', advanced: true, permissions: ['reports.inventory', 'inventory.reports'] },
  { key: 'staff', label: 'Staff performance', advanced: true, permissions: ['reports.employees', 'staff.view_performance'] },
  { key: 'bookings', label: 'Bookings', advanced: true, permissions: ['reservations.view'] },
  { key: 'programmes', label: 'Programmes & cohorts', advanced: true, module: 'programmes', permissions: ['programmes.view'] },
  { key: 'products', label: 'Product sales', advanced: true, module: 'store', permissions: ['products.view', 'reports.products'] },
  { key: 'shop', label: 'Shop stock & suppliers', advanced: true, module: 'store', permissions: ['reports.inventory', 'inventory.reports'] },
  { key: 'customers', label: 'Customer activity', advanced: true, permissions: ['reports.customers', 'customers.view'] },
];

const col = (key, label, format = 'text') => ({ key, label, format });
const stat = (key, label, value, format = 'count', hint = '') => ({ key, label, value, format, ...(hint ? { hint } : {}) });

/* ------------------------------------------------------------ builders */

async function vendorFoodOrders(vid, period) {
  return models.Order.find({ vendor_id: vid, ...inPeriod('created_at', period) })
    .select('order_number created_at status payment_status payment_method fulfillment order_type subtotal_rwf delivery_fee_rwf total_rwf amount_paid_rwf items.name items.quantity items.subtotal_rwf items.department_name items.item_type items.product_id items.sku items.service_status customer_id table.label')
    .sort({ created_at: -1 })
    .limit(RECORD_CAP * 5)
    .lean();
}

async function discountsAndRefunds(vid, period) {
  const [invoices, orderRefunds] = await Promise.all([
    models.Invoice.find({ vendor_id: vid, status: { $ne: 'void' }, ...inPeriod('created_at', period) }).select('discount_rwf promo_discount_rwf loyalty_discount_rwf refunds total_rwf amount_paid_rwf status').lean(),
    models.Refund.find({ vendor_id: vid, status: { $nin: ['failed', 'cancelled'] }, ...inPeriod('created_at', period) }).select('amount_rwf order_number created_at status kind').lean(),
  ]);
  const discounts = invoices.reduce((s, i) => s + (i.discount_rwf || 0) + (i.promo_discount_rwf || 0) + (i.loyalty_discount_rwf || 0), 0);
  const invoiceRefunds = invoices.reduce((s, i) => s + (i.refunds || []).filter((r) => within(r.at, period)).reduce((t, r) => t + r.amount_rwf, 0), 0);
  return { discounts, invoiceRefunds, orderRefunds, outstandingBills: invoices.filter((i) => ['unpaid', 'partially_paid'].includes(i.status)).reduce((s, i) => s + Math.max(0, i.total_rwf - i.amount_paid_rwf), 0) };
}

/** Every payment received in the period, whatever it paid for: online order payments and every bill paid at the till. */
async function paymentsReceived(vid, period) {
  const [online, invoices] = await Promise.all([
    // App payments name their order, not always the kitchen: matched through the order.
    models.Payment.aggregate([
      { $match: { status: 'successful', ...inPeriod('paid_at', period) } },
      { $lookup: { from: 'orders', localField: 'order_id', foreignField: '_id', as: 'order', pipeline: [{ $project: { vendor_id: 1 } }] } },
      { $match: { $or: [{ vendor_id: vid }, { 'order.vendor_id': vid }] } },
      { $project: { amount_rwf: 1, method: 1, paid_at: 1, reference: 1, order_id: 1 } },
    ]),
    models.Invoice.find({ vendor_id: vid, 'payments.0': { $exists: true }, ...(period.start ? { updated_at: { $gte: period.start } } : {}) }).select('invoice_number kind payments refunds').lean(),
  ]);
  const rows = [];
  const refunds = [];
  const SOURCE = { counter: 'Till sale', table: 'Bill payment', programme: 'Programme fee', order: 'Order payment' };
  for (const p of online) rows.push({ at: p.paid_at, source: 'Online order payment', reference: p.reference, method: p.method, amount: p.amount_rwf, by: 'Customer (app)' });
  // Online payments are already counted above; the invoice copy of them is skipped.
  for (const i of invoices) {
    for (const p of i.payments || []) if (p.channel !== 'online' && within(p.at, period)) rows.push({ at: p.at, source: p.channel === 'deposit' ? 'Booking deposit' : SOURCE[i.kind] || 'Bill payment', reference: i.invoice_number, method: p.method, amount: p.amount_rwf, by: p.received_by?.name || '' });
    for (const r of i.refunds || []) if (within(r.at, period)) refunds.push({ at: r.at, source: i.kind === 'programme' ? 'Programme refund' : 'Bill refund', reference: i.invoice_number, method: r.method, amount: r.amount_rwf, by: r.by?.name || '' });
  }
  return { rows, refunds };
}

/** Programme fees: their bills (paid less refunded), for bills opened in the period. */
async function programmeBills(vid, period) {
  return models.Invoice.find({ vendor_id: vid, kind: 'programme', status: { $ne: 'void' }, ...inPeriod('created_at', period) })
    .select('invoice_number customer_name lines total_rwf amount_paid_rwf refunded_rwf status created_at')
    .lean();
}

const BUILDERS = {
  /** Gross and net sales, discounts, refunds and payments received, by channel and over time. */
  async sales(vid, period, active) {
    const orders = await vendorFoodOrders(vid, period);
    const recognisedOrders = orders.filter((o) => recogniseOrder(o) > 0);
    const [money, received, bills] = await Promise.all([
      discountsAndRefunds(vid, period),
      paymentsReceived(vid, period),
      programmeBills(vid, period),
    ]);
    // One order holds dishes and store products: split them by line.
    const storeSales = recognisedOrders.reduce((s, o) => s + recogniseProducts(o), 0);
    const food = recognisedOrders.reduce((s, o) => s + recogniseOrder(o), 0) - storeSales;
    const paidBills = bills.filter((b) => b.amount_paid_rwf > 0);
    const programmeFees = paidBills.reduce((s, b) => s + b.amount_paid_rwf, 0);
    const gross = food + storeSales + programmeFees;
    // Bill refunds (tables and programme fees) and online order refunds.
    const refunds = money.invoiceRefunds + money.orderRefunds.reduce((s, r) => s + r.amount_rwf, 0);
    const net = gross - money.discounts - refunds;
    // Every bill still open (table bills and programme fees) in the period.
    const outstanding = money.outstandingBills;
    const saleCount = recognisedOrders.length + paidBills.length;
    const lines = [];
    for (const o of recognisedOrders) for (const it of liveItems(o)) lines.push({ name: it.name, department: it.item_type === 'product' ? 'Store' : it.department_name || 'Kitchen', qty: it.quantity, total: it.subtotal_rwf });
    const byProduct = new Map();
    for (const l of lines) {
      const cur = byProduct.get(l.name) || { name: l.name, area: l.department, quantity: 0, sales_rwf: 0 };
      cur.quantity += l.qty;
      cur.sales_rwf += l.total;
      byProduct.set(l.name, cur);
    }
    const byArea = [
      { label: 'Food & drinks', value: food },
      ...(active.store || storeSales ? [{ label: 'Store products', value: storeSales }] : []),
      ...(active.programmes || programmeFees ? [{ label: 'Programmes', value: programmeFees }] : []),
    ];
    const records = [
      ...recognisedOrders.map((o) => {
        const products = recogniseProducts(o);
        const area = products === 0 ? 'Food & drinks' : products === recogniseOrder(o) ? 'Store' : 'Food & store';
        return { date: o.created_at, reference: o.order_number, area, detail: liveItems(o).map((i) => `${i.quantity}× ${i.name}`).join(', '), state: ORDER_CLASS_LABEL[orderClass(o)], amount_rwf: recogniseOrder(o) };
      }),
      ...paidBills.map((b) => ({ date: b.created_at, reference: b.invoice_number, area: 'Programmes', detail: `${b.lines?.[0]?.name || 'Programme fee'} (${b.customer_name})`, state: b.amount_paid_rwf >= b.total_rwf ? 'Paid' : 'Part paid', amount_rwf: b.amount_paid_rwf })),
    ].sort((x, y) => y.date - x.date);
    return {
      summary: [
        stat('gross', 'Gross sales', gross, 'rwf'),
        stat('discounts', 'Discounts', money.discounts, 'rwf'),
        stat('refunds', 'Refunds', refunds, 'rwf'),
        stat('net', 'Net sales', net, 'rwf'),
        stat('received', 'Payments received', received.rows.reduce((s, r) => s + r.amount, 0), 'rwf'),
        stat('outstanding', 'Outstanding balances', outstanding, 'rwf'),
        stat('sales_count', 'Paid sales', saleCount),
        stat('aov', 'Average sale', saleCount ? Math.round(gross / saleCount) : 0, 'rwf'),
      ],
      charts: [
        { key: 'over_time', title: 'Gross sales over time', type: 'line', format: 'rwf', series: series(records, period, (r) => r.date, (r) => r.amount_rwf) },
        { key: 'by_method', title: 'Payments received by method', type: 'pie', format: 'rwf', series: sumBy(received.rows, (r) => methodName(r.method), (r) => r.amount) },
        { key: 'by_area', title: 'Sales by service', type: 'bar', format: 'rwf', series: byArea },
      ],
      sections: [
        { key: 'by_area', title: 'Sales by service', columns: [col('label', 'Service'), col('value', 'Sales', 'rwf')], rows: byArea },
        { key: 'by_department', title: 'Sales by department', columns: [col('label', 'Department'), col('value', 'Sales', 'rwf')], rows: sumBy(recognisedOrders.flatMap(liveItems), (i) => (i.item_type === 'product' ? 'Store' : i.department_name || 'Kitchen'), (i) => i.subtotal_rwf) },
        { key: 'by_method', title: 'Payments received by method', columns: [col('label', 'Method'), col('value', 'Amount', 'rwf')], rows: sumBy(received.rows, (r) => methodName(r.method), (r) => r.amount) },
        { key: 'products', title: 'Sales by product', columns: [col('name', 'Product'), col('area', 'Area'), col('quantity', 'Quantity', 'count'), col('sales_rwf', 'Sales', 'rwf')], rows: [...byProduct.values()].sort((a, b) => b.sales_rwf - a.sales_rwf).slice(0, 50) },
      ],
      records: { key: 'sales', title: 'Paid sales', columns: [col('date', 'Date', 'datetime'), col('reference', 'Reference'), col('area', 'Area'), col('detail', 'Items'), col('state', 'State'), col('amount_rwf', 'Revenue', 'rwf')], rows: records, totals: { amount_rwf: records.reduce((s, r) => s + r.amount_rwf, 0) } },
      notes: ['Revenue counts paid, uncancelled sales only. Pending, unpaid and cancelled orders are in the Orders report.', 'Order revenue excludes delivery fees (they go to the rider).', 'Programme fees count when paid on their bill.'],
    };
  },

  /** Every order of the period with its state, by how it was fulfilled. */
  async orders(vid, period) {
    const orders = await vendorFoodOrders(vid, period);
    const classes = sumBy(orders, (o) => ORDER_CLASS_LABEL[orderClass(o)]);
    const FUL = { delivery: 'Delivery', pickup: 'Pickup', dine_in: 'Dine-in', vendor_delivery: 'Kitchen delivers' };
    const records = orders.map((o) => ({
      date: o.created_at,
      reference: o.order_number,
      fulfillment: FUL[o.fulfillment] || o.fulfillment,
      table: o.table?.label || '',
      items: (o.items || []).reduce((s, i) => s + i.quantity, 0),
      total_rwf: o.total_rwf,
      payment: o.payment_status,
      status: o.status,
      state: ORDER_CLASS_LABEL[orderClass(o)],
    }));
    const count = (k) => orders.filter((o) => orderClass(o) === k).length;
    return {
      summary: [
        stat('orders', 'Orders', orders.length),
        stat('completed', 'Completed', count('completed')),
        stat('in_progress', 'Paid, in progress', count('in_progress')),
        stat('pending', 'Pending payment', count('pending') + count('unpaid')),
        stat('partially_paid', 'Partially paid', count('partially_paid')),
        stat('cancelled', 'Cancelled', count('cancelled')),
        stat('refunded', 'Refunded', count('refunded')),
        stat('value', 'Order value (all)', orders.reduce((s, o) => s + (o.total_rwf || 0), 0), 'rwf', 'Every order, paid or not: see Sales for revenue'),
      ],
      charts: [
        { key: 'states', title: 'Orders by state', type: 'pie', format: 'count', series: classes },
        { key: 'over_time', title: 'Orders over time', type: 'bar', format: 'count', series: series(orders, period, (o) => o.created_at, () => 1) },
        { key: 'fulfillment', title: 'Orders by fulfilment', type: 'bar', format: 'count', series: sumBy(orders, (o) => FUL[o.fulfillment] || o.fulfillment) },
      ],
      sections: [
        { key: 'states', title: 'Orders by state', columns: [col('label', 'State'), col('value', 'Orders', 'count')], rows: classes },
        { key: 'types', title: 'Orders by type', columns: [col('label', 'Type'), col('value', 'Orders', 'count')], rows: sumBy(orders, (o) => ({ immediate: 'Immediate', scheduled: 'Scheduled', preorder: 'Pre-order' }[o.order_type] || o.order_type)) },
      ],
      records: { key: 'orders', title: 'Orders', columns: [col('date', 'Date', 'datetime'), col('reference', 'Order'), col('fulfillment', 'Fulfilment'), col('table', 'Table'), col('items', 'Items', 'count'), col('total_rwf', 'Total', 'rwf'), col('state', 'State')], rows: records, totals: { total_rwf: records.reduce((s, r) => s + r.total_rwf, 0), items: records.reduce((s, r) => s + r.items, 0) } },
      notes: ['Order value includes unpaid and cancelled orders; it is not revenue.'],
    };
  },

  /** Each payment and refund of the period, one row per transaction. */
  async transactions(vid, period, active) {
    const [received, money, expenses] = await Promise.all([
      paymentsReceived(vid, period),
      discountsAndRefunds(vid, period),
      models.Expense.find({ vendor_id: vid, deleted_at: null, ...inPeriod('date', period) }).lean(),
    ]);
    const out = [
      ...received.refunds.map((r) => ({ ...r, direction: 'out' })),
      ...money.orderRefunds.map((r) => ({ at: r.created_at, source: 'Order refund', reference: r.order_number, method: 'mobile_money', amount: r.amount_rwf, by: '', direction: 'out' })),
      ...expenses.map((e) => ({ at: e.date, source: `Expense: ${e.category}`, reference: e.description || e.reference || '', method: e.payment_method, amount: e.amount_rwf, by: e.recorded_by?.name || '', direction: 'out' })),
    ];
    const all = [...received.rows.map((r) => ({ ...r, direction: 'in' })), ...out].sort((a, b) => b.at - a.at);
    const moneyIn = received.rows.reduce((s, r) => s + r.amount, 0);
    const refunds = out.filter((r) => !r.source.startsWith('Expense')).reduce((s, r) => s + r.amount, 0);
    const spent = expenses.reduce((s, e) => s + e.amount_rwf, 0);
    return {
      summary: [
        stat('in', 'Money in', moneyIn, 'rwf'),
        stat('refunds', 'Refunds paid', refunds, 'rwf'),
        stat('expenses', 'Expenses', spent, 'rwf'),
        stat('net', 'Net cash flow', moneyIn - refunds - spent, 'rwf'),
        stat('count', 'Transactions', all.length),
      ],
      charts: [
        { key: 'sources', title: 'Money in by source', type: 'pie', format: 'rwf', series: sumBy(received.rows, (r) => r.source, (r) => r.amount) },
        { key: 'over_time', title: 'Money in over time', type: 'bar', format: 'rwf', series: series(received.rows, period, (r) => r.at, (r) => r.amount) },
      ],
      sections: [
        { key: 'methods', title: 'Money in by method', columns: [col('label', 'Method'), col('value', 'Amount', 'rwf')], rows: sumBy(received.rows, (r) => methodName(r.method), (r) => r.amount) },
        { key: 'expenses', title: 'Expenses by category', columns: [col('label', 'Category'), col('value', 'Amount', 'rwf')], rows: sumBy(expenses, (e) => e.category, (e) => e.amount_rwf) },
      ],
      records: {
        key: 'transactions',
        title: 'Transactions',
        columns: [col('date', 'Date', 'datetime'), col('source', 'What'), col('reference', 'Reference'), col('method', 'Method'), col('by', 'By'), col('in_rwf', 'In', 'rwf'), col('out_rwf', 'Out', 'rwf')],
        rows: all.map((r) => ({ date: r.at, source: r.source, reference: r.reference, method: methodName(r.method), by: r.by, in_rwf: r.direction === 'in' ? r.amount : 0, out_rwf: r.direction === 'out' ? r.amount : 0 })),
        totals: { in_rwf: moneyIn, out_rwf: refunds + spent },
      },
      notes: [],
    };
  },

  /** Till sessions: float, takings, counted cash and differences. */
  async cashier(vid, period) {
    const sessions = await models.CashierSession.find({ vendor_id: vid, ...inPeriod('opened_at', period) }).sort({ opened_at: -1 }).lean();
    const cashOf = (s) => Number(s.totals_by_method?.cash || 0);
    const rows = sessions.map((s) => ({
      opened_at: s.opened_at,
      closed_at: s.closed_at,
      cashier: s.cashier?.name || '—',
      opening_float_rwf: s.opening_float_rwf || 0,
      cash_received_rwf: cashOf(s),
      other_received_rwf: Object.entries(s.totals_by_method || {}).filter(([m]) => m !== 'cash').reduce((t, [, v]) => t + Number(v || 0), 0),
      refunds_rwf: s.refunds_rwf || 0,
      expected_cash_rwf: s.expected_cash_rwf ?? (s.opening_float_rwf || 0) + cashOf(s) - (s.refunds_rwf || 0),
      counted_cash_rwf: s.counted_cash_rwf,
      variance_rwf: s.difference_rwf,
      status: s.status === 'open' ? 'Open' : 'Closed',
    }));
    const closed = rows.filter((r) => r.status === 'Closed');
    return {
      summary: [
        stat('sessions', 'Till sessions', rows.length),
        stat('open', 'Still open', rows.length - closed.length),
        stat('float', 'Opening floats', rows.reduce((s, r) => s + r.opening_float_rwf, 0), 'rwf'),
        stat('cash', 'Cash received', rows.reduce((s, r) => s + r.cash_received_rwf, 0), 'rwf'),
        stat('refunds', 'Cash refunds', rows.reduce((s, r) => s + r.refunds_rwf, 0), 'rwf'),
        stat('expected', 'Expected cash (closed tills)', closed.reduce((s, r) => s + (r.expected_cash_rwf || 0), 0), 'rwf'),
        stat('counted', 'Counted cash', closed.reduce((s, r) => s + (r.counted_cash_rwf || 0), 0), 'rwf'),
        stat('variance', 'Total variance', closed.reduce((s, r) => s + (r.variance_rwf || 0), 0), 'rwf', 'Counted − expected: below zero is cash missing'),
      ],
      charts: [{ key: 'variance', title: 'Variance by session', type: 'bar', format: 'rwf', series: closed.slice(0, 30).reverse().map((r) => ({ label: `${r.cashier} ${ymd(r.opened_at)}`, value: r.variance_rwf || 0 })) }],
      sections: [{ key: 'by_cashier', title: 'Cash received by cashier', columns: [col('label', 'Cashier'), col('value', 'Cash received', 'rwf')], rows: sumBy(rows, (r) => r.cashier, (r) => r.cash_received_rwf) }],
      records: {
        key: 'sessions',
        title: 'Till sessions',
        columns: [col('opened_at', 'Opened', 'datetime'), col('closed_at', 'Closed', 'datetime'), col('cashier', 'Cashier'), col('opening_float_rwf', 'Float', 'rwf'), col('cash_received_rwf', 'Cash in', 'rwf'), col('other_received_rwf', 'Other methods', 'rwf'), col('refunds_rwf', 'Refunds', 'rwf'), col('expected_cash_rwf', 'Expected', 'rwf'), col('counted_cash_rwf', 'Counted', 'rwf'), col('variance_rwf', 'Variance', 'rwf'), col('status', 'Status')],
        rows,
        totals: { cash_received_rwf: rows.reduce((s, r) => s + r.cash_received_rwf, 0), variance_rwf: closed.reduce((s, r) => s + (r.variance_rwf || 0), 0) },
      },
      notes: ['Cash paid out of the till (for expenses) is recorded under Expenses; see Financial transactions.'],
    };
  },

  /** Stock items, their value and movements in the period. */
  async inventory(vid, period, active) {
    const [items, movements, products] = await Promise.all([
      models.InventoryItem.find({ vendor_id: vid, deleted_at: null }).lean(),
      models.StockMovement.find({ vendor_id: vid, item_id: { $type: 'objectId' }, ...inPeriod('created_at', period) }).sort({ created_at: -1 }).limit(RECORD_CAP).lean(),
      active.store ? models.Product.find({ vendor_id: vid, deleted_at: null, status: { $ne: 'archived' }, track_stock: true }).lean() : [],
    ]);
    const names = new Map(items.map((i) => [String(i._id), i]));
    const REASON = { purchase: 'Received', adjustment: 'Adjustment', waste: 'Waste / expired', usage: 'Used', order: 'Used by orders', initial: 'Opening stock', return: 'Returned', transfer_in: 'Transfer in', transfer_out: 'Transfer out' };
    const low = items.filter((i) => i.low_stock_threshold > 0 && i.quantity <= i.low_stock_threshold);
    const wasteValue = movements.filter((m) => m.reason === 'waste').reduce((s, m) => s + Math.abs(m.delta) * (names.get(String(m.item_id))?.cost_per_unit_rwf || 0), 0);
    const storeStock = products.map((p) => ({ name: p.name, stock: (p.variants || []).length ? p.variants.reduce((s, v) => s + (v.stock || 0), 0) : p.stock, threshold: p.low_stock_threshold || 0 }));
    return {
      summary: [
        stat('items', 'Stock items', items.length),
        stat('value', 'Stock value', items.reduce((s, i) => s + Math.max(0, i.quantity) * (i.cost_per_unit_rwf || 0), 0), 'rwf', 'Quantity × cost per unit'),
        stat('low', 'Low or out of stock', low.length),
        stat('movements', 'Stock movements', movements.length),
        stat('waste', 'Waste value', wasteValue, 'rwf'),
        ...(active.store ? [stat('store_low', 'Store products low', storeStock.filter((p) => p.stock <= p.threshold).length)] : []),
      ],
      charts: [{ key: 'reasons', title: 'Movements by reason', type: 'bar', format: 'count', series: sumBy(movements, (m) => REASON[m.reason] || m.reason) }],
      sections: [
        { key: 'low', title: 'Low stock', columns: [col('name', 'Item'), col('quantity', 'Left', 'number'), col('unit', 'Unit'), col('threshold', 'Alert level', 'number')], rows: low.map((i) => ({ name: i.name, quantity: i.quantity, unit: i.unit, threshold: i.low_stock_threshold })) },
        { key: 'stock', title: 'Stock on hand', columns: [col('name', 'Item'), col('category', 'Category'), col('quantity', 'Quantity', 'number'), col('unit', 'Unit'), col('value', 'Value', 'rwf')], rows: items.map((i) => ({ name: i.name, category: i.category || '', quantity: i.quantity, unit: i.unit, value: Math.max(0, i.quantity) * (i.cost_per_unit_rwf || 0) })).sort((a, b) => b.value - a.value) },
        ...(active.store ? [{ key: 'store', title: 'Store product stock', columns: [col('name', 'Product'), col('stock', 'In stock', 'count'), col('threshold', 'Alert level', 'count')], rows: storeStock }] : []),
      ],
      records: {
        key: 'movements',
        title: 'Stock movements',
        columns: [col('date', 'Date', 'datetime'), col('item', 'Item'), col('reason', 'Reason'), col('delta', 'Change', 'number'), col('after', 'After', 'number'), col('reference', 'Order / note'), col('by', 'By')],
        rows: movements.map((m) => ({ date: m.created_at, item: names.get(String(m.item_id))?.name || 'Removed item', reason: REASON[m.reason] || m.reason, delta: m.delta, after: m.quantity_after, reference: m.order_number || m.note || '', by: m.actor?.name || '' })),
      },
      notes: [],
    };
  },

  /** Attendance and hours per employee. */
  async staff(vid, period) {
    const [staff, attendance, orders] = await Promise.all([
      models.KitchenStaff.find({ vendor_id: vid, deleted_at: null }).select('name').lean(),
      models.StaffAttendance.find({ vendor_id: vid, ...inPeriod('clock_in_at', period) }).sort({ clock_in_at: -1 }).lean(),
      models.Order.find({ vendor_id: vid, ...inPeriod('created_at', period), 'tickets.0': { $exists: true } }).select('tickets.history tickets.assigned_staff_id items.served_by').lean(),
    ]);
    const byId = new Map(staff.map((s) => [String(s._id), { name: s.name, shifts: 0, minutes: 0, late: 0, left_early: 0, overtime: 0, tickets: 0, served: 0 }]));
    for (const a of attendance) {
      const row = byId.get(String(a.staff_id));
      if (!row) continue;
      row.shifts += 1;
      if (a.clock_out_at) row.minutes += Math.max(0, Math.round((a.clock_out_at - a.clock_in_at) / MINUTE_MS));
      if (a.in_status === 'late') row.late += 1;
      if (a.out_status === 'left_early') row.left_early += 1;
      if (a.out_status === 'overtime') row.overtime += 1;
    }
    for (const o of orders) {
      for (const t of o.tickets || []) for (const h of t.history || []) if (h.status === 'ready' && h.by?.type === 'staff' && byId.has(String(h.by.id))) byId.get(String(h.by.id)).tickets += 1;
      for (const it of [].concat(o.items || [])) if (it.served_by?.type === 'staff' && byId.has(String(it.served_by.id))) byId.get(String(it.served_by.id)).served += 1;
    }
    const rows = [...byId.values()].map((r) => ({ ...r, hours: Math.round((r.minutes / 60) * 10) / 10 })).sort((a, b) => b.hours - a.hours);
    return {
      summary: [
        stat('staff', 'Team members', staff.length),
        stat('shifts', 'Shifts worked', attendance.length),
        stat('hours', 'Hours worked', Math.round(rows.reduce((s, r) => s + r.minutes, 0) / 6) / 10, 'number'),
        stat('late', 'Late arrivals', rows.reduce((s, r) => s + r.late, 0)),
        stat('tickets', 'Tickets made ready', rows.reduce((s, r) => s + r.tickets, 0)),
        stat('served', 'Items served', rows.reduce((s, r) => s + r.served, 0)),
      ],
      charts: [{ key: 'hours', title: 'Hours worked', type: 'bar', format: 'number', series: rows.slice(0, 20).map((r) => ({ label: r.name, value: r.hours })) }],
      sections: [{ key: 'people', title: 'By team member', columns: [col('name', 'Name'), col('shifts', 'Shifts', 'count'), col('hours', 'Hours', 'number'), col('late', 'Late', 'count'), col('left_early', 'Left early', 'count'), col('overtime', 'Overtime', 'count'), col('tickets', 'Tickets ready', 'count'), col('served', 'Items served', 'count')], rows }],
      records: {
        key: 'attendance',
        title: 'Clock-ins',
        columns: [col('date', 'Clocked in', 'datetime'), col('out', 'Clocked out', 'datetime'), col('name', 'Name'), col('in_status', 'Arrival'), col('out_status', 'Departure'), col('hours', 'Hours', 'number')],
        rows: attendance.map((a) => ({ date: a.clock_in_at, out: a.clock_out_at, name: byId.get(String(a.staff_id))?.name || '', in_status: a.in_status || '', out_status: a.out_status || '', hours: a.clock_out_at ? Math.round(((a.clock_out_at - a.clock_in_at) / HOUR_MS) * 10) / 10 : 0 })),
      },
      notes: [],
    };
  },

  /** Table bookings and big events in the period. */
  async bookings(vid, period) {
    const rows = await models.Reservation.find({ vendor_id: vid, ...inPeriod('starts_at', period) }).sort({ starts_at: -1 }).limit(RECORD_CAP).lean();
    const LABEL = { pending: 'Waiting for confirmation', confirmed: 'Confirmed', booked: 'Booked', arrived: 'Arrived', seated: 'Seated', completed: 'Completed', cancelled: 'Cancelled', rejected: 'Rejected', no_show: 'No-show' };
    const honoured = rows.filter((r) => ['arrived', 'seated', 'completed'].includes(r.status)).length;
    const noShow = rows.filter((r) => r.status === 'no_show').length;
    return {
      summary: [
        stat('bookings', 'Bookings', rows.length),
        stat('guests', 'Guests booked', rows.reduce((s, r) => s + (r.party_size || 0), 0)),
        stat('honoured', 'Arrived', honoured),
        stat('no_show', 'No-shows', noShow),
        stat('no_show_rate', 'No-show rate', honoured + noShow ? Math.round((noShow / (honoured + noShow)) * 100) : 0, 'percent'),
        stat('cancelled', 'Cancelled or rejected', rows.filter((r) => ['cancelled', 'rejected'].includes(r.status)).length),
        stat('online', 'Booked online', rows.filter((r) => r.source === 'online').length),
      ],
      charts: [
        { key: 'status', title: 'Bookings by status', type: 'pie', format: 'count', series: sumBy(rows, (r) => LABEL[r.status] || r.status) },
        { key: 'over_time', title: 'Bookings over time', type: 'bar', format: 'count', series: series(rows, period, (r) => r.starts_at, () => 1) },
      ],
      sections: [{ key: 'status', title: 'By status', columns: [col('label', 'Status'), col('value', 'Bookings', 'count')], rows: sumBy(rows, (r) => LABEL[r.status] || r.status) }],
      records: {
        key: 'bookings',
        title: 'Bookings',
        columns: [col('date', 'When', 'datetime'), col('name', 'Name'), col('party', 'Guests', 'count'), col('table', 'Table'), col('source', 'Booked'), col('status', 'Status')],
        rows: rows.map((r) => ({ date: r.starts_at, name: r.name, party: r.party_size, table: r.table_label || '', source: r.source === 'online' ? 'Online' : 'By staff', status: LABEL[r.status] || r.status })),
      },
      notes: [],
    };
  },

  /** Programmes and cohorts: applications, participants and fees. */
  async programmes(vid, period) {
    const [programmes, cohorts, applications, participants, bills, attendance, paidBills] = await Promise.all([
      models.Programme.find({ vendor_id: vid, deleted_at: null }).lean(),
      models.Cohort.find({ vendor_id: vid, deleted_at: null }).lean(),
      models.ProgrammeApplication.find({ vendor_id: vid, ...inPeriod('created_at', period) }).sort({ created_at: -1 }).lean(),
      models.Participant.find({ vendor_id: vid }).lean(),
      programmeBills(vid, period),
      models.ParticipantAttendance.find({ vendor_id: vid, date: { ...(period.start ? { $gte: ymd(period.start) } : {}), $lt: ymd(period.end) } }).select('status').lean(),
      models.Invoice.find({ vendor_id: vid, kind: 'programme', 'payments.0': { $exists: true } }).select('payments refunds').lean(),
    ]);
    const pm = new Map(programmes.map((p) => [String(p._id), p]));
    const cm = new Map(cohorts.map((c) => [String(c._id), c]));
    const STATUS = { pending: 'Pending', under_review: 'Under review', approved: 'Approved', rejected: 'Rejected', waitlisted: 'Waitlisted', withdrawn: 'Withdrawn' };
    const enrolled = participants.filter((p) => within(p.enrolled_at, period));
    const completed = participants.filter((p) => within(p.completed_at, period));
    const withdrawn = participants.filter((p) => within(p.withdrawn_at, period));
    // Fees are bills at the till: billed in the period, and paid in the period (whenever billed).
    const feesBilled = bills.reduce((s, b) => s + (b.total_rwf || 0), 0);
    const feesPaid = paidBills.reduce((s, b) => s + (b.payments || []).filter((x) => within(x.at, period)).reduce((t, x) => t + x.amount_rwf, 0), 0);
    const present = attendance.filter((a) => ['present', 'late'].includes(a.status)).length;
    const cohortRows = cohorts.map((c) => {
      const mine = participants.filter((p) => String(p.cohort_id) === String(c._id));
      return {
        programme: pm.get(String(c.programme_id))?.title || '',
        cohort: c.title,
        start: c.start_date,
        capacity: c.capacity,
        enrolled: c.enrolled_count || 0,
        completed: mine.filter((p) => p.status === 'completed').length,
        outstanding_rwf: mine.reduce((s, p) => s + Math.max(0, (p.fee_rwf || 0) - (p.amount_paid_rwf || 0)), 0),
        status: c.status,
      };
    });
    return {
      summary: [
        stat('programmes', 'Programmes', programmes.filter((p) => p.status !== 'archived').length),
        stat('cohorts', 'Cohorts running or open', cohorts.filter((c) => ['applications_open', 'in_progress'].includes(c.status)).length),
        stat('applications', 'Applications received', applications.length),
        stat('approved', 'Approved', applications.filter((a) => a.status === 'approved').length),
        stat('enrolled', 'Enrolled', enrolled.length),
        stat('completed', 'Completed', completed.length),
        stat('withdrawn', 'Withdrawn', withdrawn.length),
        stat('fees_paid', 'Fees received', feesPaid, 'rwf'),
        stat('fees_billed', 'Fees billed', feesBilled, 'rwf'),
        stat('attendance', 'Attendance rate', attendance.length ? Math.round((present / attendance.length) * 100) : 0, 'percent'),
      ],
      charts: [
        { key: 'applications', title: 'Applications by status', type: 'pie', format: 'count', series: sumBy(applications, (a) => STATUS[a.status]) },
        { key: 'by_programme', title: 'Applications by programme', type: 'bar', format: 'count', series: sumBy(applications, (a) => pm.get(String(a.programme_id))?.title) },
      ],
      sections: [{ key: 'cohorts', title: 'Cohorts', columns: [col('programme', 'Programme'), col('cohort', 'Cohort'), col('start', 'Starts', 'date'), col('capacity', 'Capacity', 'count'), col('enrolled', 'Enrolled', 'count'), col('completed', 'Completed', 'count'), col('outstanding_rwf', 'Fees due', 'rwf'), col('status', 'Status')], rows: cohortRows }],
      records: {
        key: 'applications',
        title: 'Applications',
        columns: [col('date', 'Applied', 'datetime'), col('reference', 'Reference'), col('name', 'Name'), col('phone', 'Phone'), col('programme', 'Programme'), col('cohort', 'Cohort'), col('status', 'Status')],
        rows: applications.map((a) => ({ date: a.created_at, reference: a.reference, name: a.full_name, phone: a.phone, programme: pm.get(String(a.programme_id))?.title || '', cohort: cm.get(String(a.cohort_id))?.title || '', status: STATUS[a.status] })),
      },
      notes: [],
    };
  },

  /** Store products sold in the period. */
  async products(vid, period) {
    // Store products are lines of the kitchen's normal orders (with their store ticket).
    const orders = await models.Order.find({ vendor_id: vid, 'items.item_type': 'product', ...inPeriod('created_at', period) })
      .select('order_number created_at status payment_status customer_id items tickets fulfillment')
      .sort({ created_at: -1 })
      .limit(RECORD_CAP)
      .lean();
    const productLines = (o) => liveItems(o).filter((i) => i.item_type === 'product');
    const sold = orders.filter((o) => recogniseProducts(o) > 0);
    const byProduct = new Map();
    for (const o of sold) for (const l of productLines(o)) {
      const cur = byProduct.get(l.name) || { name: l.name, sku: l.sku || '', quantity: 0, sales_rwf: 0 };
      cur.quantity += l.quantity;
      cur.sales_rwf += l.subtotal_rwf;
      byProduct.set(l.name, cur);
    }
    const STORE_STEP = { pending: 'New', accepted: 'Confirmed', preparing: 'Packing', ready: 'Ready', cancelled: 'Cancelled' };
    const storeTicket = (o) => (o.tickets || []).find((t) => t.kind === 'store');
    const revenue = sold.reduce((s, o) => s + recogniseProducts(o), 0);
    const customers = new Map((await models.Customer.find({ _id: { $in: orders.map((o) => o.customer_id).filter(Boolean) } }).select('name').lean()).map((c) => [String(c._id), c.name]));
    const records = orders.map((o) => ({
      date: o.created_at,
      reference: o.order_number,
      customer: customers.get(String(o.customer_id)) || '',
      items: productLines(o).map((l) => `${l.quantity}× ${l.name}`).join(', '),
      products_rwf: productLines(o).reduce((s, l) => s + l.subtotal_rwf, 0),
      payment: o.payment_status,
      status: o.status === 'cancelled' ? 'Cancelled' : STORE_STEP[storeTicket(o)?.status] || o.status,
    }));
    return {
      summary: [
        stat('orders', 'Orders with products', orders.length),
        stat('paid', 'Paid', sold.length),
        stat('units', 'Units sold', [...byProduct.values()].reduce((s, p) => s + p.quantity, 0)),
        stat('revenue', 'Product revenue', revenue, 'rwf'),
        stat('aov', 'Average per order', sold.length ? Math.round(revenue / sold.length) : 0, 'rwf'),
        stat('open', 'Still to pack or hand over', orders.filter((o) => o.status !== 'cancelled' && ['pending', 'accepted', 'preparing'].includes(storeTicket(o)?.status)).length),
        stat('cancelled', 'Cancelled', orders.filter((o) => o.status === 'cancelled').length),
      ],
      charts: [
        { key: 'top', title: 'Top products', type: 'bar', format: 'rwf', series: [...byProduct.values()].sort((a, b) => b.sales_rwf - a.sales_rwf).slice(0, 10).map((p) => ({ label: p.name, value: p.sales_rwf })) },
        { key: 'over_time', title: 'Product revenue over time', type: 'line', format: 'rwf', series: series(sold, period, (o) => o.created_at, recogniseProducts) },
        { key: 'fulfillment', title: 'How customers got them', type: 'pie', format: 'count', series: sumBy(orders, (o) => ({ delivery: 'Delivery', pickup: 'Pickup', dine_in: 'Dine-in', vendor_delivery: 'Kitchen delivers' }[o.fulfillment] || o.fulfillment)) },
      ],
      sections: [{ key: 'products', title: 'By product', columns: [col('name', 'Product'), col('sku', 'SKU'), col('quantity', 'Units', 'count'), col('sales_rwf', 'Sales', 'rwf')], rows: [...byProduct.values()].sort((a, b) => b.sales_rwf - a.sales_rwf) }],
      records: {
        key: 'product_orders',
        title: 'Orders with products',
        columns: [col('date', 'Date', 'datetime'), col('reference', 'Order'), col('customer', 'Customer'), col('items', 'Products'), col('products_rwf', 'Products total', 'rwf'), col('payment', 'Payment'), col('status', 'Store status')],
        rows: records,
        totals: { products_rwf: records.reduce((s, r) => s + r.products_rwf, 0) },
      },
      notes: ['Products are bought in the same orders as food: this report counts their lines only.'],
    };
  },

  /**
   * Shop stock & suppliers (grocery shops and kitchen stores): what is on the
   * shelf and what it is worth now, what expires soon, what was lost in the
   * period (write-offs, count differences), returns, and purchases by supplier.
   * Cost figures only for people allowed to see cost prices.
   */
  async shop(vid, period, active, kitchen) {
    const showCost = Boolean(kitchen?.can?.('products.view_cost_price'));
    const [products, categories, movements, returns, orders, expenses, suppliers, expiring] = await Promise.all([
      models.Product.find({ vendor_id: vid, deleted_at: null, status: { $ne: 'archived' } }).lean(),
      models.ProductCategory.find({ vendor_id: vid }).select('name').lean(),
      models.StockMovement.find({ vendor_id: vid, product_id: { $type: 'objectId' }, reason: { $in: ['waste', 'stocktake', 'adjustment'] }, ...inPeriod('created_at', period) }).sort({ created_at: -1 }).limit(RECORD_CAP).lean(),
      models.ProductReturn.find({ vendor_id: vid, status: 'approved', ...inPeriod('decided_at', period) }).lean(),
      models.PurchaseOrder.find({ vendor_id: vid, $or: [{ status: { $in: ['sent', 'partially_received'] } }, inPeriod('received_at', period)] }).lean(),
      models.Expense.find({ vendor_id: vid, deleted_at: null, supplier_id: { $ne: null }, ...inPeriod('date', period) }).select('supplier_id amount_rwf').lean(),
      models.Supplier.find({ vendor_id: vid }).select('name').lean(),
      storeService.expiring({ vendorId: vid }, { days: 30 }),
    ]);
    const catName = new Map(categories.map((c) => [String(c._id), c.name]));
    const byId = new Map(products.map((p) => [String(p._id), p]));
    const supplierName = new Map(suppliers.map((s) => [String(s._id), s.name]));
    const costOf = (p, variantId) => {
      const v = variantId ? (p?.variants || []).find((x) => String(x._id) === String(variantId)) : null;
      return v?.cost_price_rwf ?? p?.cost_price_rwf ?? null;
    };

    // One row per thing on the shelf: a product, or each option of one.
    const stockRows = [];
    for (const p of products.filter((x) => x.track_stock)) {
      const nextExpiry = (p.batches || []).filter((b) => b.expiry_date && b.quantity > (b.written_off || 0)).map((b) => new Date(b.expiry_date)).sort((a, b) => a - b)[0] || null;
      const options = (p.variants || []).length ? p.variants.filter((v) => v.is_active !== false) : [null];
      for (const v of options) {
        const stock = v ? v.stock || 0 : p.stock || 0;
        const cost = v ? v.cost_price_rwf ?? p.cost_price_rwf ?? null : p.cost_price_rwf ?? null;
        const price = v ? v.price_rwf : p.price_rwf;
        const threshold = p.low_stock_threshold || 0;
        stockRows.push({
          name: v ? `${p.name} (${v.name})` : p.name,
          category: catName.get(String(p.category_id)) || '',
          sku: (v?.sku || p.sku || ''),
          stock: quantityLabel(stock, p.unit || 'piece', p.unit_amount || 1),
          units: stock,
          ...(showCost ? { cost_rwf: cost, value_cost_rwf: cost === null ? null : stock * cost } : {}),
          value_retail_rwf: stock * (price || 0),
          next_expiry: nextExpiry,
          state: stock <= 0 ? 'Out of stock' : threshold > 0 && stock <= threshold ? 'Low' : 'In stock',
        });
      }
    }
    stockRows.sort((a, b) => (b.value_retail_rwf || 0) - (a.value_retail_rwf || 0));
    const atCost = stockRows.reduce((s, r) => s + (r.value_cost_rwf || 0), 0);
    const noCost = stockRows.filter((r) => r.units > 0 && r.cost_rwf === null).length;
    const atRetail = stockRows.reduce((s, r) => s + r.value_retail_rwf, 0);

    // Losses in the period: write-offs and count differences (both signs), valued at cost.
    const LOSS = { waste: 'Written off', stocktake: 'Stock count difference', adjustment: 'Adjustment' };
    const lossRows = movements.map((m) => {
      const p = byId.get(String(m.product_id));
      const cost = costOf(p, m.variant_id);
      const variant = m.variant_id ? (p?.variants || []).find((x) => String(x._id) === String(m.variant_id)) : null;
      return {
        date: m.created_at,
        name: p ? (variant ? `${p.name} (${variant.name})` : p.name) : 'Removed product',
        reason: LOSS[m.reason],
        delta: m.delta,
        ...(showCost ? { value_rwf: cost === null ? null : m.delta * cost } : {}),
        note: m.note || '',
        by: m.actor?.name || '',
      };
    });
    const writtenOff = movements.filter((m) => m.reason === 'waste');
    const lossValue = (rows) => rows.reduce((s, m) => s + Math.abs(m.delta) * (costOf(byId.get(String(m.product_id)), m.variant_id) || 0), 0);
    const countNet = movements.filter((m) => m.reason === 'stocktake').reduce((s, m) => s + m.delta * (costOf(byId.get(String(m.product_id)), m.variant_id) || 0), 0);

    // Returns approved in the period.
    const refunded = returns.reduce((s, r) => s + (r.refund_rwf || 0), 0);
    const damaged = returns.flatMap((r) => r.lines || []).filter((l) => l.condition === 'damaged');

    // Purchases by supplier: spent in the period (expenses recorded on receiving
    // or by hand) and what open orders still have to deliver.
    const bySupplier = new Map();
    const row = (id) => {
      const key = id ? String(id) : 'none';
      if (!bySupplier.has(key)) bySupplier.set(key, { supplier: id ? supplierName.get(key) || 'Removed supplier' : 'No supplier', spent_rwf: 0, received_orders: 0, open_orders: 0, to_receive_rwf: 0 });
      return bySupplier.get(key);
    };
    for (const e of expenses) row(e.supplier_id).spent_rwf += e.amount_rwf;
    for (const po of orders) {
      const r = row(po.supplier_id);
      if (['sent', 'partially_received'].includes(po.status)) {
        r.open_orders += 1;
        r.to_receive_rwf += (po.lines || []).reduce((s, l) => s + Math.max(0, l.quantity - (l.received_quantity || 0)) * (l.unit_cost_rwf || 0), 0);
      }
      if (po.received_at && within(po.received_at, period)) r.received_orders += 1;
    }
    const supplierRows = [...bySupplier.values()].sort((a, b) => b.spent_rwf - a.spent_rwf);
    const expired = expiring.batches.filter((b) => b.expired);

    return {
      summary: [
        stat('products', 'Products on the shelf', stockRows.filter((r) => r.units > 0).length),
        ...(showCost ? [stat('value_cost', 'Stock value at cost', atCost, 'rwf', noCost ? `${noCost} product${noCost === 1 ? '' : 's'} without a cost price not counted` : 'Stock × cost price')] : []),
        stat('value_retail', 'Stock value at selling price', atRetail, 'rwf', 'Stock × regular price'),
        stat('low', 'Low or out of stock', stockRows.filter((r) => r.state !== 'In stock').length),
        stat('expiring', 'Batches expiring within 30 days', expiring.batches.length - expired.length),
        stat('expired', 'Expired batches not written off', expired.length),
        ...(showCost ? [stat('written_off', 'Written off (at cost)', lossValue(writtenOff), 'rwf'), stat('count_diff', 'Stock count differences (at cost)', countNet, 'rwf', 'Negative: less on the shelf than the system said')] : [stat('written_off_count', 'Write-offs', writtenOff.length)]),
        stat('returns', 'Returns approved', returns.length),
        stat('refunded', 'Refunded for returns', refunded, 'rwf'),
        stat('spent', 'Spent with suppliers', supplierRows.reduce((s, r) => s + r.spent_rwf, 0), 'rwf'),
        stat('to_receive', 'Still to be delivered', supplierRows.reduce((s, r) => s + r.to_receive_rwf, 0), 'rwf', 'Open purchase orders'),
      ],
      charts: [
        { key: 'value_by_category', title: 'Stock value by category (selling price)', type: 'bar', format: 'rwf', series: sumBy(stockRows, (r) => r.category || 'No category', (r) => r.value_retail_rwf).slice(0, 15) },
        { key: 'losses', title: 'Losses by reason (units)', type: 'bar', format: 'count', series: sumBy(movements.filter((m) => m.delta < 0), (m) => LOSS[m.reason], (m) => Math.abs(m.delta)) },
      ],
      sections: [
        {
          key: 'expiring',
          title: 'Expiring within 30 days, and expired',
          columns: [col('name', 'Product'), col('batch', 'Batch'), col('expiry', 'Expires', 'date'), col('left', 'Not written off'), col('state', 'State')],
          rows: expiring.batches.map((b) => ({ name: b.product_name, batch: b.batch_number, expiry: new Date(b.expiry_date), left: b.not_written_off_label, state: b.expired ? 'Expired' : b.days_to_expiry <= 7 ? `${Math.max(0, b.days_to_expiry)} days left` : 'Soon' })),
        },
        {
          key: 'low',
          title: 'Low or out of stock',
          columns: [col('name', 'Product'), col('stock', 'In stock'), col('state', 'State')],
          rows: stockRows.filter((r) => r.state !== 'In stock').map(({ name, stock, state }) => ({ name, stock, state })),
        },
        {
          key: 'suppliers',
          title: 'Purchases by supplier',
          columns: [col('supplier', 'Supplier'), col('spent_rwf', 'Spent', 'rwf'), col('received_orders', 'Orders received', 'count'), col('open_orders', 'Open orders', 'count'), col('to_receive_rwf', 'Still to be delivered', 'rwf')],
          rows: supplierRows,
        },
        {
          key: 'losses',
          title: 'Write-offs and count differences',
          columns: [col('date', 'Date', 'datetime'), col('name', 'Product'), col('reason', 'Reason'), col('delta', 'Change', 'number'), ...(showCost ? [col('value_rwf', 'Value at cost', 'rwf')] : []), col('note', 'Note'), col('by', 'By')],
          rows: lossRows.slice(0, 200),
        },
        {
          key: 'returns',
          title: 'Returns approved',
          columns: [col('date', 'Decided', 'datetime'), col('number', 'Return'), col('order', 'Order'), col('items', 'Items'), col('refund_rwf', 'Refunded', 'rwf'), col('via', 'Refunded by')],
          rows: returns.map((r) => ({ date: r.decided_at, number: r.number, order: r.order_number, items: (r.lines || []).map((l) => `${l.quantity}× ${l.name}${l.condition === 'damaged' ? ' (damaged)' : ''}`).join(', '), refund_rwf: r.refund_rwf, via: r.refund_via === 'till' ? 'The shop (till)' : 'KitchenLink' })),
        },
      ],
      records: {
        key: 'stock',
        title: 'Stock on hand',
        columns: [col('name', 'Product'), col('category', 'Category'), col('sku', 'SKU'), col('stock', 'In stock'), ...(showCost ? [col('cost_rwf', 'Cost', 'rwf'), col('value_cost_rwf', 'Value at cost', 'rwf')] : []), col('value_retail_rwf', 'Value at selling price', 'rwf'), col('next_expiry', 'Next expiry', 'date'), col('state', 'State')],
        rows: stockRows.map(({ units, ...r }) => r),
        totals: { value_retail_rwf: atRetail, ...(showCost ? { value_cost_rwf: atCost } : {}) },
      },
      notes: [
        'Stock, its value and expiry dates are as they are now; losses, returns and purchases are for the period.',
        ...(damaged.length ? [`${damaged.reduce((s, l) => s + l.quantity, 0)} returned item(s) were damaged and did not go back on the shelf.`] : []),
        'Purchases are counted as paid when they are recorded: KitchenLink does not track money owed to suppliers.',
      ],
    };
  },

  /** Customers who ordered: new, returning and top spenders. */
  async customers(vid, period) {
    const [orders, kitchenCustomers] = await Promise.all([
      models.Order.find({ vendor_id: vid, customer_id: { $ne: null }, ...inPeriod('created_at', period) }).select('customer_id subtotal_rwf payment_status status created_at').lean(),
      models.KitchenCustomer.find({ vendor_id: vid, deleted_at: null }).select('name phone customer_id loyalty_points loyalty_history created_at').lean(),
    ]);
    const paid = orders.filter((o) => recogniseOrder(o) > 0);
    const byCustomer = new Map();
    for (const o of orders) {
      const k = String(o.customer_id);
      const cur = byCustomer.get(k) || { orders: 0, spend: 0, first: o.created_at, last: o.created_at };
      cur.orders += 1;
      cur.spend += recogniseOrder(o);
      if (o.created_at < cur.first) cur.first = o.created_at;
      if (o.created_at > cur.last) cur.last = o.created_at;
      byCustomer.set(k, cur);
    }
    const people = new Map((await models.Customer.find({ _id: { $in: [...byCustomer.keys()] } }).select('name').lean()).map((c) => [String(c._id), c.name]));
    // A returning customer ordered here before this period.
    const before = period.start ? new Set((await models.Order.distinct('customer_id', { vendor_id: vid, customer_id: { $in: [...byCustomer.keys()].map((id) => new ObjectId(id)) }, created_at: { $lt: period.start } })).map(String)) : new Set();
    const points = kitchenCustomers.flatMap((c) => (c.loyalty_history || []).filter((h) => within(h.at, period)));
    const rows = [...byCustomer.entries()].map(([id, r]) => ({ name: people.get(id) || 'Customer', orders: r.orders, spend_rwf: r.spend, first: r.first, last: r.last, returning: before.has(id) ? 'Returning' : 'New' })).sort((a, b) => b.spend_rwf - a.spend_rwf);
    return {
      summary: [
        stat('customers', 'Customers who ordered', byCustomer.size),
        stat('new', 'New customers', rows.filter((r) => r.returning === 'New').length),
        stat('returning', 'Returning customers', rows.filter((r) => r.returning === 'Returning').length),
        stat('spend', 'Spend (paid)', paid.reduce((s, o) => s + recogniseOrder(o), 0), 'rwf'),
        stat('per_customer', 'Average per customer', byCustomer.size ? Math.round(paid.reduce((s, o) => s + recogniseOrder(o), 0) / byCustomer.size) : 0, 'rwf'),
        stat('kitchen_customers', 'Customers on file', kitchenCustomers.length),
        stat('points_issued', 'Loyalty points earned', points.filter((h) => h.points > 0).reduce((s, h) => s + h.points, 0)),
        stat('points_used', 'Loyalty points redeemed', -points.filter((h) => h.points < 0).reduce((s, h) => s + h.points, 0)),
      ],
      charts: [
        { key: 'new_vs_returning', title: 'New vs returning', type: 'pie', format: 'count', series: sumBy(rows, (r) => r.returning) },
        { key: 'top', title: 'Top customers', type: 'bar', format: 'rwf', series: rows.slice(0, 10).map((r) => ({ label: r.name, value: r.spend_rwf })) },
      ],
      sections: [],
      records: { key: 'customers', title: 'Customers', columns: [col('name', 'Customer'), col('orders', 'Orders', 'count'), col('spend_rwf', 'Paid spend', 'rwf'), col('first', 'First order', 'date'), col('last', 'Last order', 'date'), col('returning', 'New / returning')], rows, totals: { orders: rows.reduce((s, r) => s + r.orders, 0), spend_rwf: rows.reduce((s, r) => s + r.spend_rwf, 0) } },
      notes: ['Only customers with an app account are counted here; table guests without one are not.'],
    };
  },
};

/* ------------------------------------------------------------ the service */

function matches(row, search) {
  if (!search) return true;
  const needle = search.toLowerCase();
  return Object.values(row).some((v) => v !== null && v !== undefined && String(v instanceof Date ? ymd(v) : v).toLowerCase().includes(needle));
}

class ReportPreviewService {
  /** Categories this person can open, given the kitchen's modules and their permissions. */
  async available(kitchen) {
    const states = await moduleService.statesFor(kitchen.vendorId);
    const advanced = states.advanced_reports?.active;
    return {
      periods: PERIODS,
      categories: CATEGORIES.map((c) => {
        const moduleOn = !c.module || states[c.module]?.active;
        const allowed = c.permissions.some((p) => kitchen.can(p));
        const reason = !moduleOn ? `Turn on ${c.module === 'store' ? 'the Product store' : 'Programmes & cohorts'} to use this report.` : c.advanced && !advanced ? 'Part of Advanced reports.' : !allowed ? 'Your role does not include this report.' : null;
        return { key: c.key, label: c.label, available: !reason, reason };
      }).filter((c) => c.available || !c.reason?.startsWith('Turn on')),
      can_export_pdf: kitchen.can('reports.export') || kitchen.can('finance.export'),
      can_export_excel: Boolean(advanced) && (kitchen.can('reports.export') || kitchen.can('finance.export')),
      can_save: Boolean(advanced) && kitchen.can('reports.saved'),
      can_view_saved: Boolean(advanced) && (kitchen.can('reports.saved') || kitchen.can('reports.historical')),
    };
  }

  /** With no category asked for: the first one this person can open. */
  async #firstCategory(kitchen) {
    const { categories } = await this.available(kitchen);
    const first = categories.find((c) => c.available);
    if (!first) kitchen.assert(CATEGORIES[0].permissions[0]);
    return first.key;
  }

  async #assertCategory(kitchen, key) {
    const category = CATEGORIES.find((c) => c.key === key);
    if (!category) throw ApiError.badRequest('That is not a report category.', { category: `expected one of: ${CATEGORIES.map((c) => c.key).join(', ')}` });
    const states = await moduleService.statesFor(kitchen.vendorId);
    if (category.module && !states[category.module]?.active) await moduleService.assertActive(kitchen.vendorId, category.module);
    if (category.advanced && !states.advanced_reports?.active) await moduleService.assertActive(kitchen.vendorId, 'advanced_reports');
    if (!category.permissions.some((p) => kitchen.can(p))) kitchen.assert(category.permissions[0]);
    return { category, states };
  }

  /**
   * The full report (every record) for a category, period and search.
   * Preview pages the records; exports and saved snapshots use all of them.
   */
  async build(kitchen, query = {}) {
    const key = query.category ? String(query.category) : await this.#firstCategory(kitchen);
    const { category, states } = await this.#assertCategory(kitchen, key);
    const period = parsePeriod(query);
    const vid = new ObjectId(kitchen.vendorId);
    const active = Object.fromEntries(Object.entries(states).map(([k, v]) => [k, v.active]));
    const built = await BUILDERS[key](vid, period, active, kitchen);
    const search = typeof query.search === 'string' ? query.search.trim().slice(0, 80) : '';
    const all = built.records.rows.slice(0, RECORD_CAP);
    const rows = all.filter((r) => matches(r, search));
    const vendor = await models.Vendor.findById(vid).select('name').lean();
    return {
      category: category.key,
      title: `${category.label} report`,
      kitchen: { id: String(vid), name: vendor?.name || '' },
      period: { key: period.key, label: period.label, start: period.start, end: period.end, from: period.start ? ymd(period.start) : null, to: ymd(new Date(period.end.getTime() - 1)) },
      filters: { search },
      generated_at: new Date(),
      generated_by: kitchen.actor?.name || '',
      summary: built.summary,
      charts: built.charts,
      sections: built.sections,
      records: { ...built.records, rows, total: rows.length, unfiltered_total: built.records.rows.length, truncated: built.records.rows.length > RECORD_CAP },
      notes: [...built.notes, ...(search ? [`Records filtered by "${search}".`] : [])],
    };
  }

  /** GET /vendor/reports/preview: the report with one page of records. */
  async preview(kitchen, query = {}) {
    const report = await this.build(kitchen, query);
    const limit = Math.min(200, Math.max(1, Number(query.limit) || 25));
    const page = Math.max(1, Number(query.page) || 1);
    return {
      ...report,
      records: { ...report.records, rows: report.records.rows.slice((page - 1) * limit, page * limit), page, limit },
    };
  }

  /* ---------------- saved reports ---------------- */

  /** Saves the report as reviewed (a snapshot that never changes), so it can be opened and exported later. */
  async save(kitchen, body = {}) {
    const report = await this.build(kitchen, body);
    const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 120) : `${report.title}: ${report.period.label}`;
    const saved = await models.SavedReport.create({
      vendor_id: kitchen.vendorId,
      category: report.category,
      title,
      period: { key: report.period.key, label: report.period.label, start: report.period.start, end: report.period.end },
      filters: { search: report.filters.search, period: body.period, date: body.date, from: body.from, to: body.to },
      snapshot: JSON.parse(JSON.stringify(report)),
      generated_by: kitchen.actor,
      generated_at: report.generated_at,
    });
    await activityService.record(kitchen, { action: 'report.saved', target_type: 'report', target_id: saved._id, summary: `Saved report "${title}"` });
    return this.#serializeSaved(saved.toObject(), false);
  }

  #serializeSaved(s, withSnapshot) {
    return {
      id: String(s._id),
      category: s.category,
      category_label: CATEGORIES.find((c) => c.key === s.category)?.label || s.category,
      title: s.title,
      period: s.period,
      filters: s.filters,
      generated_by: s.generated_by?.name || '',
      generated_at: s.generated_at,
      ...(withSnapshot ? { report: s.snapshot } : {}),
    };
  }

  /** Saved reports of the categories this person may open. */
  async listSaved(kitchen, query = {}) {
    const allowed = CATEGORIES.filter((c) => c.permissions.some((p) => kitchen.can(p))).map((c) => c.key);
    const filter = { vendor_id: kitchen.vendorId, deleted_at: null, category: { $in: allowed } };
    if (query.category && allowed.includes(String(query.category))) filter.category = String(query.category);
    const rows = await models.SavedReport.find(filter).select('-snapshot').sort({ generated_at: -1 }).limit(200).lean();
    return { reports: rows.map((r) => this.#serializeSaved(r, false)) };
  }

  /** One saved report with its snapshot. */
  async getSaved(kitchen, id) {
    if (!mongoose.isValidObjectId(String(id))) throw ApiError.notFound('Saved report not found.', 'REPORT_NOT_FOUND');
    const s = await models.SavedReport.findOne({ _id: id, vendor_id: kitchen.vendorId, deleted_at: null }).lean();
    if (!s) throw ApiError.notFound('Saved report not found.', 'REPORT_NOT_FOUND');
    const category = CATEGORIES.find((c) => c.key === s.category);
    if (category && !category.permissions.some((p) => kitchen.can(p))) kitchen.assert(category.permissions[0]);
    return this.#serializeSaved(s, true);
  }

  /** Deletes a saved report. */
  async removeSaved(kitchen, id) {
    await this.getSaved(kitchen, id);
    await models.SavedReport.updateOne({ _id: id }, { $set: { deleted_at: new Date() } });
    return { id: String(id), deleted: true };
  }
}

module.exports = new ReportPreviewService();
Object.assign(module.exports, { parsePeriod, orderClass, recogniseOrder, recogniseProducts, CATEGORIES, PERIODS });
