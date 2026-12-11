const { Department, Vendor } = require('../models');
const { typeCodesFor } = require('../config/vendorTypes');
const { BROWSE_CATEGORIES, DEPARTMENT_KINDS, offeringsFor } = require('../config/browseCategories');

/** Departments a customer can browse by: switched on, not removed, of a category kind. */
const ACTIVE_DEPARTMENTS = { is_active: true, deleted_at: null, category: { $in: DEPARTMENT_KINDS } };

/**
 * Browsing kitchens by category (Bakery, Coffee …): which kitchens are in a
 * category through a department, what each kitchen offers, and how many
 * kitchens each category has. The mapping itself is config/browseCategories.js.
 */
class BrowseCategoryService {
  /** Ids of kitchens with an active department of one of these kinds. */
  async vendorIdsWithDepartment(kinds) {
    if (!kinds.length) return [];
    return Department.distinct('vendor_id', { ...ACTIVE_DEPARTMENTS, category: { $in: kinds } });
  }

  /** vendor id → its `offerings` (main type's category, then its active departments' kinds). */
  async offeringsByVendor(vendors) {
    const ids = vendors.map((vendor) => vendor._id);
    const kindsByVendor = new Map();
    if (ids.length) {
      const departments = await Department.find({ ...ACTIVE_DEPARTMENTS, vendor_id: { $in: ids } })
        .select('vendor_id category sort_order')
        .sort({ sort_order: 1 })
        .lean();
      for (const department of departments) {
        const key = String(department.vendor_id);
        if (!kindsByVendor.has(key)) kindsByVendor.set(key, []);
        kindsByVendor.get(key).push(department.category);
      }
    }
    return new Map(vendors.map((vendor) => [String(vendor._id), offeringsFor(vendor.vendor_type, kindsByVendor.get(String(vendor._id)) || [])]));
  }

  /**
   * GET /vendors/categories — every browse category with its number of
   * kitchens (by main type or an active department, each kitchen once).
   * Counts the same kitchens the vendor list shows; empty categories are left out.
   */
  async categoriesWithCounts() {
    const visible = { is_active: true, deleted_at: null, vendor_type: { $in: typeCodesFor('food') } };
    const counts = await Promise.all(
      BROWSE_CATEGORIES.map(async (category) => {
        const departmentVendorIds = await this.vendorIdsWithDepartment(category.department_kinds);
        const vendorCount = await Vendor.countDocuments({
          ...visible,
          $or: [{ vendor_type: { $in: category.vendor_types } }, { _id: { $in: departmentVendorIds } }],
        });
        return { code: category.code, label: category.label, vendor_count: vendorCount };
      })
    );
    return { categories: counts.filter((category) => category.vendor_count > 0) };
  }
}

module.exports = new BrowseCategoryService();
