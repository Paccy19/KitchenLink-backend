const ApiError = require('../utils/ApiError');
const { parseVendorTypeFilter } = require('../config/vendorTypes');

/**
 * One search for the whole site (the header's search) or for one service
 * (Food, Groceries, Marketplace, Taxi, Nearby services). It asks each
 * service's own search — nothing is searched a second way — and returns the
 * results in one shape, grouped by service:
 *   { kind, id, title, subtitle, image_url, price_rwf, price_label, link }
 * `link` is the website page that opens the result (the app maps it).
 * Nearby services and rental cars need a signed-in customer (like My
 * Neighbour); a service that is closed or fails is left out, never an error.
 */
const SERVICES = ['food', 'grocery', 'marketplace', 'taxi', 'services'];
const LABELS = { food: 'Food', grocery: 'Groceries', marketplace: 'Marketplace', taxi: 'Taxi', services: 'Nearby services' };

const item = (fields) => ({
  kind: fields.kind,
  id: String(fields.id),
  title: fields.title || '',
  subtitle: fields.subtitle || '',
  image_url: fields.image_url || null,
  price_rwf: Number.isFinite(fields.price_rwf) ? fields.price_rwf : null,
  price_label: fields.price_label || null,
  link: fields.link,
});

const shopItem = (vendor, kind) =>
  item({
    kind,
    id: vendor.id,
    title: vendor.name,
    subtitle: [vendor.vendor_type_label, vendor.neighborhood].filter(Boolean).join(' · '),
    image_url: vendor.avatar_url || vendor.banner_image_url,
    link: kind === 'kitchen' ? `/vendor/${vendor.id}` : `/vendor/${vendor.id}/store`,
  });

const productItem = (p, seller) =>
  item({
    kind: 'product',
    id: p.id,
    title: p.name,
    subtitle: [seller?.name, p.step_label && p.step_label !== '1 piece' ? p.step_label : null].filter(Boolean).join(' · '),
    image_url: p.image_url,
    price_rwf: p.price_rwf,
    link: seller?.id ? `/vendor/${seller.id}/store` : '/marketplace',
  });

class SiteSearchService {
  async search({ q, service = 'all', coords = null, customer = null }) {
    const query = String(q || '').trim().slice(0, 60);
    const scope = String(service || 'all').trim().toLowerCase();
    if (scope !== 'all' && !SERVICES.includes(scope)) {
      throw ApiError.badRequest('Choose what to search.', { service: `all or one of: ${SERVICES.join(', ')}` });
    }
    if (query.length < 2) return { query, service: scope, groups: [] };
    const limit = scope === 'all' ? 5 : 20;
    const wanted = scope === 'all' ? SERVICES : [scope];
    const settled = await Promise.allSettled(wanted.map((key) => this.#run(key, { query, coords, customer, limit })));
    const groups = [];
    settled.forEach((result, i) => {
      const key = wanted[i];
      if (result.status === 'rejected') {
        // Closed (Taxi not open, car rental off) or not signed in: left out.
        if (!(result.reason instanceof ApiError)) console.warn(`[search] ${key} failed: ${result.reason?.message}`);
        return;
      }
      const items = result.value || [];
      if (items.length) groups.push({ key, label: LABELS[key], items: items.slice(0, limit), total: items.length });
    });
    return { query, service: scope, groups };
  }

  #run(key, args) {
    if (key === 'food') return this.#food(args);
    if (key === 'grocery') return this.#grocery(args);
    if (key === 'marketplace') return this.#marketplace(args);
    if (key === 'taxi') return this.#taxi(args);
    return this.#services(args);
  }

  /** Kitchens and dishes: the home page's search (food sellers only). */
  async #food({ query, coords, limit }) {
    const found = await require('./searchService').search({ q: query, coords, vendorTypes: parseVendorTypeFilter({ service: 'food' }) });
    return [
      ...found.vendors.slice(0, limit).map((v) => shopItem(v, 'kitchen')),
      ...found.dishes.slice(0, limit).map((d) =>
        item({
          kind: 'dish',
          id: d.id,
          title: d.name,
          subtitle: d.vendor_name || '',
          image_url: d.image_url,
          price_rwf: d.price_rwf,
          link: `/vendor/${d.vendor_id}?dish=${d.id}`,
        })
      ),
    ];
  }

  /** Grocery shops and their products (Groceries' own searches). */
  async #grocery({ query, coords, limit }) {
    const [shops, products] = await Promise.all([
      require('./searchService').search({ q: query, coords, vendorTypes: parseVendorTypeFilter({ service: 'grocery' }) }),
      require('./groceryService').searchProducts({ q: query, limit }),
    ]);
    return [
      ...products.products.map((p) => productItem(p, p.shop)),
      ...shops.vendors.slice(0, limit).map((v) => shopItem(v, 'shop')),
    ];
  }

  /** Marketplace shops and products (the Marketplace's own searches). */
  async #marketplace({ query, coords, limit }) {
    const [shops, products] = await Promise.all([
      require('./searchService').search({ q: query, coords, vendorTypes: parseVendorTypeFilter({ service: 'shop' }) }),
      require('./kitchen/storeService').marketplaceProducts({ q: query, limit }),
    ]);
    return [
      ...products.products.map((p) => productItem(p, p.kitchen)),
      ...shops.vendors.slice(0, limit).map((v) => shopItem(v, 'shop')),
    ];
  }

  /** Rides going to or from a place (Taxi's Find a ride). Taxi closed: none. */
  async #taxi({ query, customer }) {
    const { rides } = await require('./taxi/taxiService').rides(customer, { q: query });
    return rides.map((r) =>
      item({
        kind: 'ride',
        id: r.id,
        title: `${r.origin?.address || ''} → ${r.destination?.address || ''}`,
        subtitle: `${r.seats_available} ${r.seats_available === 1 ? 'seat' : 'seats'} free`,
        price_rwf: r.price_per_seat_rwf,
        link: `/taxi?service=ride&q=${encodeURIComponent(query)}`,
      })
    );
  }

  /** Nearby services and rental cars (My Neighbour): signed-in customers only. */
  async #services({ query, customer, limit }) {
    if (!customer) return [];
    const actor = { type: 'customer', account: customer, staff: null };
    const [services, cars] = await Promise.allSettled([
      require('./nearbyServicesService').list(actor, { q: query }),
      require('./carRentalService').vehicles(actor, { q: query }),
    ]);
    const out = [];
    if (services.status === 'fulfilled') {
      for (const s of services.value.services.slice(0, limit)) {
        out.push(item({
          kind: 'service',
          id: s.id,
          title: s.name,
          subtitle: [s.category_label, s.provider?.name].filter(Boolean).join(' · '),
          image_url: s.image_url,
          price_rwf: s.price_rwf,
          price_label: s.price_label,
          link: `/neighbour/services?service=${s.id}`,
        }));
      }
    }
    if (cars.status === 'fulfilled') {
      for (const v of cars.value.vehicles.slice(0, limit)) {
        out.push(item({
          kind: 'car',
          id: v.id,
          title: v.title,
          subtitle: [v.category_label, v.location?.label].filter(Boolean).join(' · '),
          image_url: v.images?.[0]?.url,
          price_rwf: v.daily_price_rwf,
          price_label: v.daily_price_rwf ? `RWF ${v.daily_price_rwf.toLocaleString('en-US')} / day` : null,
          link: `/neighbour/services?cat=car_rental&vehicle=${v.id}`,
        }));
      }
    }
    return out;
  }
}

module.exports = new SiteSearchService();
