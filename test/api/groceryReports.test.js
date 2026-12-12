// SHOP REPORTS: the "Shop stock & suppliers" report category in the existing
// preview-first reports (same preview, PDF, Excel and saved snapshots): stock
// value now (at cost only for those who may see cost prices), expiring and
// expired batches, low stock, write-offs, returns, purchases by supplier; and
// till sales counted as sales in the Sales report.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let shop;
let owner;

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const tokenFor = (vendor, staffId) => require('../../src/utils/jwt').signToken({ sub: String(vendor._id), role: 'vendor', ...(staffId ? { staff_id: String(staffId) } : {}) });
const DAY = 86400000;
const statOf = (report, key) => report.summary.find((s) => s.key === key)?.value;
const section = (report, key) => report.sections.find((s) => s.key === key);

before(async () => {
  await h.start();
  models = require('../../src/models');
  ({ vendor: shop } = await h.createKitchen({ name: 'Remera Fresh Market', vendor_type: 'grocery_shop' }));
  await models.KitchenModuleState.create({ vendor_id: shop._id, enabled: ['store', 'advanced_reports'] });
  owner = tokenFor(shop);
});
after(h.stop);

test('the shop report: stock value, expiry, losses, returns, suppliers; till sales are sales', async () => {
  const milk = ok(await h.api('POST', '/vendor/store/products', { token: owner, body: { name: 'Milk 1 L', price_rwf: 1000, cost_price_rwf: 700, stock: 0, low_stock_threshold: 5, status: 'published' } }), 201);
  const rice = ok(await h.api('POST', '/vendor/store/products', { token: owner, body: { name: 'Rice 5 kg', price_rwf: 9000, stock: 3, status: 'published' } }), 201);
  ok(await h.api('POST', `/vendor/store/products/${milk.id}/stock`, { token: owner, body: { delta: 12, reason: 'received', batch_number: 'M-1', expiry_date: new Date(Date.now() + 5 * DAY).toISOString() } }));
  ok(await h.api('POST', `/vendor/store/products/${milk.id}/stock`, { token: owner, body: { delta: 8, reason: 'received', batch_number: 'M-0', expiry_date: new Date(Date.now() - 2 * DAY).toISOString() } }));
  const expired = (await models.Product.findById(milk.id).lean()).batches.find((b) => b.batch_number === 'M-0');
  ok(await h.api('POST', `/vendor/store/products/${milk.id}/stock`, { token: owner, body: { delta: -3, reason: 'damaged', batch_id: String(expired._id) } }));

  // A supplier, an order still on its way, and a purchase paid.
  const supplier = ok(await h.api('POST', '/vendor/suppliers', { token: owner, body: { name: 'Inyange depot' } }), 201);
  await models.PurchaseOrder.create({ vendor_id: shop._id, number: 'PO-T1', supplier_id: supplier.id, status: 'sent', lines: [{ product_id: milk.id, name: 'Milk 1 L', quantity: 20, unit_cost_rwf: 700, received_quantity: 5 }], total_rwf: 14000 });
  await models.Expense.create({ vendor_id: shop._id, date: new Date(), category: 'Stock', amount_rwf: 3500, supplier_id: supplier.id });

  // A till sale: counted in the Sales report, its payment named "Till sale".
  ok(await h.api('POST', '/vendor/cashier/sessions', { token: owner, body: { opening_float_rwf: 0 } }), 201);
  ok(await h.api('POST', '/vendor/store/till/sales', { token: owner, body: { idempotency_key: `r-${Date.now()}`, lines: [{ product_id: rice.id, quantity: 1 }], payments: [{ method: 'cash', amount_rwf: 9000 }] } }), 201);

  const cat = ok(await h.api('GET', '/vendor/reports/catalogue', { token: owner }));
  assert.ok(cat.categories.find((c) => c.key === 'shop')?.available, 'offered to a shop with Advanced reports');

  const report = ok(await h.api('GET', '/vendor/reports/preview?category=shop&period=this_month', { token: owner }));
  // Milk: 12 + 8 - 3 = 17 at 700 cost / 1,000 price; rice: 2 left, no cost price.
  assert.equal(statOf(report, 'value_cost'), 17 * 700);
  assert.equal(statOf(report, 'value_retail'), 17 * 1000 + 2 * 9000);
  assert.match(report.summary.find((s) => s.key === 'value_cost').hint, /1 product without a cost price/);
  assert.equal(statOf(report, 'expiring'), 1);
  assert.equal(statOf(report, 'expired'), 1, 'M-0: 5 of 8 still not written off');
  assert.equal(statOf(report, 'written_off'), 3 * 700);
  assert.equal(statOf(report, 'spent'), 3500);
  assert.equal(statOf(report, 'to_receive'), 15 * 700);
  assert.deepEqual(section(report, 'suppliers').rows.map((r) => [r.supplier, r.spent_rwf, r.open_orders, r.to_receive_rwf]), [['Inyange depot', 3500, 1, 10500]]);
const expiring = section(report, 'expiring').rows;
  assert.deepEqual(expiring.map((r) => r.batch), ['M-0', 'M-1'], 'soonest first');
  assert.equal(expiring[0].state, 'Expired');
  assert.match(expiring[1].state, /^[45] days left$/);
  assert.equal(section(report, 'losses').rows[0].reason, 'Written off');
  assert.ok(report.records.rows.some((r) => r.name === 'Milk 1 L' && r.value_cost_rwf === 17 * 700));

  // Someone without "see cost prices" gets the report without any cost figure.
  const role = ok(await h.api('POST', '/vendor/roles', { token: owner, body: { name: 'Stock clerk', permissions: ['reports.inventory'] } }), 201);
  const staff = ok(await h.api('POST', '/vendor/staff', { token: owner, body: { name: 'Clerk', phone: '0784555001', role_ids: [role.id] } }), 201);
  const clerk = ok(await h.api('GET', '/vendor/reports/preview?category=shop', { token: tokenFor(shop, staff.id) }));
  assert.equal(statOf(clerk, 'value_cost'), undefined);
  assert.ok(!clerk.records.columns.some((c) => c.key.includes('cost')));
  assert.ok(clerk.records.rows.every((r) => !('value_cost_rwf' in r) && !('cost_rwf' in r)));

  // The PDF and Excel come from the same report.
  for (const kind of ['pdf', 'excel']) {
    const file = await fetch(`${h.baseUrl()}/vendor/reports/export/${kind}?category=shop`, { headers: { Authorization: `Bearer ${owner}` } });
    assert.equal(file.status, 200, kind);
    assert.ok((await file.arrayBuffer()).byteLength > 1000, kind);
  }

  // Till sales are sales.
  const sales = ok(await h.api('GET', '/vendor/reports/preview?category=sales&period=today', { token: owner }));
  assert.equal(statOf(sales, 'gross'), 9000);
  const money = ok(await h.api('GET', '/vendor/reports/preview?category=transactions&period=today', { token: owner }));
  assert.ok(JSON.stringify(money).includes('Till sale'));
});
