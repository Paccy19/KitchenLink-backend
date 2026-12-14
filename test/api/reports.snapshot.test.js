// Snapshot of the kitchen reports (services/kitchen/reportService.js,
// reportPreviewService.js, reportExport.js), recorded before their
// readability refactor (B8) so the refactor can prove nothing changed.
//
// The whole test runs on a shifted clock that starts at a fixed moment
// (Wednesday 14 October 2026, 09:05 in Kigali) and ticks on in real time,
// so the data, the report periods, their labels and the hourly buckets land
// in the same place on every run. Data is made through the API (orders, a
// refund, a dine-in table paid at the till, stock, a shop order); then every
// report is recorded: the classic reports for each period, today, history,
// CSV, the PDF's text, every preview category for each period, the Excel
// export read back cell by cell, and saved reports.
//
// After an intended change, re-record with:
//   UPDATE_SNAPSHOTS=1 node --test test/api/reports.snapshot.test.js

/* ------------------------------ fixed clock ------------------------------ */
const FIXED_START = Date.parse('2026-10-14T07:05:00.000Z');
const RealDate = global.Date;
const shift = RealDate.now() - FIXED_START;
// A Proxy, not a subclass: libraries (Mongoose) recognise Date by its name.
const ShiftedDate = new Proxy(RealDate, {
  construct(Target, args) {
    return args.length ? new Target(...args) : new Target(RealDate.now() - shift);
  },
  apply() {
    return new RealDate(RealDate.now() - shift).toString();
  },
  get(Target, key) {
    if (key === 'now') return () => RealDate.now() - shift;
    return Reflect.get(Target, key);
  },
});
global.Date = ShiftedDate;

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('../helpers/testServer');
const { mask } = require('../helpers/snapshotMask');

const SNAPSHOT_FILE = path.join(__dirname, '__snapshots__', 'reports.snapshot.json');
const steps = [];
const pdfText = [];

let models;
let signToken;
let ExcelJS;
let kitchen;
let shop;
let owner;
let shopOwner;

/* ------------------------------- recording ------------------------------- */

const masked = (value) => JSON.parse(mask(JSON.stringify(value === undefined ? null : value)));

async function step(name, res) {
  steps.push({ name, status: res.status, body: masked(res.body) });
  return res.body;
}

/** Downloads a file endpoint: CSV as text, PDF as the text written into it, Excel read back. */
async function download(name, p, token, kind) {
  pdfText.length = 0;
  const res = await fetch(`${h.baseUrl()}${p}`, { headers: { Authorization: `Bearer ${token}` } });
  const headers = {
    type: res.headers.get('content-type'),
    disposition: res.headers.get('content-disposition'),
  };
  const buffer = Buffer.from(await res.arrayBuffer());
  let content;
  if (res.status !== 200) content = JSON.parse(buffer.toString('utf8'));
  else if (kind === 'csv') content = buffer.toString('utf8').split('\n');
  else if (kind === 'pdf') content = [...pdfText];
  else {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);
    content = workbook.worksheets.map((ws) => ({
      name: ws.name,
      rows: ws.getSheetValues().filter(Boolean).map((row) => row.slice(1).map((cell) => (cell && typeof cell === 'object' && 'result' in cell ? cell.result : cell))),
    }));
  }
  steps.push({ name, status: res.status, headers: masked(headers), content: masked(content) });
}

/* --------------------------------- setup --------------------------------- */

before(async () => {
  // Every text drawn into a PDF, in order (the bytes themselves hold timestamps).
  const PDFDocument = require('pdfkit');
  const draw = PDFDocument.prototype.text;
  PDFDocument.prototype.text = function recordedText(text, ...rest) {
    if (text !== undefined && text !== null) pdfText.push(String(text));
    return draw.call(this, text, ...rest);
  };
  ExcelJS = require('exceljs');

  await h.start();
  models = require('../../src/models');
  ({ signToken } = require('../../src/utils/jwt'));
  kitchen = await h.createKitchen({
    name: 'Report Kitchen',
    delivery_available: true,
    dishes: [
      { name: 'Isombe', price_rwf: 4000 },
      { name: 'Brochette', price_rwf: 2500 },
      { name: 'Juice', price_rwf: 1500 },
    ],
  });
  await models.KitchenModuleState.create({ vendor_id: kitchen.vendor._id, enabled: ['store', 'advanced_reports', 'programmes'] });
  owner = signToken({ sub: String(kitchen.vendor._id), role: 'vendor' });
  ({ vendor: shop } = await h.createKitchen({ name: 'Report Shop', vendor_type: 'fresh_produce' }));
  await models.KitchenModuleState.create({ vendor_id: shop._id, enabled: ['store', 'advanced_reports'] });
  shopOwner = signToken({ sub: String(shop._id), role: 'vendor' });
});

after(async () => {
  global.Date = RealDate;
  await h.stop();
});

/* ---------------------------------- data ---------------------------------- */

const dish = (i) => String(kitchen.items[i]._id);
const vendorStatus = (orderId, status) => h.api('PATCH', `/vendor/orders/${orderId}/status`, { token: owner, body: { status } });

async function marketplaceOrders() {
  const a = await h.createCustomer('Report Customer A');
  const b = await h.createCustomer('Report Customer B');
  await h.api('POST', '/cart', { token: a.token, body: { menu_item_id: dish(0), quantity: 2 } });
  await h.api('POST', '/cart', { token: a.token, body: { menu_item_id: dish(2), quantity: 1 } });
  const delivery = await h.api('POST', '/orders/checkout', { token: a.token, body: { delivery_location: h.NEARBY_ADDRESS, ...h.MOBILE_MONEY } });
  await h.api('POST', '/cart', { token: b.token, body: { menu_item_id: dish(1), quantity: 3 } });
  const pickup = await h.api('POST', '/orders/checkout', { token: b.token, body: { fulfillment: 'pickup', ...h.MOBILE_MONEY } });
  for (const status of ['accepted', 'preparing', 'ready']) await vendorStatus(pickup.body.id, status);
  const code = (await models.Order.findById(pickup.body.id).select('+pickup_code').lean()).pickup_code;
  await h.api('POST', `/vendor/orders/${pickup.body.id}/confirm-pickup`, { token: owner, body: { code } });
  await h.api('POST', '/cart', { token: b.token, body: { menu_item_id: dish(0), quantity: 1 } });
  const cancelled = await h.api('POST', '/orders/checkout', { token: b.token, body: { delivery_location: h.NEARBY_ADDRESS, ...h.MOBILE_MONEY } });
  await h.api('POST', `/orders/${cancelled.body.id}/cancel`, { token: b.token, body: { reason: 'Changed plans' } });
  await vendorStatus(delivery.body.id, 'accepted');
  return [delivery.status, pickup.status, cancelled.status];
}

async function tableAtTheTill() {
  const table = (await h.api('POST', '/vendor/tables', { token: owner, body: { label: 'Report table', capacity: 2 } })).body;
  const seats = [];
  for (let i = 0; i < 2; i += 1) {
    const token = table.seats[i].token;
    const session = (await h.api('POST', `/tables/${token}/session`, { body: {} })).body;
    await h.api('POST', `/tables/${token}/orders`, {
      headers: { 'x-dining-session-key': session.session_key },
      body: { items: [{ menu_item_id: dish(i), quantity: 1 }] },
    });
    seats.push(session);
  }
  const balances = (await h.api('GET', `/vendor/tables/${table.id}/seat-balances`, { token: owner })).body;
  const version = (n) => balances.seats.find((s) => s.seat_number === n).balance_version;
  const cash = await h.api('POST', `/vendor/tables/${table.id}/seat-payments`, {
    token: owner,
    body: { idempotency_key: 'report-till-cash-00001', method: 'cash', seats: [{ customer_session_id: seats[0].customer_session_id, amount_rwf: 4000, balance_version: version(1) }] },
  });
  const part = await h.api('POST', `/vendor/tables/${table.id}/seat-payments`, {
    token: owner,
    body: { idempotency_key: 'report-till-part-00001', method: 'other', seats: [{ customer_session_id: seats[1].customer_session_id, amount_rwf: 1000, balance_version: version(2) }] },
  });
  return [cash.status, part.status];
}

async function stock() {
  const flour = await h.api('POST', '/vendor/inventory', { token: owner, body: { name: 'Flour', unit: 'kg', quantity: 20, low_stock_threshold: 5 } });
  const oil = await h.api('POST', '/vendor/inventory', { token: owner, body: { name: 'Oil', unit: 'l', quantity: 3, low_stock_threshold: 4 } });
  const used = await h.api('POST', `/vendor/inventory/${flour.body?.id || flour.body?.item?.id}/adjust`, { token: owner, body: { delta: -6, reason: 'adjustment', note: 'Morning baking' } });
  return [flour.status, oil.status, used.status];
}

async function shopOrder() {
  const product = await h.api('POST', '/vendor/store/products', { token: shopOwner, body: { status: 'published', name: 'Tomatoes', unit: 'kg', unit_amount: 1, price_rwf: 1200, stock: 10 } });
  const buyer = await h.createCustomer('Report Shopper');
  await h.api('POST', '/cart', { token: buyer.token, body: { product_id: product.body.id, quantity: 3 } });
  const order = await h.api('POST', '/orders/checkout', { token: buyer.token, body: { service: 'grocery', fulfillment: 'pickup', ...h.MOBILE_MONEY } });
  return [product.status, order.status];
}

/* --------------------------------- reports -------------------------------- */

const CLASSIC = ['daily', 'weekly', 'monthly', 'yearly'];
const PREVIEW_PERIODS = [
  { period: 'today' },
  { period: 'this_week' },
  { period: 'this_month' },
  { period: 'this_year' },
  { period: 'lifetime' },
  { period: 'yesterday' },
  { period: 'date', date: '2026-10-14' },
  { period: 'range', from: '2026-10-01', to: '2026-10-14' },
];
const qs = (params) => new URLSearchParams(params).toString();

test('kitchen reports give exactly the recorded output', async () => {
  steps.push({ name: 'data: marketplace orders', statuses: await marketplaceOrders() });
  steps.push({ name: 'data: dine-in table paid at the till', statuses: await tableAtTheTill() });
  steps.push({ name: 'data: stock', statuses: await stock() });
  steps.push({ name: 'data: shop order', statuses: await shopOrder() });
  await new Promise((resolve) => setTimeout(resolve, 500));

  // Classic reports.
  for (const period of CLASSIC) await step(`report ${period}`, await h.api('GET', `/vendor/reports?${qs({ period, date: '2026-10-14' })}`, { token: owner }));
  await step('report custom range', await h.api('GET', `/vendor/reports?${qs({ period: 'custom', from: '2026-10-01T00:00:00Z', to: '2026-10-15T00:00:00Z' })}`, { token: owner }));
  await step('report: bad period', await h.api('GET', '/vendor/reports?period=hourly', { token: owner }));
  await step('report: custom too long', await h.api('GET', `/vendor/reports?${qs({ period: 'custom', from: '2024-01-01', to: '2026-01-01' })}`, { token: owner }));
  await step('report today', await h.api('GET', '/vendor/reports/today', { token: owner }));
  await step('report history', await h.api('GET', '/vendor/reports/history', { token: owner }));
  await download('csv weekly', `/vendor/reports/export?${qs({ period: 'weekly', date: '2026-10-14' })}`, owner, 'csv');
  await download('pdf monthly', `/vendor/reports/pdf?${qs({ period: 'monthly', date: '2026-10-14' })}`, owner, 'pdf');

  // Preview-first reports: every category, every period.
  const catalogue = await step('catalogue', await h.api('GET', '/vendor/reports/catalogue', { token: owner }));
  const categories = (catalogue?.categories || []).map((c) => c.key);
  for (const category of categories) {
    for (const params of PREVIEW_PERIODS) {
      await step(`preview ${category} ${JSON.stringify(params)}`, await h.api('GET', `/vendor/reports/preview?${qs({ category, ...params })}`, { token: owner }));
    }
  }
  await step('preview: page 2 of orders', await h.api('GET', `/vendor/reports/preview?${qs({ category: 'orders', period: 'this_month', limit: 2, page: 2 })}`, { token: owner }));
  await step('preview: search', await h.api('GET', `/vendor/reports/preview?${qs({ category: 'orders', period: 'this_month', search: 'Isombe' })}`, { token: owner }));
  await step('preview: unknown category', await h.api('GET', '/vendor/reports/preview?category=weather', { token: owner }));
  await step('preview: future date', await h.api('GET', `/vendor/reports/preview?${qs({ category: 'sales', period: 'date', date: '2026-12-01' })}`, { token: owner }));
  await step('preview: shop owner, shop report', await h.api('GET', `/vendor/reports/preview?${qs({ category: 'shop', period: 'this_month' })}`, { token: shopOwner }));
  for (const category of ['sales', 'shop']) {
    const token = category === 'shop' ? shopOwner : owner;
    await download(`pdf ${category}`, `/vendor/reports/export/pdf?${qs({ category, period: 'this_month' })}`, token, 'pdf');
    await download(`excel ${category}`, `/vendor/reports/export/excel?${qs({ category, period: 'this_month' })}`, token, 'excel');
  }

  // Saved reports.
  const saved = await step('save a report', await h.api('POST', '/vendor/reports/saved', { token: owner, body: { category: 'sales', period: 'this_month', name: 'October sales' } }));
  await step('saved list', await h.api('GET', '/vendor/reports/saved', { token: owner }));
  const savedId = saved?.id || saved?.report?.id;
  await step('saved one', await h.api('GET', `/vendor/reports/saved/${savedId}`, { token: owner }));
  await download('saved pdf', `/vendor/reports/saved/${savedId}/pdf`, owner, 'pdf');
  await download('saved excel', `/vendor/reports/saved/${savedId}/excel`, owner, 'excel');
  await step('delete saved', await h.api('DELETE', `/vendor/reports/saved/${savedId}`, { token: owner }));
  await step('saved one after delete', await h.api('GET', `/vendor/reports/saved/${savedId}`, { token: owner }));

  /* ------------------------------ compare ------------------------------ */
  const text = (value) => JSON.stringify(value, null, 2);
  if (process.env.UPDATE_SNAPSHOTS === '1') {
    fs.mkdirSync(path.dirname(SNAPSHOT_FILE), { recursive: true });
    fs.writeFileSync(SNAPSHOT_FILE, `${text(steps)}\n`);
    return;
  }
  assert.ok(fs.existsSync(SNAPSHOT_FILE), 'No snapshot recorded yet: run with UPDATE_SNAPSHOTS=1 first.');
  const expected = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'));
  assert.deepEqual(steps.map((s) => s.name), expected.map((s) => s.name), 'the list of steps changed');
  steps.forEach((actual, i) => assert.equal(text(actual), text(expected[i]), `report output changed at step "${actual.name}"`));
});
