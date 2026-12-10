const mongoose = require('mongoose');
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
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').slice(0, 60);

/* ------------------------------------------------------------ products */

const { available, hasVariants, activeVariants } = require('./storeStock');

const { UNITS, WEIGHT_OR_VOLUME, quantityLabel, unitPrice } = require('../../utils/productUnits');

function priceRange(p) {
  if (!hasVariants(p)) return { from: p.price_rwf, to: p.price_rwf };
  const prices = activeVariants(p).map((v) => v.price_rwf);
  return prices.length ? { from: Math.min(...prices), to: Math.max(...prices) } : { from: p.price_rwf, to: p.price_rwf };
}

function serializeVariant(p, v) {
  const left = available(p, v);
  return {
    id: String(v._id),
    name: v.name,
    attributes: v.attributes instanceof Map ? Object.fromEntries(v.attributes) : v.attributes || {},
    sku: v.sku,
    price_rwf: v.price_rwf,
    stock: p.track_stock ? v.stock : null,
    is_active: v.is_active !== false,
    in_stock: left === null || left > 0,
  };
}

function serializeProduct(p, { categories = new Map(), forStaff = false } = {}) {
  const left = available(p);
  const variants = (forStaff ? p.variants || [] : activeVariants(p)).map((v) => serializeVariant(p, v));
  const out = {
    id: String(p._id),
    vendor_id: String(p.vendor_id),
    name: p.name,
    description: p.description,
    category_id: p.category_id ? String(p.category_id) : null,
    category_name: p.category_id ? categories.get(String(p.category_id))?.name || '' : '',
    brand: p.brand,
    sku: p.sku,
    price_rwf: p.price_rwf,
    price_range: priceRange(p),
    // How it is sold: one quantity = unit_amount unit (e.g. 0.5 kg).
    unit: p.unit || 'piece',
    unit_amount: p.unit_amount || 1,
    step_label: quantityLabel(1, p.unit || 'piece', p.unit_amount || 1),
    unit_price_rwf: unitPrice(p.price_rwf, p.unit_amount || 1),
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
  };
  if (forStaff) {
    Object.assign(out, {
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
      price_rwf: wholeNumber(v.price_rwf === '' || v.price_rwf == null ? 0 : v.price_rwf, `variants[${i}].price_rwf`),
      // Stock of an existing variant changes through stock adjustments (audited), not by editing it.
      stock: kept ? kept.stock : wholeNumber(v.stock ?? 0, `variants[${i}].stock`, { max: 1000000 }),
      is_active: v.is_active !== false,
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
    const priced = (after.price_rwf || 0) > 0 || (after.variants || []).some((v) => v.is_active !== false && v.price_rwf > 0);
    if (after.status === 'published' && !priced) {
      throw ApiError.badRequest('Give it a price (or price its options) before showing it in the store. You can save it as a draft without one.', { price_rwf: 'required to publish' });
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
      filter.$or = [{ name: re }, { sku: re }, { brand: re }, { 'variants.sku': re }];
    }
    let rows = await Product.find(filter).sort({ is_featured: -1, created_at: -1 }).lean();
    if (query.stock === 'low') rows = rows.filter((p) => p.track_stock && available(p) <= (p.low_stock_threshold || 0));
    if (query.stock === 'out') rows = rows.filter((p) => p.track_stock && available(p) <= 0);
    const categories = await this.#categoryMap(kitchen.vendorId);
    return { products: rows.slice(offset, offset + limit).map((p) => serializeProduct(p, { categories, forStaff: true })), meta: { page, limit, total: rows.length } };
  }

  async getProduct(kitchen, id) {
    const p = await this.#product(kitchen, id);
    return serializeProduct(p, { categories: await this.#categoryMap(kitchen.vendorId), forStaff: true });
  }

  async createProduct(kitchen, body = {}, file = null) {
    const data = await this.#parseProduct(kitchen, { ...body, __file: file }, { partial: false });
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
    if (changes(['name', 'description', 'category_id', 'brand', 'sku', 'unit', 'unit_amount', 'track_stock', 'is_featured'])) kitchen.assert('products.update');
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
      emit(kitchen.vendorId, 'store_stock', { title: `Low stock: ${p.name}`, body: `${available(updated)} left`, link: '/vendor-dashboard/store', permission: 'stock.thresholds' });
    }
    return this.getProduct(kitchen, p._id);
  }

  /**
   * Stock that arrived on a purchase order (inventoryService.receivePurchaseOrder,
   * which checked who may receive). Adds `quantity` steps to the product or its
   * option and writes the stock history with the purchase order and supplier.
   * false when the product or option is gone.
   */
  async receiveFromPurchase(kitchen, line, quantity, po) {
    const updated = line.variant_id
      ? await Product.findOneAndUpdate({ _id: line.product_id, vendor_id: kitchen.vendorId, deleted_at: null, 'variants._id': line.variant_id }, { $inc: { 'variants.$.stock': quantity } }, { returnDocument: 'after' }).lean()
      : await Product.findOneAndUpdate({ _id: line.product_id, vendor_id: kitchen.vendorId, deleted_at: null }, { $inc: { stock: quantity } }, { returnDocument: 'after' }).lean();
    if (!updated) return false;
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
    const vendor = await Vendor.findById(vendorId).select('name logo_url image_url vendor_type').lean();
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
      vendor: { id: String(vendor._id), name: vendor.name, vendor_type: vendor.vendor_type, service: require('../../config/vendorTypes').serviceOf(vendor.vendor_type) },
      categories: categories.filter((c) => used.has(String(c._id))).map((c) => ({ id: String(c._id), name: c.name })),
      products: products.map((p) => serializeProduct(p, { categories: catMap })),
    };
  }

  async storefrontProduct(vendorId, productId) {
    await moduleService.assertActive(vendorId, 'store', { audience: 'public' });
    const p = await Product.findOne({ _id: oid(productId, 'product_id'), vendor_id: vendorId, deleted_at: null, status: 'published' }).lean();
    if (!p) throw ApiError.notFound('Product not found.', 'PRODUCT_NOT_FOUND');
    return serializeProduct(p, { categories: await this.#categoryMap(vendorId) });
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
        id: String(i._id), name: i.name, variant_name: i.variant_name, sku: i.sku, quantity: i.quantity, price_rwf: i.price_rwf, subtotal_rwf: i.subtotal_rwf, image_url: i.image_url,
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
