const mongoose = require('mongoose');
const { DAY_MS } = require('../../utils/time');
const { escapeRegex } = require('../../utils/regex');
const ApiError = require('../../utils/ApiError');
const parsePagination = require('../../utils/pagination');
const { resolveImageUrl } = require('../../utils/uploads');
const { Product, ProductCategory, Order, CartItem, Customer, Vendor, StockMovement } = require('../../models');
const config = require('../../config');
const { serializeTicket, paymentBlocks } = require('./ticketService');
const activity = require('./activityService');
const { emit } = require('./alertService');
const moduleService = require('./moduleService');

/**
 * Product store module (KITCHEN_MODULES.md §5): the kitchen's physical
 * products (categories, variants, stock, photos) and its storefront.
 * Buying is the kitchen's normal flow: products go in the same cart as its
 * dishes and check out into one order, one payment and one bill
 * (orderService.checkout). In that order the products share a "Store"
 * ticket, which is confirmed, packed and made ready here; pickup codes,
 * delivery and payment are the order's. Stock: storeStock.js.
 */
const { ObjectId } = mongoose.Types;

const oid = (raw, field) => {
  if (!mongoose.isValidObjectId(String(raw || ''))) throw ApiError.badRequest(`${field} is not a valid id.`, { [field]: 'invalid id' });
  return new ObjectId(String(raw));
};
const text = (raw, field, { max = 200, required = false } = {}) => {
  if (raw === undefined || raw === null) {
    if (required) throw ApiError.badRequest(`${field} is required.`, { [field]: 'required' });
    return undefined;
  }
  if (typeof raw !== 'string') throw ApiError.badRequest(`${field} must be text.`, { [field]: 'expected text' });
  const value = raw.trim();
  if (required && !value) throw ApiError.badRequest(`${field} is required.`, { [field]: 'required' });
  if (value.length > max) throw ApiError.badRequest(`${field} is too long (at most ${max} characters).`, { [field]: `at most ${max} characters` });
  return value;
};
const wholeNumber = (raw, field, { min = 0, max = 100000000 } = {}) => {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw ApiError.badRequest(`${field} must be a whole number from ${min} to ${max}.`, { [field]: `expected ${min}-${max}` });
  return n;
};
const bool = (raw) => raw === true || raw === 'true';
const escapeRe = (s) => escapeRegex(s).slice(0, 60);

/* ------------------------------------------------------------ products */

const { available, hasVariants, activeVariants, sellingPrice } = require('./storeStock');

const { UNITS, WEIGHT_OR_VOLUME, quantityLabel, unitPrice } = require('../../utils/productUnits');

function priceRange(p) {
  const now = sellingPrice(p).price_rwf;
  if (!hasVariants(p)) return { from: now, to: now };
  const prices = activeVariants(p).map((v) => sellingPrice(p, v).price_rwf);
  return prices.length ? { from: Math.min(...prices), to: Math.max(...prices) } : { from: now, to: now };
}

const iso = (d) => (d ? new Date(d).toISOString() : null);
/** Days until a date (negative once past); null without one. */
const daysUntil = (d, now = Date.now()) => (d ? Math.floor((new Date(d).getTime() - now) / DAY_MS) : null);

function serializeVariant(p, v) {
  const left = available(p, v);
  return {
    id: String(v._id),
    name: v.name,
    attributes: v.attributes instanceof Map ? Object.fromEntries(v.attributes) : v.attributes || {},
    sku: v.sku,
    barcode: v.barcode || '',
    ...(() => {
      const sale = sellingPrice(p, v);
      return { price_rwf: sale.price_rwf, regular_price_rwf: sale.regular_price_rwf, on_promotion: sale.on_promotion, promo_price_rwf: v.promo_price_rwf ?? null };
    })(),
    stock: p.track_stock ? v.stock : null,
    is_active: v.is_active !== false,
    in_stock: left === null || left > 0,
    ...(v.image_url ? { image_url: v.image_url } : {}),
  };
}

function serializeProduct(p, { categories = new Map(), forStaff = false, showCost = false, reserved = null } = {}) {
  const left = available(p);
  const sale = sellingPrice(p);
  const variants = (forStaff ? p.variants || [] : activeVariants(p)).map((v) => {
    const out = serializeVariant(p, v);
    if (showCost) out.cost_price_rwf = v.cost_price_rwf ?? null;
    if (forStaff && reserved) out.reserved = reserved.get(`${p._id}:${v._id}`) || 0;
    return out;
  });
  const out = {
    id: String(p._id),
    vendor_id: String(p.vendor_id),
    name: p.name,
    description: p.description,
    category_id: p.category_id ? String(p.category_id) : null,
    category_name: p.category_id ? categories.get(String(p.category_id))?.name || '' : '',
    brand: p.brand,
    sku: p.sku,
    barcode: p.barcode || '',
    // What one step sells for now (the promotional price while the promotion is on).
    price_rwf: sale.price_rwf,
    regular_price_rwf: sale.regular_price_rwf,
    on_promotion: sale.on_promotion || (hasVariants(p) && activeVariants(p).some((v) => sellingPrice(p, v).on_promotion)),
    promo_ends_at: sale.on_promotion || hasVariants(p) ? iso(p.promo_ends_at) : null,
    price_range: priceRange(p),
    // How it is sold: one quantity = unit_amount unit (e.g. 0.5 kg).
    unit: p.unit || 'piece',
    unit_amount: p.unit_amount || 1,
    step_label: quantityLabel(1, p.unit || 'piece', p.unit_amount || 1),
    unit_price_rwf: unitPrice(sale.price_rwf, p.unit_amount || 1),
    sold_by_measure: WEIGHT_OR_VOLUME.includes(p.unit),
    image_url: p.image_url || p.images?.[0] || '',
    images: [p.image_url, ...(p.images || [])].filter(Boolean).filter((u, i, a) => a.indexOf(u) === i),
    track_stock: p.track_stock !== false,
    stock: p.track_stock ? (hasVariants(p) ? left : p.stock) : null,
    stock_label: p.track_stock && left !== null ? quantityLabel(left, p.unit || 'piece', p.unit_amount || 1) : null,
    in_stock: left === null || left > 0,
    has_variants: hasVariants(p),
    variants,
    is_featured: Boolean(p.is_featured),
    rating_avg: p.rating_avg || 0,
    rating_count: p.rating_count || 0,
    // MARKETPLACE catalogue, only on products in a global category.
    ...(p.market_category_id ? { market_category_id: String(p.market_category_id), specs: p.specs || {}, customizations: p.customizations || [] } : {}),
  };
  if (forStaff) {
    // Stock: `stock` is what can still be sold; `reserved` is held by orders not yet handed over;
    // on the shelf now = both (until the order leaves the shop).
    const held = !p.track_stock ? null : reserved ? (hasVariants(p) ? (p.variants || []).reduce((n, v) => n + (reserved.get(`${p._id}:${v._id}`) || 0), 0) : reserved.get(`${p._id}:`) || 0) : null;
    const batches = (p.batches || [])
      .map((b) => ({
        id: String(b._id),
        variant_id: b.variant_id ? String(b.variant_id) : null,
        batch_number: b.batch_number || '',
        expiry_date: iso(b.expiry_date),
        days_to_expiry: daysUntil(b.expiry_date),
        quantity: b.quantity,
        written_off: b.written_off || 0,
        received_at: iso(b.received_at),
        purchase_order_id: b.purchase_order_id ? String(b.purchase_order_id) : null,
      }))
      .sort((a, b) => (a.expiry_date || '9999').localeCompare(b.expiry_date || '9999'));
    Object.assign(out, {
      reserved: held,
      on_hand: held === null || left === null ? null : left + held,
      tax_rate_percent: p.tax_rate_percent || 0,
      promo_price_rwf: p.promo_price_rwf ?? null,
      promo_starts_at: iso(p.promo_starts_at),
      promo_ends_at: iso(p.promo_ends_at),
      batches,
      next_expiry: batches.find((b) => b.expiry_date && b.quantity > b.written_off)?.expiry_date || null,
      ...(showCost ? { cost_price_rwf: p.cost_price_rwf ?? null } : {}),
      status: p.status,
      low_stock_threshold: p.low_stock_threshold || 0,
      low_stock: p.track_stock && left !== null && left <= (p.low_stock_threshold || 0),
      sold_count: p.sold_count || 0,
      created_at: p.created_at,
      updated_at: p.updated_at,
    });
  }
  return out;
}

function parseVariants(raw, existing = []) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw ApiError.badRequest('variants must be a list of at most 100.', { variants: 'expected a list' });
  // An option row left without a name is not an option.
  raw = raw.filter((v) => typeof v?.name === 'string' && v.name.trim());
  if (raw.length > 100) throw ApiError.badRequest('A product can have at most 100 options.', { variants: 'at most 100' });
  const byId = new Map(existing.map((v) => [String(v._id), v]));
  const names = new Set();
  return raw.map((v, i) => {
    const name = text(v?.name, `variants[${i}].name`, { max: 80, required: true });
    if (names.has(name.toLowerCase())) throw ApiError.badRequest(`Two options are called "${name}".`, { [`variants[${i}].name`]: 'duplicate' });
    names.add(name.toLowerCase());
    const attributes = {};
    if (v.attributes && typeof v.attributes === 'object') {
      for (const [k, val] of Object.entries(v.attributes).slice(0, 6)) attributes[String(k).slice(0, 30)] = String(val).slice(0, 60);
    }
    const kept = v.id && byId.get(String(v.id));
    return {
      ...(kept ? { _id: kept._id } : {}),
      name,
      attributes,
      sku: text(v.sku, `variants[${i}].sku`, { max: 60 }) || '',
      barcode: v.barcode !== undefined ? text(v.barcode, `variants[${i}].barcode`, { max: 40 }) || '' : kept?.barcode || '',
      price_rwf: wholeNumber(v.price_rwf === '' || v.price_rwf == null ? 0 : v.price_rwf, `variants[${i}].price_rwf`),
      // Kept as they were when the request leaves them out (someone who may not see costs edits the option).
      cost_price_rwf: v.cost_price_rwf === undefined ? kept?.cost_price_rwf ?? null : v.cost_price_rwf === '' || v.cost_price_rwf === null ? null : wholeNumber(v.cost_price_rwf, `variants[${i}].cost_price_rwf`),
      promo_price_rwf: v.promo_price_rwf === undefined ? kept?.promo_price_rwf ?? null : v.promo_price_rwf === '' || v.promo_price_rwf === null ? null : wholeNumber(v.promo_price_rwf, `variants[${i}].promo_price_rwf`),
      // Stock of an existing variant changes through stock adjustments (audited), not by editing it.
      stock: kept ? kept.stock : wholeNumber(v.stock ?? 0, `variants[${i}].stock`, { max: 1000000 }),
      is_active: v.is_active !== false,
      // Its own picture (marketplace): kept when left out, cleared with ''.
      ...(() => {
        const image = v.image_url === undefined ? kept?.image_url : text(v.image_url, `variants[${i}].image_url`, { max: 500 });
        if (image && !/^(https?:\/\/|\/uploads\/)/.test(image)) throw ApiError.badRequest('An option picture must be an uploaded image.', { [`variants[${i}].image_url`]: 'an image URL' });
        return image ? { image_url: image } : {};
      })(),
    };
  });
}

class StoreService {
  /* ---------------- categories ---------------- */

  async listCategories(kitchen) {
    const [categories, counts] = await Promise.all([
      ProductCategory.find({ vendor_id: kitchen.vendorId, deleted_at: null }).sort({ sort_order: 1, name: 1 }).lean(),
      Product.aggregate([{ $match: { vendor_id: new ObjectId(kitchen.vendorId), deleted_at: null, status: { $ne: 'archived' } } }, { $group: { _id: '$category_id', n: { $sum: 1 } } }]),
    ]);
    const byCat = new Map(counts.map((c) => [String(c._id), c.n]));
    return { categories: categories.map((c) => ({ id: String(c._id), name: c.name, description: c.description, sort_order: c.sort_order, product_count: byCat.get(String(c._id)) || 0 })) };
  }

  async createCategory(kitchen, body = {}) {
    const name = text(body.name, 'name', { max: 60, required: true });
    if (await ProductCategory.exists({ vendor_id: kitchen.vendorId, deleted_at: null, name: { $regex: `^${escapeRe(name)}$`, $options: 'i' } })) {
      throw ApiError.conflict(`You already have a category called "${name}".`, 'CATEGORY_EXISTS');
    }
    const c = await ProductCategory.create({ vendor_id: kitchen.vendorId, name, description: text(body.description, 'description', { max: 300 }) || '', sort_order: body.sort_order !== undefined ? wholeNumber(body.sort_order, 'sort_order', { max: 999 }) : 0 });
    await activity.record(kitchen, { action: 'store.category_created', target_type: 'product_category', target_id: c._id, summary: `Created store category "${name}"` });
    return { id: String(c._id), name: c.name, description: c.description, sort_order: c.sort_order, product_count: 0 };
  }

  async updateCategory(kitchen, id, body = {}) {
    const set = {};
    const name = text(body.name, 'name', { max: 60 });
    if (name) set.name = name;
    const description = text(body.description, 'description', { max: 300 });
    if (description !== undefined) set.description = description;
    if (body.sort_order !== undefined) set.sort_order = wholeNumber(body.sort_order, 'sort_order', { max: 999 });
    const c = await ProductCategory.findOneAndUpdate({ _id: oid(id, 'category_id'), vendor_id: kitchen.vendorId, deleted_at: null }, { $set: set }, { returnDocument: 'after' }).lean();
    if (!c) throw ApiError.notFound('Category not found.', 'CATEGORY_NOT_FOUND');
    return { id: String(c._id), name: c.name, description: c.description, sort_order: c.sort_order };
  }

  /** Removes a category; its products stay, uncategorised. */
  async removeCategory(kitchen, id) {
    const c = await ProductCategory.findOneAndUpdate({ _id: oid(id, 'category_id'), vendor_id: kitchen.vendorId, deleted_at: null }, { $set: { deleted_at: new Date() } }).lean();
    if (!c) throw ApiError.notFound('Category not found.', 'CATEGORY_NOT_FOUND');
    await Product.updateMany({ vendor_id: kitchen.vendorId, category_id: c._id }, { $set: { category_id: null } });
    await activity.record(kitchen, { action: 'store.category_deleted', target_type: 'product_category', target_id: c._id, summary: `Removed store category "${c.name}"` });
    return { id: String(c._id), deleted: true };
  }

  async #categoryMap(vendorId) {
    return new Map((await ProductCategory.find({ vendor_id: vendorId }).lean()).map((c) => [String(c._id), c]));
  }

  /* ---------------- products (kitchen) ---------------- */

  async #product(kitchen, id) {
    const p = await Product.findOne({ _id: oid(id, 'product_id'), vendor_id: kitchen.vendorId, deleted_at: null }).lean();
    if (!p) throw ApiError.notFound('Product not found.', 'PRODUCT_NOT_FOUND');
    return p;
  }

  async #parseProduct(kitchen, body, { partial, current = null }) {
    const out = {};
    const name = text(body.name, 'name', { max: 120 });
    if (name === '' || (!partial && !name)) throw ApiError.badRequest('Give the product a name.', { name: 'required' });
    if (name !== undefined) out.name = name;
    for (const [field, max] of [['description', 4000], ['brand', 80], ['sku', 60]]) {
      const v = text(body[field], field, { max });
      if (v !== undefined) out[field] = v;
    }
    // How it is sold (groceries): a unit and the step one quantity buys.
    if (body.unit !== undefined) {
      if (!UNITS.includes(body.unit)) throw ApiError.badRequest(`unit must be one of: ${UNITS.join(', ')}.`, { unit: UNITS.join(', ') });
      out.unit = body.unit;
    }
    if (body.unit_amount !== undefined && body.unit_amount !== '') {
      const amount = Number(body.unit_amount);
      if (!Number.isFinite(amount) || amount <= 0 || amount > 100000) throw ApiError.badRequest('unit_amount must be a number above 0.', { unit_amount: 'e.g. 1, 0.5, 250' });
      out.unit_amount = Math.round(amount * 1000) / 1000;
    }
    // Price may be left empty (0) while it's a draft or when its options carry the prices.
    if (body.price_rwf !== undefined || !partial) out.price_rwf = wholeNumber(body.price_rwf === '' || body.price_rwf == null ? 0 : body.price_rwf, 'price_rwf');
    // Or a price per unit (per kg, per litre): the price of one step follows.
    if (body.unit_price_rwf !== undefined && body.unit_price_rwf !== '' && body.unit_price_rwf !== null) {
      const perUnit = wholeNumber(body.unit_price_rwf, 'unit_price_rwf');
      out.price_rwf = Math.round(perUnit * (out.unit_amount ?? current?.unit_amount ?? 1));
    }
    if (body.category_id !== undefined) {
      if (body.category_id === null || body.category_id === '') out.category_id = null;
      else {
        const cat = await ProductCategory.findOne({ _id: oid(body.category_id, 'category_id'), vendor_id: kitchen.vendorId, deleted_at: null }).lean();
        if (!cat) throw ApiError.badRequest('That category does not exist.', { category_id: 'unknown category' });
        out.category_id = cat._id;
      }
    }
    if (body.barcode !== undefined) out.barcode = text(body.barcode, 'barcode', { max: 40 }) || '';
    const money = (field) => (body[field] === '' || body[field] === null ? null : wholeNumber(body[field], field));
    if (body.cost_price_rwf !== undefined) out.cost_price_rwf = money('cost_price_rwf');
    if (body.promo_price_rwf !== undefined) out.promo_price_rwf = money('promo_price_rwf');
    for (const field of ['promo_starts_at', 'promo_ends_at']) {
      if (body[field] === undefined) continue;
      if (body[field] === '' || body[field] === null) out[field] = null;
      else {
        const d = new Date(body[field]);
        if (Number.isNaN(d.getTime())) throw ApiError.badRequest(`${field} must be a date.`, { [field]: 'expected a date' });
        out[field] = d;
      }
    }
    if (body.tax_rate_percent !== undefined && body.tax_rate_percent !== '') {
      const rate = Number(body.tax_rate_percent);
      if (!Number.isFinite(rate) || rate < 0 || rate > 100) throw ApiError.badRequest('tax_rate_percent must be from 0 to 100.', { tax_rate_percent: '0-100' });
      out.tax_rate_percent = Math.round(rate * 100) / 100;
    }
    if (body.track_stock !== undefined) out.track_stock = bool(body.track_stock);
    // Opening stock only: after that, stock moves through adjustments.
    if (!current && body.stock !== undefined) out.stock = wholeNumber(body.stock, 'stock', { max: 1000000 });
    if (body.low_stock_threshold !== undefined) out.low_stock_threshold = wholeNumber(body.low_stock_threshold, 'low_stock_threshold', { max: 1000000 });
    if (body.is_featured !== undefined) out.is_featured = bool(body.is_featured);
    if (body.status !== undefined) {
      if (!['draft', 'published', 'archived'].includes(body.status)) throw ApiError.badRequest('status must be draft, published or archived.', { status: 'expected draft, published or archived' });
      out.status = body.status;
    }
    let variants = body.variants;
    if (typeof variants === 'string') {
      try {
        variants = JSON.parse(variants);
      } catch {
        throw ApiError.badRequest('variants must be a list.', { variants: 'expected JSON' });
      }
    }
    const parsed = parseVariants(variants, current?.variants || []);
    if (parsed !== undefined) out.variants = parsed;
    const after = { ...(current || {}), ...out };
    if (after.promo_price_rwf != null && after.promo_price_rwf >= (after.price_rwf || 0) && !(after.variants || []).length) {
      throw ApiError.badRequest('The promotional price must be lower than the regular price.', { promo_price_rwf: 'lower than price_rwf' });
    }
    if (after.promo_starts_at && after.promo_ends_at && new Date(after.promo_ends_at) <= new Date(after.promo_starts_at)) {
      throw ApiError.badRequest('The promotion must end after it starts.', { promo_ends_at: 'after promo_starts_at' });
    }
    for (const [i, v] of (after.variants || []).entries()) {
      if (v.promo_price_rwf != null && v.promo_price_rwf >= v.price_rwf) throw ApiError.badRequest(`The promotional price of ${v.name} must be lower than its price.`, { [`variants[${i}].promo_price_rwf`]: 'lower than price_rwf' });
    }
    // One barcode, one product in a shop (scanning finds exactly one thing).
    const codes = [after.barcode, ...(after.variants || []).map((v) => v.barcode)].filter(Boolean);
    if (new Set(codes).size !== codes.length) throw ApiError.badRequest('Two options have the same barcode.', { barcode: 'duplicate' });
    if (codes.length) {
      const clash = await Product.findOne({ vendor_id: kitchen.vendorId, deleted_at: null, _id: { $ne: current?._id || null }, $or: [{ barcode: { $in: codes } }, { 'variants.barcode': { $in: codes } }] }).select('name').lean();
      if (clash) throw ApiError.conflict(`That barcode is already on ${clash.name}.`, 'BARCODE_TAKEN');
    }
    const priced = (after.price_rwf || 0) > 0 || (after.variants || []).some((v) => v.is_active !== false && v.price_rwf > 0);
    if (after.status === 'published' && !priced) {
      throw ApiError.badRequest('Give it a price (or price its options) before showing it in the store. You can save it as a draft without one.', { price_rwf: 'required to publish' });
    }
    // MARKETPLACE catalogue: a global category, its specifications and buying options (only products that use one).
    if (body.market_category_id !== undefined || body.specs !== undefined || body.customizations !== undefined || current?.market_category_id) {
      await require('../marketCatalogService').applyToProduct(body, current, out);
    }
    const image = await resolveImageUrl({ file: body.__file, image_url: body.image_url, image_base64: body.image_base64 });
    if (image !== undefined) out.image_url = image;
    return out;
  }

  async listProducts(kitchen, query = {}) {
    const { limit, page, offset } = parsePagination(query, { defaultLimit: 50, maxLimit: 200 });
    const filter = { vendor_id: kitchen.vendorId, deleted_at: null };
    filter.status = query.status ? String(query.status) : { $ne: 'archived' };
    if (query.category_id) filter.category_id = oid(query.category_id, 'category_id');
    if (query.search) {
      const re = { $regex: escapeRe(query.search), $options: 'i' };
      filter.$or = [{ name: re }, { sku: re }, { brand: re }, { 'variants.sku': re }, { barcode: String(query.search).trim() }, { 'variants.barcode': String(query.search).trim() }];
    }
    let rows = await Product.find(filter).sort({ is_featured: -1, created_at: -1 }).lean();
    if (query.stock === 'low') rows = rows.filter((p) => p.track_stock && available(p) <= (p.low_stock_threshold || 0));
    if (query.stock === 'out') rows = rows.filter((p) => p.track_stock && available(p) <= 0);
    if (query.barcode) {
      const code = String(query.barcode).trim();
      rows = rows.filter((p) => p.barcode === code || (p.variants || []).some((v) => v.barcode === code));
    }
    if (query.expiring) {
      const within = Date.now() + Math.min(365, Math.max(0, Number(query.expiring) || 0)) * DAY_MS;
      rows = rows.filter((p) => (p.batches || []).some((b) => b.expiry_date && new Date(b.expiry_date).getTime() <= within && b.quantity > (b.written_off || 0)));
    }
    if (query.promotion === 'on') rows = rows.filter((p) => sellingPrice(p).on_promotion || (p.variants || []).some((v) => sellingPrice(p, v).on_promotion));
    const page_ = rows.slice(offset, offset + limit);
    const [categories, reserved] = await Promise.all([this.#categoryMap(kitchen.vendorId), this.#reserved(kitchen.vendorId, page_.map((p) => p._id))]);
    const showCost = kitchen.can('products.view_cost_price');
    return { products: page_.map((p) => serializeProduct(p, { categories, forStaff: true, showCost, reserved })), meta: { page, limit, total: rows.length } };
  }

  async getProduct(kitchen, id) {
    const p = await this.#product(kitchen, id);
    const [categories, reserved] = await Promise.all([this.#categoryMap(kitchen.vendorId), this.#reserved(kitchen.vendorId, [p._id])]);
    return serializeProduct(p, { categories, forStaff: true, showCost: kitchen.can('products.view_cost_price'), reserved });
  }

  /**
   * GET /vendor/store/expiring?days=30 — batches that expire within `days`
   * (or already did) and were not all thrown away, soonest first.
   */
  async expiring(kitchen, query = {}) {
    const days = Math.min(365, Math.max(0, Number(query.days ?? 30) || 0));
    const until = new Date(Date.now() + days * DAY_MS);
    const rows = await Product.find({ vendor_id: kitchen.vendorId, deleted_at: null, status: { $ne: 'archived' }, 'batches.expiry_date': { $lte: until } }).lean();
    const out = [];
    for (const p of rows) {
      for (const b of p.batches || []) {
        if (!b.expiry_date || new Date(b.expiry_date) > until || b.quantity <= (b.written_off || 0)) continue;
        const variant = b.variant_id ? (p.variants || []).find((v) => String(v._id) === String(b.variant_id)) : null;
        const left = b.quantity - (b.written_off || 0);
        out.push({
          product_id: String(p._id),
          product_name: variant ? `${p.name} (${variant.name})` : p.name,
          batch_id: String(b._id),
          variant_id: b.variant_id ? String(b.variant_id) : null,
          batch_number: b.batch_number || '',
          expiry_date: iso(b.expiry_date),
          days_to_expiry: daysUntil(b.expiry_date),
          expired: new Date(b.expiry_date) <= new Date(),
          received: b.quantity,
          not_written_off: left,
          not_written_off_label: quantityLabel(left, p.unit || 'piece', p.unit_amount || 1),
          in_stock_now: variant ? (p.track_stock ? variant.stock : null) : available(p),
        });
      }
    }
    out.sort((a, b) => a.expiry_date.localeCompare(b.expiry_date));
    return { days, batches: out };
  }

  /** Cost, barcodes, VAT and promotions each need their own permission, on create and on edit. */
  #assertFieldPermissions(kitchen, data, current = {}) {
    const differs = (a, b) => JSON.stringify(a ?? null) !== JSON.stringify(b ?? null);
    const changed = (key) => data[key] !== undefined && differs(data[key], current[key]);
    const variantChanged = (key) => data.variants !== undefined && data.variants.some((v) => {
      const before = (current.variants || []).find((x) => String(x._id) === String(v._id));
      return differs(v[key], before?.[key] ?? (key === 'barcode' ? '' : null));
    });
    if (changed('cost_price_rwf') || variantChanged('cost_price_rwf')) kitchen.assert('products.manage_cost_price');
    if (changed('barcode') || changed('sku') || variantChanged('barcode')) kitchen.assert('products.manage_barcodes');
    if (changed('tax_rate_percent')) kitchen.assert('products.manage_tax');
    if (['promo_price_rwf', 'promo_starts_at', 'promo_ends_at'].some(changed) || variantChanged('promo_price_rwf')) kitchen.assert('products.manage_promotions');
  }

  /** Stock held by orders not yet handed over, per "productId:variantId" (and offers waiting for a customer). */
  async #reserved(vendorId, productIds = null) {
    const match = { vendor_id: new ObjectId(vendorId), status: { $nin: ['delivered', 'cancelled'] } };
    const items = { 'items.item_type': 'product', 'items.service_status': { $ne: 'cancelled' } };
    const only = productIds ? { $in: productIds.map((id) => new ObjectId(String(id))) } : null;
    const [held, offered] = await Promise.all([
      Order.aggregate([
        { $match: { ...match, 'items.stock_reserved': true } },
        { $unwind: '$items' },
        { $match: { ...items, 'items.stock_reserved': true, ...(only ? { 'items.product_id': only } : {}) } },
        { $group: { _id: { p: '$items.product_id', v: '$items.variant_id' }, n: { $sum: { $subtract: ['$items.quantity', { $ifNull: ['$items.released_quantity', 0] }] } } } },
      ]),
      Order.aggregate([
        { $match: { ...match, 'items.proposed_substitute.stock_reserved': true } },
        { $unwind: '$items' },
        { $match: { ...items, 'items.proposed_substitute.stock_reserved': true, ...(only ? { 'items.proposed_substitute.product_id': only } : {}) } },
        { $group: { _id: { p: '$items.proposed_substitute.product_id', v: '$items.proposed_substitute.variant_id' }, n: { $sum: '$items.quantity' } } },
      ]),
    ]);
    const map = new Map();
    for (const row of [...held, ...offered]) {
      const key = `${row._id.p}:${row._id.v || ''}`;
      map.set(key, (map.get(key) || 0) + row.n);
    }
    return map;
  }

  /** Stock held by open orders, per "productId:variantId" (stocktakes count it as still in the shop). */
  reservedFor(vendorId, productIds = null) {
    return this.#reserved(vendorId, productIds);
  }

  async createProduct(kitchen, body = {}, file = null) {
    const data = await this.#parseProduct(kitchen, { ...body, __file: file }, { partial: false });
    this.#assertFieldPermissions(kitchen, data);
    const p = await Product.create({ ...data, vendor_id: kitchen.vendorId });
    // Opening stock starts the stock history.
    const opening = [
      ...(p.track_stock && !(p.variants || []).length && p.stock > 0 ? [{ variant_id: null, delta: p.stock }] : []),
      ...(p.track_stock ? (p.variants || []).filter((v) => v.stock > 0).map((v) => ({ variant_id: v._id, delta: v.stock })) : []),
    ];
    if (opening.length) {
      await StockMovement.insertMany(opening.map((o) => ({ vendor_id: kitchen.vendorId, product_id: p._id, variant_id: o.variant_id, delta: o.delta, quantity_after: o.delta, reason: 'initial', note: '', actor: kitchen.actor || { type: 'system', id: null, name: '' } })));
    }
    await activity.record(kitchen, { action: 'store.product_created', target_type: 'product', target_id: p._id, summary: `Added product "${p.name}"` });
    return this.getProduct(kitchen, p._id);
  }

  async updateProduct(kitchen, id, body = {}, file = null) {
    const p = await this.#product(kitchen, id);
    const data = await this.#parseProduct(kitchen, { ...body, __file: file }, { partial: true, current: p });
    // Each kind of change has its own permission (a picker may sell out a product, not reprice it).
    const changes = (keys) => keys.some((key) => data[key] !== undefined && JSON.stringify(data[key]) !== JSON.stringify(p[key]));
    if (changes(['price_rwf'])) kitchen.assert('products.manage_selling_price');
    if (changes(['status'])) kitchen.assert(data.status === 'archived' ? 'products.delete' : 'products.publish');
    if (changes(['low_stock_threshold'])) kitchen.assert('stock.thresholds');
    if (changes(['variants'])) kitchen.assert('products.manage_variants');
    if (changes(['image_url'])) kitchen.assert('products.manage_images');
    if (changes(['name', 'description', 'category_id', 'brand', 'unit', 'unit_amount', 'track_stock', 'is_featured', 'market_category_id', 'specs', 'customizations'])) kitchen.assert('products.update');
    this.#assertFieldPermissions(kitchen, data, p);
    await Product.updateOne({ _id: p._id }, { $set: data });
    await activity.record(kitchen, { action: 'store.product_updated', target_type: 'product', target_id: p._id, summary: `Updated product "${data.name || p.name}"`, details: data.price_rwf !== undefined && data.price_rwf !== p.price_rwf ? { price_from: p.price_rwf, price_to: data.price_rwf } : {} });
    return this.getProduct(kitchen, p._id);
  }

  async addImage(kitchen, id, body = {}, file = null) {
    const p = await this.#product(kitchen, id);
    const url = await resolveImageUrl({ file, image_url: body.image_url, image_base64: body.image_base64 });
    if (!url) throw ApiError.badRequest('Add an image.', { image: 'required' });
    if ((p.images || []).length >= 10) throw ApiError.conflict('A product can have at most 10 extra images.', 'TOO_MANY_IMAGES');
    await Product.updateOne({ _id: p._id }, p.image_url ? { $push: { images: url } } : { $set: { image_url: url } });
    return this.getProduct(kitchen, p._id);
  }

  async removeImage(kitchen, id, body = {}) {
    const p = await this.#product(kitchen, id);
    const url = String(body.image_url || '');
    if (p.image_url === url) {
      const [first, ...rest] = p.images || [];
      await Product.updateOne({ _id: p._id }, { $set: { image_url: first || '', images: rest } });
    } else {
      await Product.updateOne({ _id: p._id }, { $pull: { images: url } });
    }
    return this.getProduct(kitchen, p._id);
  }

  /** Deletes a product never ordered; one that was ordered is archived so its orders keep it. */
  async removeProduct(kitchen, id) {
    const p = await this.#product(kitchen, id);
    const ordered = await Order.exists({ 'items.product_id': p._id });
    await Product.updateOne({ _id: p._id }, ordered ? { $set: { status: 'archived' } } : { $set: { deleted_at: new Date() } });
    await CartItem.deleteMany({ product_id: p._id });
    await activity.record(kitchen, { action: ordered ? 'store.product_archived' : 'store.product_deleted', target_type: 'product', target_id: p._id, summary: `${ordered ? 'Archived' : 'Deleted'} product "${p.name}"` });
    return { id: String(p._id), archived: Boolean(ordered), deleted: !ordered };
  }

  /** Adds or removes stock (a delivery came, a count was wrong, something broke). Never below zero. */
  async adjustStock(kitchen, id, body = {}) {
    const p = await this.#product(kitchen, id);
    if (!p.track_stock) throw ApiError.conflict('This product does not track stock.', 'STOCK_NOT_TRACKED');
    const delta = Number(body.delta);
    if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 1000000) throw ApiError.badRequest('delta must be a whole number other than 0.', { delta: 'expected a non-zero integer' });
    const reason = ['received', 'count', 'damaged', 'returned', 'other'].includes(body.reason) ? body.reason : null;
    if (!reason) throw ApiError.badRequest('Say why the stock changes.', { reason: 'expected received, count, damaged, returned or other' });
    // Who may do which stock change: deliveries and returns in, a count corrected, damaged stock written off, anything else out.
    kitchen.assert(
      reason === 'count' ? 'stock.adjust' : reason === 'damaged' ? 'stock.write_off' : delta > 0 ? 'stock.add' : 'stock.remove'
    );
    // A delivery may carry a batch number and expiry date; a write-off may name the batch it comes from.
    let batch = null;
    if (reason === 'received' && delta > 0 && (body.batch_number || body.expiry_date)) {
      const expiry = body.expiry_date ? new Date(body.expiry_date) : null;
      if (expiry && Number.isNaN(expiry.getTime())) throw ApiError.badRequest('expiry_date must be a date.', { expiry_date: 'expected a date' });
      batch = { variant_id: hasVariants(p) ? oid(body.variant_id, 'variant_id') : null, batch_number: text(body.batch_number, 'batch_number', { max: 60 }) || '', expiry_date: expiry, quantity: delta };
    }
    let fromBatch = null;
    if (body.batch_id) {
      if (reason !== 'damaged' || delta >= 0) throw ApiError.badRequest('A batch is named only when writing off damaged or expired stock.', { batch_id: 'only for write-offs' });
      fromBatch = (p.batches || []).find((b) => String(b._id) === String(body.batch_id));
      if (!fromBatch) throw ApiError.badRequest('That batch is not on this product.', { batch_id: 'unknown batch' });
      if (-delta > fromBatch.quantity - (fromBatch.written_off || 0)) throw ApiError.badRequest(`Only ${fromBatch.quantity - (fromBatch.written_off || 0)} of that batch are left to write off.`, { delta: 'more than the batch' });
    }
    let updated;
    if (hasVariants(p)) {
      const vid = oid(body.variant_id, 'variant_id');
      updated = await Product.findOneAndUpdate(
        { _id: p._id, variants: { $elemMatch: { _id: vid, ...(delta < 0 ? { stock: { $gte: -delta } } : {}) } } },
        { $inc: { 'variants.$.stock': delta } },
        { returnDocument: 'after' }
      ).lean();
    } else {
      updated = await Product.findOneAndUpdate({ _id: p._id, ...(delta < 0 ? { stock: { $gte: -delta } } : {}) }, { $inc: { stock: delta } }, { returnDocument: 'after' }).lean();
    }
    if (!updated) throw ApiError.conflict('There is not that much in stock to remove.', 'NOT_ENOUGH_STOCK');
    if (batch) await Product.updateOne({ _id: p._id }, { $push: { batches: batch } });
    if (fromBatch) await Product.updateOne({ _id: p._id, 'batches._id': fromBatch._id }, { $inc: { 'batches.$.written_off': -delta } });
    const variant = body.variant_id ? (p.variants || []).find((v) => String(v._id) === String(body.variant_id)) : null;
    // The stock history (GET /vendor/store/products/:id/stock-history).
    const after = hasVariants(updated) ? (updated.variants.find((v) => String(v._id) === String(body.variant_id))?.stock ?? null) : updated.stock;
    await StockMovement.create({
      vendor_id: kitchen.vendorId,
      product_id: p._id,
      variant_id: hasVariants(p) ? body.variant_id : null,
      delta,
      quantity_after: after,
      reason: { received: 'purchase', count: 'adjustment', damaged: 'waste', returned: 'return', other: 'adjustment' }[reason],
      note: text(body.note, 'note', { max: 200 }) || reason,
      actor: kitchen.actor || { type: 'system', id: null, name: '' },
    });
    await activity.record(kitchen, {
      action: 'store.stock_adjusted',
      target_type: 'product',
      target_id: p._id,
      summary: `${delta > 0 ? '+' : ''}${delta} ${p.name}${variant ? ` (${variant.name})` : ''}: ${reason}`,
      details: { delta, reason, variant_id: body.variant_id || null, note: text(body.note, 'note', { max: 200 }) || '' },
    });
    if (updated.track_stock && available(updated) <= (updated.low_stock_threshold || 0)) {
      await emit(kitchen.vendorId, 'store_stock', { title: `Low stock: ${p.name}`, body: `${available(updated)} left`, link: '/vendor-dashboard/store', permission: 'stock.thresholds' });
    }
    return this.getProduct(kitchen, p._id);
  }

  /**
   * Stock that arrived on a purchase order (inventoryService.receivePurchaseOrder,
   * which checked who may receive). Adds `quantity` steps to the product or its
   * option and writes the stock history with the purchase order and supplier.
   * false when the product or option is gone.
   */
  async receiveFromPurchase(kitchen, line, quantity, po, { batch_number = '', expiry_date = null } = {}) {
    const updated = line.variant_id
      ? await Product.findOneAndUpdate({ _id: line.product_id, vendor_id: kitchen.vendorId, deleted_at: null, 'variants._id': line.variant_id }, { $inc: { 'variants.$.stock': quantity } }, { returnDocument: 'after' }).lean()
      : await Product.findOneAndUpdate({ _id: line.product_id, vendor_id: kitchen.vendorId, deleted_at: null }, { $inc: { stock: quantity } }, { returnDocument: 'after' }).lean();
    if (!updated) return false;
    if (batch_number || expiry_date) {
      await Product.updateOne({ _id: updated._id }, { $push: { batches: { variant_id: line.variant_id || null, batch_number: String(batch_number).slice(0, 60), expiry_date, quantity, purchase_order_id: po._id } } });
    }
    await StockMovement.create({
      vendor_id: kitchen.vendorId,
      product_id: updated._id,
      variant_id: line.variant_id || null,
      delta: quantity,
      quantity_after: line.variant_id ? (updated.variants.find((v) => String(v._id) === String(line.variant_id))?.stock ?? null) : updated.stock,
      reason: 'purchase',
      purchase_order_id: po._id,
      supplier_id: po.supplier_id || null,
      note: po.number,
      actor: kitchen.actor || { type: 'system', id: null, name: '' },
    });
    return true;
  }

  /** GET /vendor/store/products/:id/stock-history — every stock change of a product. */
  async stockHistory(kitchen, id) {
    const p = await this.#product(kitchen, id);
    const rows = await StockMovement.find({ product_id: p._id }).sort({ created_at: -1 }).limit(200).lean();
    const LABEL = { purchase: 'Received', adjustment: 'Counted / corrected', waste: 'Damaged or expired', return: 'Returned', order: 'Sold', order_cancelled: 'Order cancelled', substitution: 'Substitution', initial: 'Opening stock' };
    const variants = new Map((p.variants || []).map((v) => [String(v._id), v.name]));
    return {
      product: { id: String(p._id), name: p.name, unit: p.unit || 'piece', unit_amount: p.unit_amount || 1 },
      movements: rows.map((m) => ({
        id: String(m._id),
        at: m.created_at,
        delta: m.delta,
        delta_label: `${m.delta > 0 ? '+' : '-'}${quantityLabel(Math.abs(m.delta), p.unit || 'piece', p.unit_amount || 1)}`,
        quantity_after: m.quantity_after,
        reason: m.reason,
        reason_label: LABEL[m.reason] || m.reason,
        variant_name: m.variant_id ? variants.get(String(m.variant_id)) || '' : '',
        order_number: m.order_number || '',
        note: m.note || '',
        by: m.actor?.name || (m.actor?.type === 'system' ? 'KitchenLink' : ''),
      })),
    };
  }

  /* ---------------- storefront (public) ---------------- */

  async storefront(vendorId, query = {}) {
    await moduleService.assertActive(vendorId, 'store', { audience: 'public' });
    const vendor = await Vendor.findById(vendorId).select('name vendor_type banner_image_url profile_image_url neighborhood rating is_open').lean();
    if (!vendor) throw ApiError.notFound('Kitchen not found.', 'VENDOR_NOT_FOUND');
    const filter = { vendor_id: vendorId, deleted_at: null, status: 'published' };
    if (query.category_id) filter.category_id = oid(query.category_id, 'category_id');
    if (query.featured === 'true') filter.is_featured = true;
    if (query.search) {
      const re = { $regex: escapeRe(query.search), $options: 'i' };
      filter.$or = [{ name: re }, { brand: re }, { description: re }];
    }
    const [products, categories] = await Promise.all([
      Product.find(filter).sort({ is_featured: -1, created_at: -1 }).limit(300).lean(),
      ProductCategory.find({ vendor_id: vendorId, deleted_at: null }).sort({ sort_order: 1, name: 1 }).lean(),
    ]);
    const catMap = new Map(categories.map((c) => [String(c._id), c]));
    const used = new Set((await Product.distinct('category_id', { vendor_id: vendorId, deleted_at: null, status: 'published' })).map(String));
    return {
      vendor: {
        id: String(vendor._id),
        name: vendor.name,
        vendor_type: vendor.vendor_type,
        service: require('../../config/vendorTypes').serviceOf(vendor.vendor_type),
        // The shop's pictures, for the page header (like a kitchen's page).
        banner_image_url: vendor.banner_image_url || null,
        avatar_url: vendor.profile_image_url || null,
        neighborhood: vendor.neighborhood || null,
        rating: vendor.rating || 0,
        is_open: vendor.is_open !== false,
      },
      categories: categories.filter((c) => used.has(String(c._id))).map((c) => ({ id: String(c._id), name: c.name })),
      products: products.map((p) => serializeProduct(p, { categories: catMap })),
    };
  }

  /**
   * GET /marketplace/products?q&page&limit — MARKETPLACE: the products of every
   * kitchen whose store is on (food kitchens; grocery shops have Groceries),
   * newest and featured first, or matching a search. Each one says its kitchen,
   * so it goes in the same cart and order as that kitchen's store.
   */
  async marketplaceProducts(query = {}) {
    const { listedTypeCodes, serviceOf, listingOf } = require('../../config/vendorTypes');
    // Kitchens' stores and Marketplace shops (grocery shops are in Groceries).
    const vendorFilter = { vendor_type: { $nin: listedTypeCodes('groceries') }, is_active: true, deleted_at: null };
    const ids = await moduleService.vendorIdFilter('store');
    if (ids) vendorFilter._id = ids;
    const kitchens = await Vendor.find(vendorFilter).select('name vendor_type is_open logo_url').lean();
    const { limit, page, offset } = parsePagination(query, { defaultLimit: 24, maxLimit: 60 });
    const filter = { vendor_id: { $in: kitchens.map((k) => k._id) }, deleted_at: null, status: 'published' };
    const q = String(query.q || query.search || '').trim();
    const catalog = require('../marketCatalogService');
    if (q.length >= 2) {
      const re = { $regex: escapeRe(q), $options: 'i' };
      // Also the model, searchable specifications and SKUs of catalogue products.
      filter.$or = [{ name: re }, { brand: re }, { description: re }, ...(await catalog.searchConditions(re))];
    }
    // The global categories and their filters (only when asked for).
    const browse = await catalog.browseQuery(query);
    if (browse?.and.length) filter.$and = browse.and;
    const SORTS = { popular: { sold_count: -1, created_at: -1 }, rating: { rating_avg: -1, rating_count: -1 }, newest: { created_at: -1 } };
    if (query.sort !== undefined && !SORTS[query.sort]) throw ApiError.badRequest('sort must be popular, rating or newest.', { sort: 'popular, rating or newest' });
    const [products, total] = await Promise.all([
      Product.find(filter).sort(SORTS[query.sort] || { is_featured: -1, created_at: -1 }).skip(offset).limit(limit).lean(),
      Product.countDocuments(filter),
    ]);
    const extra = {};
    if (browse) {
      if (browse.category) extra.category = { id: String(browse.category._id), name: browse.category.name, slug: browse.category.slug };
      const all = browse.filters.length ? await Product.find(filter).select('specs variants.attributes variants.is_active').limit(2000).lean() : [];
      extra.filters = await catalog.facets(browse.filters, all);
    }
    const byKitchen = new Map(kitchens.map((k) => [String(k._id), k]));
    return {
      products: products.map((p) => {
        const k = byKitchen.get(String(p.vendor_id));
        return {
          ...serializeProduct(p),
          kitchen: { id: String(k._id), name: k.name, is_open: k.is_open !== false, service: serviceOf(k.vendor_type), is_shop: listingOf(k.vendor_type) === 'marketplace' },
        };
      }),
      meta: { page, limit, total },
      ...extra,
    };
  }

  async storefrontProduct(vendorId, productId) {
    await moduleService.assertActive(vendorId, 'store', { audience: 'public' });
    const p = await Product.findOne({ _id: oid(productId, 'product_id'), vendor_id: vendorId, deleted_at: null, status: 'published' }).lean();
    if (!p) throw ApiError.notFound('Product not found.', 'PRODUCT_NOT_FOUND');
    const out = serializeProduct(p, { categories: await this.#categoryMap(vendorId) });
    // Its category, specifications, buying options and what to type in (marketplace products).
    const catalog = await require('../marketCatalogService').describeProduct(p);
    if (catalog) out.catalog = catalog;
    return out;
  }

  /* ---------------- store orders (kitchen) ---------------- */

  /**
   * Orders with store products in them: the same orders as everywhere else
   * (one checkout, one payment, one bill). Here only their store ticket is
   * handled: confirm, pack, ready. Pickup codes, delivery and payment follow
   * the order as usual.
   */
  async listOrders(kitchen, query = {}) {
    const { limit, page, offset } = parsePagination(query, { defaultLimit: 30, maxLimit: 100 });
    const filter = { vendor_id: kitchen.vendorId, 'tickets.kind': 'store' };
    if (query.status === 'open') filter.tickets = { $elemMatch: { kind: 'store', status: { $in: ['pending', 'accepted', 'preparing'] } } };
    else if (['pending', 'accepted', 'preparing', 'ready', 'cancelled'].includes(query.status)) filter.tickets = { $elemMatch: { kind: 'store', status: query.status } };
    if (query.search) {
      const re = { $regex: escapeRe(query.search), $options: 'i' };
      filter.$or = [{ order_number: re }, { 'items.name': re }, { 'guest.name': re }];
    }
    const [rows, total, counts, vendor] = await Promise.all([
      Order.find(filter).sort({ created_at: -1 }).skip(offset).limit(limit).lean(),
      Order.countDocuments(filter),
      Order.aggregate([
        { $match: { vendor_id: new ObjectId(kitchen.vendorId), 'tickets.kind': 'store' } },
        { $unwind: '$tickets' },
        { $match: { 'tickets.kind': 'store' } },
        { $group: { _id: '$tickets.status', n: { $sum: 1 } } },
      ]),
      Vendor.findById(kitchen.vendorId).select('operations').lean(),
    ]);
    const customers = new Map((await Customer.find({ _id: { $in: rows.map((o) => o.customer_id).filter(Boolean) } }).select('name phone_number').lean()).map((c) => [String(c._id), c]));
    return {
      orders: rows.map((o) => this.#serializeStoreOrder(kitchen, o, customers.get(String(o.customer_id)), vendor)),
      counts: Object.fromEntries(counts.map((c) => [c._id, c.n])),
      meta: { page, limit, total },
    };
  }

  #serializeStoreOrder(kitchen, order, customer, vendor) {
    const ticket = order.tickets.find((t) => t.kind === 'store');
    const serialized = serializeTicket(ticket, order, null);
    serialized.allowed_next_statuses = (kitchen.can('picking.confirm_items') || kitchen.can('picking.complete')) && !paymentBlocks(order, vendor, 'preparation') ? serialized.allowed_next_statuses : [];
    const others = (order.items || []).filter((i) => i.item_type !== 'product' && i.service_status !== 'cancelled');
    return {
      id: String(order._id),
      order_number: order.order_number,
      created_at: order.created_at,
      customer_name: customer?.name || order.guest?.name || '',
      customer_phone: customer?.phone_number || '',
      fulfillment: order.fulfillment,
      fulfillment_label: config.orders.fulfillmentLabels[order.fulfillment || 'delivery'] || order.fulfillment,
      status: order.status,
      payment_status: order.payment_status,
      payment_hold: paymentBlocks(order, vendor, 'preparation'),
      total_rwf: order.total_rwf,
      store_ticket: serialized,
      // The rest of the same order (dishes from the kitchen), for context.
      other_items: others.map((i) => ({ name: i.name, quantity: i.quantity, department_name: i.department_name })),
      lines: (order.items || []).filter((i) => i.item_type === 'product').map((i) => ({
        id: String(i._id), name: i.name, variant_name: i.variant_name, ...(i.customization && Object.keys(i.customization).length ? { customization: i.customization instanceof Map ? Object.fromEntries(i.customization) : i.customization } : {}), sku: i.sku, quantity: i.quantity, price_rwf: i.price_rwf, subtotal_rwf: i.subtotal_rwf, image_url: i.image_url,
        product_id: i.product_id ? String(i.product_id) : null,
        cancelled: i.service_status === 'cancelled',
        ...require('../../utils/productUnits').groceryItemFields(i),
      })),
      service: order.service || 'food',
    };
  }

  /** Confirm, pack or mark ready the store part of an order (the same ticket stages as the kitchen's). */
  async advance(kitchen, orderId, body = {}) {
    const order = await Order.findOne({ _id: oid(orderId, 'order_id'), vendor_id: kitchen.vendorId }).lean();
    const ticket = order?.tickets?.find((t) => t.kind === 'store');
    if (!ticket) throw ApiError.notFound('This order has no store products.', 'STORE_TICKET_NOT_FOUND');
    // Not packed while the customer still has to answer about a replacement.
    const waiting = body.status === 'ready' ? require('../groceryService').pendingQuestions(order) : [];
    if (waiting.length) {
      throw ApiError.conflict(`Waiting for the customer to answer about ${waiting.map((i) => i.name).join(', ')}. Or take ${waiting.length === 1 ? 'it' : 'them'} off the order.`, 'WAITING_FOR_CUSTOMER');
    }
    const vendor = await Vendor.findById(kitchen.vendorId).lean();
    await require('./ticketService').advance(vendor, kitchen, order._id, ticket._id, body);
    const fresh = await Order.findById(order._id).lean();
    const customer = fresh.customer_id ? await Customer.findById(fresh.customer_id).select('name phone_number').lean() : null;
    return this.#serializeStoreOrder(kitchen, fresh, customer, vendor);
  }
}

module.exports = new StoreService();
Object.assign(module.exports, { available });
