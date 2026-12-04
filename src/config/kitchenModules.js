/**
 * Optional kitchen modules (KITCHEN_MODULES.md). Everything a kitchen had
 * before modules existed (menu, orders, tables, staff, inventory, suppliers,
 * reservations, delivery, cashier tills, loyalty, the reports page) stays
 * part of every kitchen and is listed in CORE only for display: modules add
 * features, they never take existing ones away.
 *
 * A module: key, label, description, `requires` (modules that must be on
 * first), `default_on` (when the kitchen has made no choice), and `areas`
 * (what it adds, shown to administrators).
 *
 * Adding a module later: add an entry here, gate its routes with
 * requireKitchenModule('<key>') and its public endpoints with
 * moduleService.assertActive. Nothing else in the platform changes.
 */
const MODULES = [
  {
    key: 'store',
    label: 'Product store',
    description: 'Sell things next to your food (coffee machines, beans, cakes…), with stock and a shop page.',
    requires: [],
    default_on: false,
    areas: ['Products & categories', 'Variants & stock', 'Storefront & cart', 'Store orders & fulfilment'],
  },
  {
    key: 'programmes',
    label: 'Programmes & cohorts',
    description: 'Run training, classes or workshops: dates, places, applications and attendance.',
    requires: [],
    default_on: false,
    areas: ['Programmes', 'Cohorts', 'Applications', 'Participants & attendance'],
  },
  {
    key: 'big_events',
    label: 'Big events',
    description: 'Cater weddings, parties and office events: event packages, deposits and delivery to the venue.',
    requires: [],
    // Every kitchen had big events before modules existed: on unless turned off.
    default_on: true,
    areas: ['Event packages & prices per plate', 'Event orders (deposit, then balance)', 'Delivery area & special deliveries'],
  },
  {
    key: 'advanced_reports',
    label: 'Advanced reports',
    description: 'Make detailed reports, download them as PDF or Excel, and keep copies.',
    requires: [],
    default_on: true,
    areas: ['Report preview by category', 'Excel export', 'Saved reports'],
  },
];

/** What every kitchen has, whatever its modules (display only). */
const CORE = [
  'Kitchen profile & settings', 'Staff, roles & permissions', 'Customers & loyalty', 'Menu', 'Orders & payments',
  'Tables & QR ordering', 'Inventory, suppliers & purchase orders', 'Reservations', 'Delivery', 'Cashier tills', 'Reports',
];

const BY_KEY = new Map(MODULES.map((m) => [m.key, m]));
const KEYS = MODULES.map((m) => m.key);

const get = (key) => BY_KEY.get(key) || null;
/** Modules that list `key` in their `requires`. */
const dependentsOf = (key) => MODULES.filter((m) => m.requires.includes(key)).map((m) => m.key);

module.exports = { MODULES, CORE, KEYS, get, dependentsOf };
