const mongoose = require('mongoose');
const config = require('../config');
const popularity = require('../config/popularity');
const { DAY_MS } = require('./popularity/scoring');
const ApiError = require('../utils/ApiError');
const vendorRepository = require('../repositories/vendorRepository');
const categoryRepository = require('../repositories/categoryRepository');
const menuItemRepository = require('../repositories/menuItemRepository');
const parsePagination = require('../utils/pagination');
const moduleService = require('./kitchen/moduleService');
const browseCategoryService = require('./browseCategoryService');
const { parseBrowseCategory } = require('../config/browseCategories');
const { serializeEventOffer } = require('../config/eventPackages');
const {
  serializeCategory,
  serializeVendorCard,
  serializeNearbyVendor,
  serializePopularDish,
  serializeDishListing,
} = require('../utils/serializers');
const { nextOpening } = require('../utils/vendorHours');

const DISH_SORTS = ['recommended', 'price_asc', 'price_desc', 'rating', 'delivery_time'];

const assertCategoryId = (categoryId) => {
  if (!mongoose.isValidObjectId(categoryId)) {
    throw ApiError.badRequest('category_id must be a valid id.', {
      category_id: 'expected a valid MongoDB id',
    });
  }
};

class HomeService {
  async getFeed(coords, { vendorTypes = null } = {}) {
    const locationUsed = Boolean(coords);
    const radiusKm = locationUsed ? config.geo.feedRadiusKm : null;

    const { categories } = await this.getCategories();

    let vendorRows;
    if (locationUsed) {
      const { vendors } = await vendorRepository.findNearby({
        coords,
        radiusKm,
        vendorTypes,
        sort: 'distance',
        limit: config.limits.feedVendors,
      });
      vendorRows = vendors.map((v) => ({ vendor: v, distanceKm: v.distance_km }));
    } else {
      const vendors = await vendorRepository.findTopRated(config.limits.feedVendors, { vendorTypes });
      vendorRows = vendors.map((v) => ({ vendor: v, distanceKm: null }));
    }

    const nearbyVendors = vendorRows.map(({ vendor, distanceKm }) =>
      serializeVendorCard(vendor, { distanceKm })
    );

    let popularDishes = [];
    if (locationUsed) {
      const vendorIds = vendorRows.map(({ vendor }) => vendor._id);
      if (vendorIds.length > 0) popularDishes = await this.#popularDishes({ vendorIds });
    } else {
      popularDishes = await this.#popularDishes({});
    }

    return {
      categories,
      nearby_vendors: nearbyVendors,
      popular_dishes: popularDishes,
      meta: {
        location_used: locationUsed,
        radius_km: radiusKm,
        vendor_types: vendorTypes,
      },
    };
  }

  /**
   * "Popular dishes": highest system popularity score first, flags included.
   * One place (the 4th by default) goes to a New dish (added in the last
   * POPULARITY_NEW_DAYS days, available, with a photo, from a live kitchen) so
   * new dishes get seen. Only if one exists; if it is in the list already, it
   * keeps its place (marked new) and no place is reserved.
   */
  async #popularDishes({ vendorIds = null }) {
    const limit = config.limits.feedDishes;
    const dishes = (await menuItemRepository.findPopular({ vendorIds, limit })).map((dish) => serializePopularDish(dish));
    const since = new Date(Date.now() - popularity.newDays * DAY_MS);
    const newDish = await menuItemRepository.findNewForPopular({ vendorIds, since });
    if (!newDish) return dishes;
    const alreadyListed = dishes.find((dish) => dish.id === String(newDish._id));
    if (alreadyListed) {
      alreadyListed.is_new = true;
      return dishes;
    }

    // newSlotPosition counts from 1; a short list gets the dish at its end.
    const insertAt = Math.min(Math.max(popularity.newSlotPosition - 1, 0), dishes.length);
    dishes.splice(insertAt, 0, serializePopularDish(newDish, { isNew: true }));
    return dishes.slice(0, limit);
  }

  /**
   * Every available dish from every active kitchen, paginated, for the
   * homepage "All Dishes" grid. `?category=` (or category_id) filters,
   * `?sort=` orders (see DISH_SORTS).
   */
  async getDishes({ query = {} } = {}) {
    const { limit, page, offset } = parsePagination(query, {
      defaultLimit: config.limits.dishesDefault,
      maxLimit: config.limits.dishesMax,
    });
    const sort = DISH_SORTS.includes(query.sort) ? query.sort : 'recommended';
    const categoryId = query.category || query.category_id || null;
    if (categoryId) assertCategoryId(categoryId);

    const { items, total } = await menuItemRepository.listForCustomers({ categoryId, sort, limit, offset });
    const now = new Date();
    const offsetHours = config.vendor.timezoneOffsetHours;
    return {
      dishes: items.map((dish) =>
        serializeDishListing(dish, {
          nextOpening: nextOpening(dish.vendor?.operating_hours, { now, offsetHours }),
        })
      ),
      meta: {
        page,
        limit,
        total,
        has_more: offset + items.length < total,
        sort,
        category_id: categoryId,
      },
    };
  }

  async getCategories() {
    const [categories, availableCategoryIds] = await Promise.all([
      categoryRepository.findAllActive(config.limits.categories),
      menuItemRepository.findCategoryIdsWithAvailableItems(),
    ]);
    const availableIds = new Set(availableCategoryIds);
    return {
      categories: categories
        .filter((category) => availableIds.has(String(category._id)))
        .map(serializeCategory),
    };
  }

  /** All kitchens in the system; nearby ones first when coordinates are given. */
  async getAllVendors({ coords, categoryId, category = null, vendorTypes = null, eventsOnly = false, guests = null, sort, query }) {
    // ?category=bakery: kitchens whose main type is a bakery OR with an active bakery department.
    const browseCategory = parseBrowseCategory(category);
    const { limit, page, offset } = parsePagination(query, {
      defaultLimit: config.limits.nearbyDefault,
      maxLimit: config.limits.nearbyMax,
    });
    const nearRadiusKm = config.geo.nearYouRadiusKm;
    const meta = {
      limit,
      page,
      offset,
      sort,
      category_id: categoryId || null,
      category: browseCategory?.code ?? null,
      vendor_types: vendorTypes,
      events_only: eventsOnly,
      guests,
      near_radius_km: nearRadiusKm,
      location_used: Boolean(coords),
    };

    let categoryVendorIds = null;
    if (categoryId) {
      assertCategoryId(categoryId);
      categoryVendorIds = await menuItemRepository.findVendorIdsByCategory(categoryId);
      if (categoryVendorIds.length === 0) {
        return { vendors: [], meta: { ...meta, total: 0, nearby_total: 0 } };
      }
    }

    const { vendors, total, nearbyTotal } = await vendorRepository.findAll({
      coords,
      nearRadiusKm,
      categoryVendorIds,
      vendorTypes,
      eventsOnly,
      guests,
      eventVendorIds: eventsOnly ? await moduleService.vendorIdFilter('big_events') : null,
      sort,
      limit,
      offset,
      browse: browseCategory
        ? {
            vendorTypes: browseCategory.vendor_types,
            departmentVendorIds: await browseCategoryService.vendorIdsWithDepartment(browseCategory.department_kinds),
          }
        : null,
    });
    const offerings = await browseCategoryService.offeringsByVendor(vendors);

    return {
      vendors: vendors.map((v) => ({
        ...serializeNearbyVendor(v, { distanceKm: v.distance_km }),
        offerings: offerings.get(String(v._id)) || [],
        // Listed in ?category only through a department (false without ?category).
        matched_by_department: Boolean(v.matched_by_department),
        is_nearby: Boolean(v.is_nearby),
        ...(eventsOnly ? { event: serializeEventOffer(v, guests, v.distance_km) } : {}),
      })),
      meta: { ...meta, total, nearby_total: nearbyTotal },
    };
  }

  /**
   * Customer map: every kitchen whose store is open, anywhere, so customers
   * can explore by panning the map. Distances only when coordinates are given.
   */
  async getMapVendors({ coords, categoryId, vendorTypes = null, eventsOnly = false, guests = null }) {
    const meta = { category_id: categoryId || null, vendor_types: vendorTypes, events_only: eventsOnly, guests, location_used: Boolean(coords) };

    let categoryVendorIds = null;
    if (categoryId) {
      assertCategoryId(categoryId);
      categoryVendorIds = await menuItemRepository.findVendorIdsByCategory(categoryId);
      if (categoryVendorIds.length === 0) {
        return { vendors: [], meta: { ...meta, total: 0, limit: config.limits.mapVendorsMax } };
      }
    }

    const { vendors, total } = await vendorRepository.findOpenForMap({
      coords,
      categoryVendorIds,
      vendorTypes,
      eventsOnly,
      guests,
      eventVendorIds: eventsOnly ? await moduleService.vendorIdFilter('big_events') : null,
      limit: config.limits.mapVendorsMax,
    });

    return {
      vendors: vendors.map((v) => ({
        ...serializeNearbyVendor(v, { distanceKm: v.distance_km }),
        ...(eventsOnly ? { event: serializeEventOffer(v, guests, v.distance_km) } : {}),
      })),
      meta: { ...meta, total, limit: config.limits.mapVendorsMax },
    };
  }

  async getNearbyVendors({ coords, radiusKm, categoryId, vendorTypes = null, sort, query }) {
    if (categoryId) {
      assertCategoryId(categoryId);
      const category = await categoryRepository.findById(categoryId);
      if (!category) {
        throw ApiError.notFound('Category not found.', 'CATEGORY_NOT_FOUND');
      }
    }

    const { limit, page, offset } = parsePagination(query, {
      defaultLimit: config.limits.nearbyDefault,
      maxLimit: config.limits.nearbyMax,
    });

    let categoryVendorIds = null;
    if (categoryId) {
      categoryVendorIds = await menuItemRepository.findVendorIdsByCategory(categoryId);
      if (categoryVendorIds.length === 0) {
        return {
          vendors: [],
          meta: {
            limit,
            page,
            offset,
            total: 0,
            radius_km: radiusKm,
            sort,
            category_id: categoryId,
            vendor_types: vendorTypes,
            location_used: true,
          },
        };
      }
    }

    const { vendors, total } = await vendorRepository.findNearby({
      coords,
      radiusKm,
      categoryVendorIds,
      vendorTypes,
      sort,
      limit,
      offset,
    });

    return {
      vendors: vendors.map((v) =>
        serializeNearbyVendor(v, { distanceKm: v.distance_km })
      ),
      meta: {
        limit,
        page,
        offset,
        total,
        radius_km: radiusKm,
        sort,
        category_id: categoryId || null,
        location_used: true,
      },
    };
  }
}

module.exports = new HomeService();
