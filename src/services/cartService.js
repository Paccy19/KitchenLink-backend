const ApiError = require('../utils/ApiError');
const { vendorTypeLabel, orderingRulesFor, nationwideFor, serviceOf, parseSellerService } = require('../config/vendorTypes');
const config = require('../config');
const { parseQuantity } = require('../utils/validators');
const cartRepository = require('../repositories/cartRepository');
const menuItemRepository = require('../repositories/menuItemRepository');
const vendorRepository = require('../repositories/vendorRepository');
const deliveryPricingService = require('./deliveryPricingService');
const { quantityLabel } = require('../utils/productUnits');
// What the customer allows if a product runs out: replace with something similar, ask first, or no replacement.
const SUBSTITUTIONS = ['none', 'similar', 'ask'];

/** Throws unless the seller is approved and active on the marketplace; returns it. */
async function assertVendorListed(menuItem) {
  const vendor = await vendorRepository.findActiveById(menuItem.vendor_id);
  if (!vendor) {
    throw ApiError.conflict(`${menuItem.name} is not available yet.`, 'VENDOR_UNAVAILABLE');
  }
  return vendor;
}

/** The basket a line belongs to (lines saved before services existed are food). */
const lineService = (line) => (line?.service === 'grocery' ? 'grocery' : 'food');

/** A store product's line: its variant, price, and whether it can still be bought in that quantity. */
const serializeProductEntry = (entry) => {
  const product = entry.product_id;
  const vendor = entry.vendor_id;
  const variant = entry.variant_key && entry.variant_key !== 'none'
    ? (product.variants || []).find((v) => String(v._id) === entry.variant_key && v.is_active !== false) || null
    : null;
  const missingVariant = entry.variant_key && entry.variant_key !== 'none' && !variant;
  const listed = product.status === 'published' && !product.deleted_at && !missingVariant;
  const { price_rwf: price, regular_price_rwf: regularPrice, on_promotion: onPromotion } = require('./kitchen/storeStock').sellingPrice(product, variant);
  const left = !product.track_stock ? null : variant ? variant.stock || 0 : product.stock || 0;
  return {
    id: String(entry._id),
    item_type: 'product',
    // Store products have no dish: change or remove them by this line's `id`.
    menu_item_id: null,
    product_id: String(product._id),
    variant_id: variant ? String(variant._id) : null,
    variant_name: variant?.name || '',
    name: product.name,
    description: product.description || '',
    price_rwf: price,
    regular_price_rwf: onPromotion ? regularPrice : null,
    on_promotion: onPromotion,
    quantity: entry.quantity,
    subtotal_rwf: price * entry.quantity,
    image_url: product.image_url || null,
    is_available: listed && (left === null || left >= entry.quantity),
    stock_left: left,
    vendor_id: String(product.vendor_id),
    vendor_name: vendor?.name ?? null,
    // Groceries: how much one quantity is, and what to do if it runs out.
    unit: product.unit || 'piece',
    unit_amount: product.unit_amount || 1,
    quantity_label: quantityLabel(entry.quantity, product.unit || 'piece', product.unit_amount || 1),
    substitution: entry.substitution || 'similar',
    ...(entry.customization && Object.keys(entry.customization).length ? { customization: entry.customization instanceof Map ? Object.fromEntries(entry.customization) : entry.customization } : {}),
  };
};

const serializeCartEntry = (entry) => {
  if (entry.item_type === 'product') return serializeProductEntry(entry);
  const item = entry.menu_item_id;
  const vendor = entry.vendor_id;
  return {
    id: String(entry._id),
    item_type: 'menu',
    menu_item_id: String(item._id),
    name: item.name,
    description: item.description || '',
    price_rwf: item.price_rwf,
    quantity: entry.quantity,
    subtotal_rwf: item.price_rwf * entry.quantity,
    image_url: item.image_url || null,
    is_available: Boolean(item.is_available),
    vendor_id: String(item.vendor_id),
    vendor_name: vendor?.name ?? null,
  };
};

class CartService {
  /**
   * @param {{lat:number, lng:number}|null} coords drop-off point; when given,
   *   delivery is priced by distance, otherwise it is left for checkout.
   */
  async getCart(customerId, coords = null, service = 'food') {
    const entries = (await cartRepository.list(customerId, service)).filter(
      (entry) => (entry.item_type === 'product' ? entry.product_id : entry.menu_item_id)
    );

    const items = entries.map(serializeCartEntry);
    const subtotal = items.reduce((sum, item) => sum + item.subtotal_rwf, 0);
    const vendor = entries[0]?.vendor_id ?? null;

    let quote = null;
    if (coords && vendor) {
      const vendorDoc = await vendorRepository.findById(vendor._id);
      quote = await deliveryPricingService
        .quote(vendorDoc, { latitude: coords.lat, longitude: coords.lng })
        .catch(() => null);
    }
    const fee = quote ? quote.delivery_fee_rwf : null;

    return {
      // This basket's service; `services` gives every basket's count and seller.
      service,
      services: await cartRepository.summary(customerId),
      vendor: vendor
        ? {
            id: String(vendor._id),
            name: vendor.name,
            vendor_type: vendor.vendor_type,
            vendor_type_label: vendorTypeLabel(vendor.vendor_type),
            service: serviceOf(vendor.vendor_type),
            ordering: orderingRulesFor(vendor),
            banner_image_url: vendor.banner_image_url || null,
            delivery_available: Boolean(vendor.delivery_available),
            nationwide: nationwideFor(vendor).enabled,
          }
        : null,
      items,
      item_count: items.reduce((sum, item) => sum + item.quantity, 0),
      subtotal_rwf: subtotal,
      delivery_fee_rwf: fee,
      delivery_distance_km: quote ? quote.distance_km : null,
      // 'delivery' (platform worker), 'vendor_delivery' (the kitchen brings it,
      // far away) or null with a reason when it's too far for this kitchen.
      delivery_fulfillment: quote ? quote.fulfillment : null,
      delivery_unavailable_reason: quote?.unavailable_reason || null,
      platform_delivery_max_km: quote ? quote.platform_max_km : null,
      total_rwf: subtotal + (fee ?? 0),
    };
  }

  /** A basket holds one seller: refuses a second kitchen (or a second grocery shop). */
  async assertVendorCompatible(customerId, vendorId, service = 'food') {
    const others = await cartRepository.findOtherVendorItems(customerId, vendorId, service);
    if (others.length > 0) {
      const what = service === 'grocery' ? 'shop' : 'kitchen';
      throw new ApiError(
        409,
        'CART_VENDOR_CONFLICT',
        `Your ${service === 'grocery' ? 'grocery basket' : 'cart'} already has items from ${others[0].vendor_id?.name ?? `another ${what}`}. Clear it before adding items from a different ${what}.`,
        { service }
      );
    }
  }

  async add(customerId, rawMenuItemId, rawQuantity) {
    const menuItemId = String(rawMenuItemId);
    const quantity = parseQuantity(rawQuantity, { required: false });

    const menuItem = await menuItemRepository.findById(menuItemId).catch(() => null);
    if (!menuItem) {
      throw ApiError.notFound('Menu item not found.', 'MENU_ITEM_NOT_FOUND');
    }
    if (!menuItem.is_available) {
      throw ApiError.conflict(
        `${menuItem.name} is currently unavailable.`,
        'ITEM_UNAVAILABLE'
      );
    }

    const vendor = await assertVendorListed(menuItem);
    const service = serviceOf(vendor.vendor_type);
    await this.assertVendorCompatible(customerId, menuItem.vendor_id, service);
    // Adding a dish already in the cart adds to its quantity: keep the total under the limit.
    const existing = await cartRepository.findByCustomerAndItem(customerId, menuItemId);
    if ((existing?.quantity ?? 0) + quantity > config.limits.cartMaxQuantity) {
      throw ApiError.badRequest(
        `quantity must not exceed ${config.limits.cartMaxQuantity}.`,
        { quantity: `maximum is ${config.limits.cartMaxQuantity}` }
      );
    }
    await cartRepository.upsertQuantity(
      customerId,
      menuItemId,
      menuItem.vendor_id,
      quantity,
      service
    );

    return this.getCart(customerId, null, service);
  }

  /** `key`: a dish's menu_item_id, or a cart line id (store products). */
  /**
   * PATCH /cart/:key { quantity } and/or { substitution } (store products:
   * 'none' or 'similar').
   */
  async updateQuantity(customerId, key, rawQuantity, substitution) {
    const existing = await cartRepository.findLine(customerId, String(key));
    if (!existing) {
      throw ApiError.notFound('Item not in cart.', 'CART_ITEM_NOT_FOUND');
    }
    if (substitution !== undefined) {
      if (!SUBSTITUTIONS.includes(substitution)) throw ApiError.badRequest('substitution must be similar, ask or none.', { substitution: 'similar, ask or none' });
      const { CartItem } = require('../models');
      await CartItem.updateOne({ _id: existing._id, customer_id: customerId }, { $set: { substitution } });
      if (rawQuantity === undefined) return this.getCart(customerId, null, lineService(existing));
    }
    const quantity = parseQuantity(rawQuantity, { required: true });

    if (quantity > config.limits.cartMaxQuantity) {
      throw ApiError.badRequest(
        `quantity must not exceed ${config.limits.cartMaxQuantity}.`,
        { quantity: `maximum is ${config.limits.cartMaxQuantity}` }
      );
    }

    await cartRepository.setLineQuantity(customerId, existing._id, quantity);
    return this.getCart(customerId, null, lineService(existing));
  }

  async removeItem(customerId, key) {
    const existing = await cartRepository.findLine(customerId, String(key));
    const removed = existing ? await cartRepository.removeLine(customerId, existing._id) : false;
    if (!removed) {
      throw ApiError.notFound('Item not in cart.', 'CART_ITEM_NOT_FOUND');
    }
    return this.getCart(customerId, null, lineService(existing));
  }

  /**
   * A product from the kitchen's store, into the same cart as its dishes
   * (Product store module). Stock is only checked here; it is taken at checkout.
   */
  async addProduct(customerId, body = {}) {
    const { Product } = require('../models');
    const moduleService = require('./kitchen/moduleService');
    const productId = String(body.product_id || '');
    const product = /^[a-f0-9]{24}$/i.test(productId)
      ? await Product.findOne({ _id: productId, status: 'published', deleted_at: null }).lean()
      : null;
    if (!product) throw ApiError.notFound('Product not found.', 'PRODUCT_NOT_FOUND');
    await moduleService.assertActive(product.vendor_id, 'store', { audience: 'public' });
    const quantity = parseQuantity(body.quantity, { required: false });
    let variantKey = 'none';
    let variant = null;
    if ((product.variants || []).length) {
      variant = product.variants.find((v) => String(v._id) === String(body.variant_id || '') && v.is_active !== false);
      if (!variant) throw ApiError.badRequest('Pick an option (size, colour …).', { variant_id: 'required for this product' });
      variantKey = String(variant._id);
    }
    const vendor = await assertVendorListed({ name: product.name, vendor_id: product.vendor_id });
    const service = serviceOf(vendor.vendor_type);
    await this.assertVendorCompatible(customerId, product.vendor_id, service);
    const { CartItem } = require('../models');
    const existing = await CartItem.findOne({ customer_id: customerId, product_id: product._id, variant_key: variantKey }).lean();
    const total = (existing?.quantity ?? 0) + quantity;
    if (total > config.limits.cartMaxQuantity) {
      throw ApiError.badRequest(`quantity must not exceed ${config.limits.cartMaxQuantity}.`, { quantity: `maximum is ${config.limits.cartMaxQuantity}` });
    }
    const left = !product.track_stock ? null : variant ? variant.stock || 0 : product.stock || 0;
    if (left !== null && total > left) {
      throw ApiError.conflict(left > 0 ? `Only ${left} of ${product.name}${variant ? ` (${variant.name})` : ''} left.` : `${product.name} is sold out.`, 'OUT_OF_STOCK');
    }
    if (body.substitution !== undefined && !SUBSTITUTIONS.includes(body.substitution)) {
      throw ApiError.badRequest('substitution must be similar, ask or none.', { substitution: 'similar, ask or none' });
    }
    // Marketplace products may ask for something typed in (engraving …): checked here and again at checkout.
    const customization = await require('./marketCatalogService').checkCustomization(product, body.customization);
    await cartRepository.upsertProduct(customerId, product._id, variantKey, product.vendor_id, quantity, service, body.substitution, customization);
    return this.getCart(customerId, null, service);
  }

  /** Empties one basket (food unless `service` says otherwise). */
  async clear(customerId, service = 'food') {
    await cartRepository.clear(customerId, service);
    return this.getCart(customerId, null, service);
  }

  /** `?service=` on cart requests: food (the default) or grocery. */
  parseService(raw) {
    return parseSellerService(raw);
  }

  async replace(customerId, rawItems) {
    if (!Array.isArray(rawItems) || rawItems.length > 50) {
      throw ApiError.badRequest('items must be an array with at most 50 entries.', {
        items: 'expected an array of menu_item_id and quantity entries',
      });
    }

    const aggregated = new Map();
    for (const rawItem of rawItems) {
      const menuItemId = String(rawItem?.menu_item_id ?? '');
      const quantity = parseQuantity(rawItem?.quantity, { required: false });
      const menuItem = await menuItemRepository.findById(menuItemId).catch(() => null);
      if (!menuItem) {
        throw ApiError.notFound('Menu item not found.', 'MENU_ITEM_NOT_FOUND');
      }
      if (!menuItem.is_available) {
        throw ApiError.conflict(`${menuItem.name} is currently unavailable.`, 'ITEM_UNAVAILABLE');
      }
      const vendor = await assertVendorListed(menuItem);
      if (serviceOf(vendor.vendor_type) !== 'food') {
        throw ApiError.conflict(`${menuItem.name} is not sold by a kitchen.`, 'ITEM_UNAVAILABLE');
      }
      const existing = aggregated.get(menuItemId);
      const nextQuantity = (existing?.quantity ?? 0) + quantity;
      if (nextQuantity > config.limits.cartMaxQuantity) {
        throw ApiError.badRequest(
          `quantity must not exceed ${config.limits.cartMaxQuantity}.`,
          { quantity: `maximum is ${config.limits.cartMaxQuantity}` }
        );
      }
      aggregated.set(menuItemId, {
        menu_item_id: menuItem._id,
        vendor_id: menuItem.vendor_id,
        quantity: nextQuantity,
      });
    }

    const entries = [...aggregated.values()];
    if (new Set(entries.map((entry) => String(entry.vendor_id))).size > 1) {
      throw ApiError.conflict(
        'Checkout supports one kitchen at a time. Your cart has items from multiple kitchens.',
        'CART_VENDOR_CONFLICT'
      );
    }

    await cartRepository.replace(customerId, entries);
    return this.getCart(customerId);
  }
}

module.exports = new CartService();
