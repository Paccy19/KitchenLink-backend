/**
 * What customers browse kitchens by ("Bakery", "Coffee" …), and how each
 * category maps to vendor business types and to department kinds. The one
 * place this mapping lives: a kitchen is in a category when its main
 * `vendor_type` maps to it OR it has an ACTIVE department of that kind, so a
 * restaurant with a bakery counter shows up under Bakery.
 *
 * - cafe ↔ coffee, bakery ↔ bakery, restaurant ↔ restaurant (the "Kitchen"
 *   department), juice_drinks ↔ juice_bar.
 * - bar and desserts exist only as departments.
 * - home_cook, caterer, food_truck, chef, meal_prep and other are business
 *   types only; fast_food, catering and custom departments aren't categories.
 *
 * Codes are the department kind ids (kitchenAccess.DEPARTMENT_CATEGORIES).
 */
const ApiError = require('../utils/ApiError');

const BROWSE_CATEGORIES = [
  { code: 'restaurant', label: 'Restaurant', vendor_types: ['restaurant'], department_kinds: ['restaurant'] },
  { code: 'coffee', label: 'Coffee', vendor_types: ['cafe'], department_kinds: ['coffee'] },
  { code: 'bakery', label: 'Bakery', vendor_types: ['bakery'], department_kinds: ['bakery'] },
  { code: 'juice_bar', label: 'Juice bar', vendor_types: ['juice_drinks'], department_kinds: ['juice_bar'] },
  { code: 'bar', label: 'Bar', vendor_types: [], department_kinds: ['bar'] },
  { code: 'desserts', label: 'Desserts', vendor_types: [], department_kinds: ['desserts'] },
];

const BY_CODE = new Map(BROWSE_CATEGORIES.map((category) => [category.code, category]));
const BY_VENDOR_TYPE = new Map(BROWSE_CATEGORIES.flatMap((c) => c.vendor_types.map((type) => [type, c.code])));
const BY_DEPARTMENT_KIND = new Map(BROWSE_CATEGORIES.flatMap((c) => c.department_kinds.map((kind) => [kind, c.code])));
const DEPARTMENT_KINDS = [...BY_DEPARTMENT_KIND.keys()];

/** The category a vendor type belongs to ('cafe' → 'coffee'), or null. */
const categoryForVendorType = (type) => BY_VENDOR_TYPE.get(type) || null;

/** The category a department kind belongs to ('bakery' → 'bakery'), or null. */
const categoryForDepartmentKind = (kind) => BY_DEPARTMENT_KIND.get(kind) || null;

/**
 * ?category= → its category, or null when absent. A business-type code is
 * accepted too ('cafe' means coffee), so one category never appears as two.
 */
function parseBrowseCategory(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const value = String(raw).trim().toLowerCase();
  const category = BY_CODE.get(value) || BY_CODE.get(categoryForVendorType(value));
  if (!category) {
    throw ApiError.badRequest(`"${raw}" is not a kitchen category.`, {
      category: `expected one of: ${BROWSE_CATEGORIES.map((c) => c.code).join(', ')}`,
    });
  }
  return category;
}

/**
 * The categories a kitchen sells: its main type's category (when it has one)
 * first, then its active departments' kinds; no duplicates.
 */
function offeringsFor(vendorType, activeDepartmentKinds = []) {
  const codes = [categoryForVendorType(vendorType), ...activeDepartmentKinds.map(categoryForDepartmentKind)];
  return [...new Set(codes.filter(Boolean))];
}

module.exports = {
  BROWSE_CATEGORIES,
  DEPARTMENT_KINDS,
  categoryForVendorType,
  categoryForDepartmentKind,
  parseBrowseCategory,
  offeringsFor,
};
