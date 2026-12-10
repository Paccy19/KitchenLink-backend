// GROCERY ROLES: a grocery shop gets shop roles (not Chef/Waiter), the shop
// permission groups, role templates it can add, and each product/stock/picking
// action is checked on the server by its own permission. Roles made with the
// older broad store.* permissions keep working.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let shop;
let kitchen;
let owner;
let kitchenOwner;
let phone = 0;
const tokenFor = (vendor, staffId) => require('../../src/utils/jwt').signToken({ sub: String(vendor._id), role: 'vendor', ...(staffId ? { staff_id: String(staffId) } : {}) });

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const denied = (res) => {
  assert.equal(res.status, 403, JSON.stringify(res.body));
  assert.equal(res.body.error.code, 'KITCHEN_PERMISSION_DENIED');
};

async function employee(vendor, token, permissions) {
  phone += 1;
  const role = ok(await h.api('POST', '/vendor/roles', { token, body: { name: `Role ${phone}`, permissions } }), 201);
  const staff = ok(await h.api('POST', '/vendor/staff', { token, body: { name: `Employee ${phone}`, phone: `0787${String(phone).padStart(6, '0')}`, role_ids: [role.id] } }), 201);
  return tokenFor(vendor, staff.id);
}

before(async () => {
  await h.start();
  models = require('../../src/models');
  ({ vendor: shop } = await h.createKitchen({ name: 'Remera Supermarket', vendor_type: 'supermarket' }));
  ({ vendor: kitchen } = await h.createKitchen({ name: 'Remera Grill' }));
  for (const v of [shop, kitchen]) await models.KitchenModuleState.create({ vendor_id: v._id, enabled: ['store'] });
  owner = tokenFor(shop);
  kitchenOwner = tokenFor(kitchen);
});
after(h.stop);

test('a grocery shop starts with shop roles and sees shop permission groups only', async () => {
  const { roles, catalogue } = ok(await h.api('GET', '/vendor/roles', { token: owner }));
  const names = roles.map((r) => r.name);
  for (const name of ['Store Manager', 'Cashier', 'Picker', 'Packer', 'Stock Controller', 'Delivery Rider']) assert.ok(names.includes(name), `${name} in ${names}`);
  for (const name of ['Chef', 'Server / Waiter', 'Host / Receptionist', 'Store Staff', 'Events Manager']) assert.ok(!names.includes(name), `no ${name} in a shop`);
  const groups = catalogue.groups.map((g) => g.id);
  for (const id of ['products', 'stock', 'picking', 'orders', 'inventory']) assert.ok(groups.includes(id), id);
  for (const id of ['kitchen', 'tables', 'menu', 'reservations', 'store']) assert.ok(!groups.includes(id), `no ${id} group in a shop`);
  assert.ok(catalogue.role_templates.some((t) => t.key === 'shop_stock_auditor' && !t.starting));

  // A kitchen is unchanged.
  const food = ok(await h.api('GET', '/vendor/roles', { token: kitchenOwner }));
  assert.ok(food.roles.some((r) => r.name === 'Chef'));
  assert.ok(!food.catalogue.groups.some((g) => g.id === 'picking'));
  assert.deepEqual(food.catalogue.role_templates, []);
});

test('templates: a shop adds one as a role; a kitchen cannot; only administrators', async () => {
  const role = ok(await h.api('POST', '/vendor/roles/from-template', { token: owner, body: { template_key: 'shop_stock_auditor' } }), 201);
  assert.equal(role.name, 'Stock Auditor');
  assert.ok(role.permissions.includes('stock.adjust'));
  assert.equal((await h.api('POST', '/vendor/roles/from-template', { token: owner, body: { template_key: 'shop_stock_auditor' } })).status, 409, 'not twice');
  assert.equal((await h.api('POST', '/vendor/roles/from-template', { token: kitchenOwner, body: { template_key: 'shop_stock_auditor' } })).status, 400);
  const picker = await employee(shop, owner, ['picking.view_tasks']);
  const refused = await h.api('POST', '/vendor/roles/from-template', { token: picker, body: { template_key: 'shop_refund_officer' } });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error.code, 'KITCHEN_ADMIN_ONLY');
});

test('each product and stock action needs its own permission', async () => {
  const rice = ok(await h.api('POST', '/vendor/store/products', { token: owner, body: { name: 'Rice 1 kg', price_rwf: 1800, stock: 50, status: 'published' } }), 201);
  const stock = (token, body) => h.api('POST', `/vendor/store/products/${rice.id}/stock`, { token, body });
  const edit = (token, body) => h.api('PATCH', `/vendor/store/products/${rice.id}`, { token, body });

  const receiver = await employee(shop, owner, ['products.view', 'stock.view', 'stock.add']);
  ok(await stock(receiver, { delta: 10, reason: 'received' }));
  denied(await stock(receiver, { delta: -3, reason: 'damaged' }));
  denied(await stock(receiver, { delta: -2, reason: 'count' }));
  denied(await h.api('POST', '/vendor/store/products', { token: receiver, body: { name: 'Beans', price_rwf: 1000 } }));

  const expiry = await employee(shop, owner, ['products.view', 'stock.write_off']);
  ok(await stock(expiry, { delta: -3, reason: 'damaged' }));
  denied(await stock(expiry, { delta: 5, reason: 'received' }));
  denied(await h.api('GET', `/vendor/store/products/${rice.id}/stock-history`, { token: expiry }), 'history needs stock.movements');

  const editor = await employee(shop, owner, ['products.view', 'products.update']);
  ok(await edit(editor, { description: 'Long grain' }));
  denied(await edit(editor, { price_rwf: 2000 }));
  denied(await edit(editor, { status: 'draft' }));
  const pricing = await employee(shop, owner, ['products.view', 'products.manage_selling_price']);
  assert.equal(ok(await edit(pricing, { price_rwf: 2000 })).price_rwf, 2000);
  denied(await edit(pricing, { name: 'Rice' }));
  denied(await h.api('DELETE', `/vendor/store/products/${rice.id}`, { token: pricing }));

  const moves = await models.StockMovement.find({ product_id: rice.id }).sort({ created_at: 1 }).lean();
  assert.deepEqual(moves.map((m) => [m.reason, m.delta, m.actor.type]), [['initial', 50, 'owner'], ['purchase', 10, 'staff'], ['waste', -3, 'staff']]);
});

test('older store.* roles keep working through the finer permissions', async () => {
  const manager = await employee(shop, owner, ['store.products']);
  const p = ok(await h.api('POST', '/vendor/store/products', { token: manager, body: { name: 'Sugar', price_rwf: 1500, stock: 5 } }), 201);
  ok(await h.api('PATCH', `/vendor/store/products/${p.id}`, { token: manager, body: { price_rwf: 1600, status: 'published' } }));
  ok(await h.api('POST', `/vendor/store/products/${p.id}/stock`, { token: manager, body: { delta: -1, reason: 'damaged' } }));
  const staff = await employee(shop, owner, ['store.orders']);
  ok(await h.api('GET', '/vendor/store/orders', { token: staff }));
  denied(await h.api('POST', '/vendor/store/products', { token: staff, body: { name: 'Salt', price_rwf: 500 } }));
});

test('purchase orders for shop products: stock moves only when goods are received, once', async () => {
  const supplier = ok(await h.api('POST', '/vendor/suppliers', { token: owner, body: { name: 'Inyange Industries' } }), 201);
  const milk = ok(await h.api('POST', '/vendor/store/products', { token: owner, body: { name: 'Milk 500 ml', price_rwf: 600, stock: 4, status: 'published' } }), 201);
  const soap = ok(await h.api('POST', '/vendor/store/products', { token: owner, body: { name: 'Soap', price_rwf: 900, variants: [{ name: 'Small', price_rwf: 900, stock: 0 }, { name: 'Large', price_rwf: 1500, stock: 1 }], status: 'published' } }), 201);
  const large = soap.variants.find((v) => v.name === 'Large');
  const stockOf = async () => {
    const [m, s] = await Promise.all([models.Product.findById(milk.id).lean(), models.Product.findById(soap.id).lean()]);
    return [m.stock, s.variants.find((v) => String(v._id) === large.id).stock];
  };

  // Bad lines: half steps, an option missing, another shop's product.
  const other = ok(await h.api('POST', '/vendor/store/products', { token: kitchenOwner, body: { name: 'Mug', price_rwf: 4000, stock: 2 } }), 201);
  for (const lines of [[{ product_id: milk.id, quantity: 1.5 }], [{ product_id: soap.id, quantity: 2 }], [{ product_id: other.id, quantity: 2 }]]) {
    assert.equal((await h.api('POST', '/vendor/purchase-orders', { token: owner, body: { supplier_id: supplier.id, lines } })).status, 400, JSON.stringify(lines));
  }

  const po = ok(await h.api('POST', '/vendor/purchase-orders', { token: owner, body: { supplier_id: supplier.id, lines: [{ product_id: milk.id, quantity: 10, unit_cost_rwf: 450 }, { product_id: soap.id, variant_id: large.id, quantity: 5, unit_cost_rwf: 1000 }] } }), 201);
  assert.deepEqual(po.lines.map((l) => [l.kind, l.name, l.quantity]), [['product', 'Milk 500 ml', 10], ['product', 'Soap (Large)', 5]]);
  ok(await h.api('PATCH', `/vendor/purchase-orders/${po.id}`, { token: owner, body: { status: 'sent' } }));
  assert.deepEqual(await stockOf(), [4, 1], 'creating and sending a purchase order adds no stock');

  // Someone who may add stock by hand may not receive a purchase order.
  const adder = await employee(shop, owner, ['products.view', 'stock.add']);
  denied(await h.api('POST', `/vendor/purchase-orders/${po.id}/receive`, { token: adder, body: {} }));

  const receiver = await employee(shop, owner, ['products.view', 'stock.view', 'inventory.receive_deliveries']);
  const part = ok(await h.api('POST', `/vendor/purchase-orders/${po.id}/receive`, { token: receiver, body: { lines: [{ line_id: po.lines[0].id, quantity: 6 }] } }));
  assert.equal(part.status, 'partially_received');
  assert.deepEqual(await stockOf(), [10, 1]);
  const rest = ok(await h.api('POST', `/vendor/purchase-orders/${po.id}/receive`, { token: receiver, body: {} }));
  assert.equal(rest.status, 'received');
  assert.deepEqual(await stockOf(), [14, 6], 'the rest arrived: 4 more milk, 5 large soap');
  assert.equal((await h.api('POST', `/vendor/purchase-orders/${po.id}/receive`, { token: receiver, body: {} })).body.error.code, 'PO_CLOSED', 'never received twice');
  assert.deepEqual(await stockOf(), [14, 6]);

  const moves = await models.StockMovement.find({ purchase_order_id: po.id }).sort({ created_at: 1 }).lean();
  assert.deepEqual(moves.map((m) => [m.reason, m.delta, String(m.supplier_id)]), [['purchase', 6, supplier.id], ['purchase', 4, supplier.id], ['purchase', 5, supplier.id]]);
  const history = ok(await h.api('GET', `/vendor/store/products/${milk.id}/stock-history`, { token: owner }));
  assert.equal(history.movements[0].reason_label, 'Received');
  const expenses = await models.Expense.find({ vendor_id: shop._id, purchase_order_id: po.id }).lean();
  assert.equal(expenses.reduce((s, e) => s + e.amount_rwf, 0), 10 * 450 + 5 * 1000, 'what was received is recorded as a cost');
});
