/**
 * Who can do what inside one kitchen (the kitchen's own staff, not the
 * platform admins: those are in adminAccess.js).
 *
 * - The kitchen account itself (the owner who registered it) can do
 *   everything. So can staff marked `is_admin` (kitchen administrators).
 * - Every other staff member gets the union of their roles' permissions.
 * - Permissions marked `scoped` apply per department: a grant only covers
 *   the departments of the role (role.department_ids), or else the staff
 *   member's own departments, or else the whole kitchen when neither is set.
 *   A department's managers also get DEPARTMENT_MANAGER_PERMISSIONS for it.
 * - `owner` permissions are never given to a role: only administrators have them.
 *
 * The server checks every request against these (requireKitchenPermission);
 * hiding a button in the dashboard is only for convenience.
 */

const GROUPS = [
  { id: 'overview', label: 'Kitchen Overview & Dashboard' },
  { id: 'settings', label: 'Kitchen Settings & Administration' },
  { id: 'staff', label: 'Staff & Employee Management' },
  { id: 'roles', label: 'Roles & Permissions' },
  { id: 'departments', label: 'Services & Departments' },
  { id: 'menu', label: 'Menu & Product Management', service: 'food' },
  { id: 'orders', label: 'Order Management' },
  { id: 'kitchen', label: 'Preparation & Kitchen Operations', service: 'food' },
  { id: 'tables', label: 'Table & QR Code Management', service: 'food' },
  { id: 'service', label: 'Server & Customer Service', service: 'food' },
  { id: 'packing', label: 'Packing & Fulfillment' },
  { id: 'invoices', label: 'Cashier, Invoices & Payments' },
  { id: 'finance', label: 'Financial Management' },
  { id: 'inventory', label: 'Inventory & Stock Management' },
  { id: 'delivery', label: 'Delivery Management' },
  { id: 'customers', label: 'Customer Management' },
  { id: 'reservations', label: 'Reservations & Customer Sessions', service: 'food' },
  { id: 'promotions', label: 'Discounts & Promotions' },
  { id: 'notifications', label: 'Notifications & Communication' },
  { id: 'reports', label: 'Reports & Analytics' },
  { id: 'audit', label: 'Audit Logs & Security' },
  // Optional modules (config/kitchenModules.js): the permissions only work while the module is on.
  { id: 'store', label: 'Product Store (module)', service: 'food' },
  { id: 'programmes', label: 'Programmes & Cohorts (module)', service: 'food' },
  { id: 'events', label: 'Big Events (module)', service: 'food' },
  // Grocery shops (vendor service 'grocery'): their products, product stock and picking.
  { id: 'products', label: 'Products & Catalogue', service: 'grocery' },
  { id: 'stock', label: 'Product Stock', service: 'grocery' },
  { id: 'picking', label: 'Picking, Packing & Substitutions', service: 'grocery' },
  { id: 'returns', label: 'Returns', service: 'grocery' },
];

/*
 * Every permission: [key, label, flags]. Flags:
 *  S = department-scoped (covers only the role's / employee's departments),
 *  A = kitchen administrators only (never put in a role: handing out access,
 *      making administrators, the wallet),
 *  P = planned: the feature is not built yet. It can be put in a role now and
 *      starts working when the feature ships; until then it allows nothing.
 */
const LIST = {
  overview: [
    ['overview.dashboard', 'View kitchen dashboard'],
    ['overview.statistics', 'View kitchen statistics'],
    ['overview.sales', 'View total sales'],
    ['overview.orders', 'View total orders'],
    ['overview.pending_orders', 'View pending orders'],
    ['overview.active_tables', 'View active tables'],
    ['overview.active_employees', 'View active employees'],
    ['overview.department_performance', 'View department performance', 'S'],
    ['overview.financial_summary', 'View financial summaries'],
    ['overview.activity_logs', 'View business activity logs'],
  ],
  settings: [
    ['settings.view_profile', 'View kitchen profile'],
    ['settings.edit_profile', 'Edit kitchen profile'],
    ['settings.images', 'Change kitchen logo and images'],
    ['settings.contact', 'Manage kitchen contact information'],
    ['settings.hours', 'Manage operating hours'],
    ['settings.availability', 'Manage kitchen availability'],
    ['settings.kitchen_settings', 'Configure kitchen-wide settings'],
    ['settings.notifications', 'Manage kitchen notification settings'],
    ['settings.payment_preferences', 'Manage payment preferences'],
    ['settings.order_acceptance', 'Manage order acceptance settings'],
    ['settings.operational_rules', 'Manage kitchen-wide operational rules'],
    ['settings.administrators', 'Manage kitchen administrator accounts', 'A'],
  ],
  staff: [
    ['staff.view', 'View employees'],
    ['staff.create', 'Create employee accounts'],
    ['staff.edit', 'Edit employee accounts'],
    ['staff.deactivate', 'Deactivate employee accounts'],
    ['staff.delete', 'Delete employee accounts'],
    ['staff.invite', 'Invite employees'],
    ['staff.reset_passwords', 'Reset employee passwords'],
    ['staff.assign_departments', 'Assign employees to departments'],
    ['staff.assign_roles', 'Assign roles to employees', 'A'],
    ['staff.assign_multiple_roles', 'Assign multiple roles', 'A'],
    ['staff.view_activity', 'View employee activity'],
    ['staff.view_performance', 'View employee performance'],
    ['staff.schedules', 'Manage employee schedules'],
    ['staff.attendance', 'Manage employee attendance'],
  ],
  roles: [
    ['roles.view', 'View roles'],
    ['roles.create', 'Create custom roles', 'A'],
    ['roles.edit', 'Edit roles', 'A'],
    ['roles.delete', 'Delete roles', 'A'],
    ['roles.assign_permissions', 'Assign permissions', 'A'],
    ['roles.remove_permissions', 'Remove permissions', 'A'],
    ['roles.assign_to_employees', 'Assign roles to employees', 'A'],
    ['roles.department_permissions', 'Manage department-level permissions', 'A'],
    ['roles.history', 'View permission history'],
  ],
  departments: [
    ['departments.view', 'View departments'],
    ['departments.create', 'Create departments'],
    ['departments.edit', 'Edit departments', 'S'],
    ['departments.delete', 'Delete departments'],
    ['departments.activate', 'Activate/deactivate departments', 'S'],
    ['departments.managers', 'Assign department managers', 'A'],
    ['departments.manage_staff', 'Assign employees to departments', 'S'],
    ['departments.manage_hours', 'Manage department operating hours', 'S'],
    ['departments.availability', 'Manage department availability', 'S'],
    ['departments.configure_workflow', 'Configure department workflows', 'S'],
    ['departments.performance', 'View department performance', 'S'],
    ['departments.settings', 'Manage department-specific settings', 'S'],
  ],
  menu: [
    ['menu.view', 'View menu', 'S'],
    ['menu.categories', 'Create product categories'],
    ['menu.categories_edit', 'Edit product categories'],
    ['menu.categories_delete', 'Delete product categories'],
    ['menu.create', 'Create products', 'S'],
    ['menu.edit', 'Edit products', 'S'],
    ['menu.delete', 'Delete products', 'S'],
    ['menu.images', 'Upload product images', 'S'],
    ['menu.prices', 'Manage product prices', 'S'],
    ['menu.descriptions', 'Manage product descriptions', 'S'],
    ['menu.variants', 'Manage product variants', 'S'],
    ['menu.addons', 'Manage product add-ons', 'S'],
    ['menu.availability', 'Manage product availability', 'S'],
    ['menu.activate', 'Activate/deactivate products', 'S'],
    ['menu.assign_departments', 'Assign products to departments', 'S'],
    // (menu.featured is gone: Popular and Best Seller are set by the system. Roles
    // saved with it keep working; unknown permissions are ignored.)
    ['menu.promotions', 'Manage discounts and promotions'],
  ],
  orders: [
    ['orders.view', 'View all orders', 'S'],
    ['orders.receive', 'Receive new orders'],
    ['orders.accept', 'Accept orders'],
    ['orders.reject', 'Reject orders'],
    ['orders.cancel', 'Cancel orders'],
    ['orders.edit', 'Edit orders'],
    ['orders.add_items', 'Add items to orders'],
    ['orders.remove_items', 'Remove items from orders'],
    ['orders.quantities', 'Update order quantities'],
    ['orders.details', 'View order details', 'S'],
    ['orders.assign_employees', 'Assign orders to employees'],
    ['orders.assign_departments', 'Assign orders to departments'],
    ['orders.priorities', 'Manage order priorities'],
    ['orders.history', 'View order history'],
    ['orders.refunds', 'Manage order refunds'],
    ['orders.reopen', 'Reopen orders where permitted'],
    ['orders.change_fulfillment', 'Switch an order from dine-in to takeaway'],
  ],
  kitchen: [
    ['kitchen.view_queue', 'View preparation queues', 'S'],
    ['kitchen.accept_tasks', 'Accept preparation tickets', 'S'],
    ['kitchen.start_preparation', 'Start preparation', 'S'],
    ['kitchen.pause', 'Pause preparation', 'S'],
    ['kitchen.update_progress', 'Update preparation progress', 'S'],
    ['kitchen.mark_ready', 'Mark items as ready', 'S'],
    ['kitchen.cancel_tasks', 'Cancel preparation tasks', 'S'],
    ['kitchen.manage_stations', 'Manage preparation stations', 'S'],
    ['kitchen.assign_tasks', 'Assign tasks to employees', 'S'],
    ['kitchen.view_history', 'View preparation history', 'S'],
    ['kitchen.workflows', 'Manage preparation workflows', 'S'],
    ['kitchen.item_handover', 'Manage item handover'],
    ['kitchen.completed', 'Manage completed orders', 'S'],
    ['kitchen.flag_issues', 'Flag delays, unavailable items or ask for help', 'S'],
  ],
  tables: [
    ['tables.view', 'View tables'],
    ['tables.create', 'Create tables'],
    ['tables.edit', 'Edit tables'],
    ['tables.delete', 'Delete tables'],
    ['tables.activate', 'Activate/deactivate tables'],
    ['tables.qr_generate', 'Generate QR codes'],
    ['tables.qr_download', 'Download QR codes'],
    ['tables.qr_print', 'Print QR codes'],
    ['tables.qr_regenerate', 'Regenerate QR codes'],
    ['tables.sessions_view', 'View table sessions'],
    ['tables.assign_orders', 'Assign orders to tables'],
    ['tables.transfer_orders', 'Transfer orders between tables'],
    ['tables.merge', 'Merge tables'],
    ['tables.split_bills', 'Split table bills'],
    ['tables.seat', 'Seat guests and open table sessions'],
    ['tables.waitlist', 'Manage the waiting list'],
    ['tables.transfer_sessions', 'Move guests to another table'],
    ['tables.close_sessions', 'Close table sessions'],
    ['tables.session_override', 'Close sessions with unresolved items (manager)'],
    ['tables.order_history', 'View table order history'],
  ],
  service: [
    ['service.view_ready', 'View ready orders'],
    ['service.view_assigned', 'View assigned orders'],
    ['service.accept_collection', 'Accept collection tasks'],
    ['service.collect', 'Collect prepared items'],
    ['service.serve', 'Mark items as served'],
    ['service.assign_servers', 'Assign orders to servers'],
    ['service.transfer_servers', 'Transfer orders between servers'],
    ['service.table_info', 'View table information'],
    ['service.customer_requests', 'Manage customer requests'],
    ['service.takeaway', 'View takeaway orders'],
    ['orders.handover', 'Manage collection handovers'],
    ['service.dine_in', 'Manage dine-in service'],
    ['service.order_for_guests', 'Take orders for guests at the table'],
    ['service.request_packing', 'Request leftover packing and takeaway'],
  ],
  packing: [
    ['packing.view', 'View packing tasks'],
    ['packing.pack', 'Pack orders and items'],
    ['packing.handover', 'Hand packed food over'],
    ['packing.report_issue', 'Report packing problems'],
  ],
  invoices: [
    ['invoices.view', 'View invoices'],
    ['invoices.generate', 'Create invoices'],
    ['invoices.edit', 'Edit invoices'],
    ['invoices.receipts', 'Generate receipts'],
    ['invoices.print', 'Print invoices'],
    ['invoices.download', 'Download invoices'],
    ['invoices.process_payment', 'Process payments (all kinds)'],
    ['invoices.payment_history', 'View payment history'],
    ['invoices.cash', 'Record cash payments'],
    ['invoices.digital', 'Process digital payments'],
    ['invoices.partial', 'Manage partial payments'],
    ['invoices.split', 'Manage split bills'],
    ['invoices.discounts', 'Apply authorized discounts'],
    ['invoices.refund', 'Process refunds'],
    ['invoices.cancel', 'Cancel invoices'],
    ['invoices.outstanding', 'View outstanding balances'],
    ['invoices.cashier_sessions', 'Close cashier sessions'],
    ['invoices.cashier_reports', 'View cashier reports'],
  ],
  finance: [
    ['finance.revenue', 'View revenue'],
    ['finance.expenses_view', 'View expenses'],
    ['finance.expenses_record', 'Record expenses'],
    ['finance.expenses_edit', 'Edit expenses'],
    ['finance.expenses_delete', 'Delete expenses'],
    ['finance.profit_loss', 'View profit and loss reports'],
    ['finance.department_revenue', 'View department revenue', 'S'],
    ['finance.payment_summaries', 'View payment summaries'],
    ['finance.transactions', 'View financial transactions'],
    ['finance.settings', 'Manage financial settings'],
    ['finance.export', 'Export financial reports'],
  ],
  inventory: [
    ['inventory.view', 'View inventory', 'S'],
    ['inventory.add', 'Add stock', 'S'],
    ['inventory.update', 'Edit stock', 'S'],
    ['inventory.remove', 'Remove stock', 'S'],
    ['inventory.adjust', 'Adjust stock quantities', 'S'],
    ['inventory.movements', 'Track stock movements', 'S'],
    ['inventory.ingredients', 'Manage ingredients', 'S'],
    ['inventory.raw_materials', 'Manage raw materials', 'S'],
    ['inventory.categories', 'Manage stock categories'],
    ['inventory.low_stock_alerts', 'Set low-stock alerts', 'S'],
    ['inventory.view_alerts', 'View stock alerts', 'S'],
    ['inventory.transfers', 'Manage stock transfers between departments'],
    ['inventory.suppliers', 'Manage suppliers'],
    ['inventory.purchase_orders', 'Create purchase orders'],
    ['inventory.receive_deliveries', 'Receive stock deliveries', 'S'],
    ['inventory.waste', 'Record damaged or wasted stock', 'S'],
    ['inventory.reports', 'View inventory reports', 'S'],
  ],
  delivery: [
    ['delivery.view_orders', 'View delivery orders'],
    ['delivery.assign_workers', 'Assign delivery workers'],
    ['delivery.create_assignments', 'Create delivery assignments'],
    ['delivery.change_assignments', 'Change delivery assignments'],
    ['delivery.view_locations', 'View delivery locations'],
    ['delivery.track', 'Track delivery progress'],
    ['delivery.history', 'View delivery history'],
    ['delivery.fees', 'Manage delivery fees'],
    ['delivery.settings', 'Manage delivery settings'],
    ['delivery.confirm_completion', 'Confirm delivery completion'],
    ['delivery.cancel_assignments', 'Cancel delivery assignments'],
    ['delivery.drive', 'Deliver orders as a kitchen courier (own deliveries only)'],
  ],
  customers: [
    ['customers.view', 'View customers'],
    ['customers.profiles', 'View customer profiles'],
    ['customers.order_history', 'View customer order history'],
    ['customers.manage', 'Manage customer information'],
    ['customers.feedback', 'View customer feedback'],
    ['customers.complaints', 'Respond to customer complaints (messages)'],
    ['customers.loyalty', 'Manage customer loyalty points'],
    ['customers.discounts', 'Manage customer discounts'],
    ['customers.reviews', 'View customer reviews'],
  ],
  reservations: [
    ['reservations.view', 'View reservations'],
    ['reservations.confirm', 'Confirm or reject booking requests'],
    ['reservations.check_in', 'Mark arrivals and no-shows, seat booked guests'],
    ['reservations.deposits', 'Record and refund deposits'],
    ['reservations.preorders', 'Manage pre-orders'],
    ['reservations.create', 'Create reservations'],
    ['reservations.edit', 'Edit reservations'],
    ['reservations.cancel', 'Cancel reservations'],
    ['reservations.assign_tables', 'Assign tables to reservations'],
    ['reservations.table_availability', 'Manage table availability'],
    ['reservations.active_sessions', 'View active dining sessions'],
    ['reservations.manage_sessions', 'Manage customer table sessions'],
    ['reservations.extend_close', 'Extend or close sessions'],
  ],
  promotions: [
    ['promotions.view', 'View promotions'],
    ['promotions.create', 'Create promotions'],
    ['promotions.edit', 'Edit promotions'],
    ['promotions.delete', 'Delete promotions'],
    ['promotions.codes', 'Create discount codes'],
    ['promotions.manual_discounts', 'Apply manual discounts'],
    ['promotions.campaigns', 'Configure promotional campaigns'],
    ['promotions.products', 'Manage product-specific discounts'],
    ['promotions.departments', 'Manage department-specific promotions'],
  ],
  notifications: [
    ['notifications.view', 'View notifications'],
    ['notifications.internal', 'Send internal notifications'],
    ['notifications.customer', 'Send customer notifications'],
    ['notifications.preferences', 'Manage notification preferences'],
    ['notifications.history', 'View notification history'],
    ['notifications.order_alerts', 'Manage order alerts'],
    ['notifications.employee_alerts', 'Manage employee alerts'],
  ],
  reports: [
    ['reports.sales', 'View sales reports'],
    ['reports.orders', 'View order reports'],
    ['reports.products', 'View product performance'],
    ['reports.departments', 'View department performance', 'S'],
    ['reports.employees', 'View employee performance'],
    ['reports.inventory', 'View inventory reports', 'S'],
    ['reports.financial', 'View financial reports'],
    ['reports.customers', 'View customer reports'],
    ['reports.payments', 'View payment reports'],
    ['reports.export', 'Export reports'],
    ['reports.historical', 'View historical analytics'],
    ['reports.saved', 'Save report snapshots'],
  ],
  audit: [
    ['audit.kitchen_logs', 'View kitchen activity logs'],
    ['audit.employee_logs', 'View employee activity logs'],
    ['audit.financial_logs', 'View financial activity logs'],
    ['audit.permission_changes', 'View permission changes'],
    ['audit.order_history', 'View order modification history'],
    ['audit.login_history', 'View login history'],
    ['audit.manage_access', 'Manage employee access', 'A'],
    ['audit.revoke_sessions', 'Revoke employee sessions'],
    ['audit.security_events', 'View security events'],
  ],
  store: [
    ['store.view', 'View store products and orders'],
    ['store.products', 'Create and edit store products, categories, variants and stock'],
    ['store.orders', 'Handle store orders (confirm, pack, hand over, cancel)'],
  ],
  products: [
    ['products.view', 'View products and prices'],
    ['products.create', 'Create products'],
    ['products.update', 'Edit products (name, description, brand, units)'],
    ['products.delete', 'Archive products'],
    ['products.publish', 'Publish and unpublish products'],
    ['products.manage_images', 'Manage product images'],
    ['products.manage_variants', 'Manage product variants (sizes, packs)'],
    ['products.manage_selling_price', 'Change selling prices'],
    ['products.manage_availability', 'Mark products available or sold out'],
    ['products.view_cost_price', 'See cost prices and stock value'],
    ['products.manage_cost_price', 'Change cost prices'],
    ['products.manage_barcodes', 'Manage barcodes and SKUs'],
    ['products.manage_tax', 'Set the VAT included in prices'],
    ['products.manage_promotions', 'Set promotional prices and their dates'],
    ['categories.view', 'View product categories'],
    ['categories.create', 'Create product categories'],
    ['categories.update', 'Edit product categories'],
    ['categories.delete', 'Delete product categories'],
  ],
  stock: [
    ['stock.view', 'View product stock levels'],
    ['stock.add', 'Add stock (deliveries, returns)'],
    ['stock.remove', 'Remove stock'],
    ['stock.adjust', 'Correct stock after a count'],
    ['stock.write_off', 'Write off damaged or expired stock'],
    ['stock.movements', 'View stock history (who changed what)'],
    ['stock.thresholds', 'Set low-stock levels'],
    ['stock.count', 'Count stock (stocktakes)'],
    ['stock.approve_counts', 'Approve stocktakes (the counted stock replaces the system stock)'],
  ],
  picking: [
    ['picking.view_tasks', 'View shop orders to pick and pack'],
    ['picking.confirm_items', 'Confirm orders and pack them'],
    ['picking.report_unavailable', 'Report items that ran out'],
    ['picking.propose_substitution', 'Replace items that ran out (when the customer allows it)'],
    ['picking.complete', 'Mark orders ready for pickup or delivery'],
  ],
  returns: [
    ['returns.view', 'View returns'],
    ['returns.create', 'Record products a customer brought back'],
    ['returns.approve', 'Approve or reject returns (stock back, money back)'],
  ],
  programmes: [
    ['programmes.view', 'View programmes, cohorts and participants'],
    ['programmes.manage', 'Create and edit programmes'],
    ['programmes.cohorts', 'Create and edit cohorts'],
    ['programmes.applications', 'Review applications (approve, reject, waitlist)'],
    ['programmes.participants', 'Manage participants (progress, completion, certificates, payments)'],
    ['programmes.attendance', 'Record participant attendance'],
  ],
  events: [
    ['events.view', 'See booked events and their dates'],
    ['events.orders', 'Handle big-event orders: new bookings, balances and the day of the event'],
    ['events.packages', 'Edit event packages, where events are delivered and special delivery requests'],
  ],
};

// key -> { group, label, scoped?, owner? (administrators only), planned? }
const PERMISSIONS = {};
for (const [group, entries] of Object.entries(LIST)) {
  for (const [key, label, flags = ''] of entries) {
    PERMISSIONS[key] = { group, label, scoped: flags.includes('S'), owner: flags.includes('A'), planned: flags.includes('P') };
  }
}
// Never shown or put in a role: money leaving the kitchen.
PERMISSIONS['account.wallet'] = { group: null, label: 'Wallet, withdrawals and payout details', owner: true, hidden: true };

const PERMISSION_KEYS = Object.keys(PERMISSIONS);
const SCOPED = new Set(PERMISSION_KEYS.filter((key) => PERMISSIONS[key].scoped));
const ROLE_ASSIGNABLE = PERMISSION_KEYS.filter((key) => !PERMISSIONS[key].owner);

/**
 * Older, broader permissions that cover the newer, finer ones, so roles made
 * before the grocery permissions existed keep doing what they did.
 */
const IMPLIES = {
  'store.view': ['products.view', 'categories.view', 'stock.view', 'stock.movements', 'picking.view_tasks'],
  'store.products': [
    'products.view', 'products.create', 'products.update', 'products.delete', 'products.publish', 'products.manage_images',
    'products.manage_variants', 'products.manage_selling_price', 'products.manage_availability',
    'products.view_cost_price', 'products.manage_cost_price', 'products.manage_barcodes', 'products.manage_tax', 'products.manage_promotions',
    'categories.view', 'categories.create', 'categories.update', 'categories.delete',
    'stock.view', 'stock.add', 'stock.remove', 'stock.adjust', 'stock.write_off', 'stock.movements', 'stock.thresholds', 'stock.count', 'stock.approve_counts',
  ],
  'store.orders': ['products.view', 'picking.view_tasks', 'picking.confirm_items', 'picking.report_unavailable', 'picking.propose_substitution', 'picking.complete', 'returns.view', 'returns.create'],
};
const implied = (permission) => IMPLIES[permission] || [];

/** What a department manager may do in the departments they manage. */
const DEPARTMENT_MANAGER_PERMISSIONS = [
  'departments.view', 'departments.edit', 'departments.activate', 'departments.manage_staff', 'departments.manage_hours',
  'departments.availability', 'departments.configure_workflow', 'departments.performance', 'departments.settings',
  'kitchen.view_queue', 'kitchen.accept_tasks', 'kitchen.start_preparation', 'kitchen.update_progress', 'kitchen.mark_ready',
  'kitchen.manage_stations', 'kitchen.view_history', 'kitchen.workflows', 'kitchen.completed',
  'menu.view', 'menu.create', 'menu.edit', 'menu.delete', 'menu.images', 'menu.prices', 'menu.descriptions', 'menu.variants',
  'menu.addons', 'menu.availability', 'menu.activate',
  'inventory.view', 'inventory.add', 'inventory.update', 'inventory.remove', 'inventory.adjust', 'inventory.movements',
  'inventory.ingredients', 'inventory.raw_materials', 'inventory.low_stock_alerts', 'inventory.view_alerts',
  'inventory.receive_deliveries', 'inventory.waste', 'inventory.reports',
  'reports.departments', 'reports.inventory', 'overview.department_performance', 'finance.department_revenue', 'orders.view', 'kitchen.flag_issues', 'kitchen.pause',
];

const PREP = ['orders.view', 'orders.details', 'departments.view', 'kitchen.view_queue', 'kitchen.accept_tasks', 'kitchen.start_preparation', 'kitchen.update_progress', 'kitchen.mark_ready', 'kitchen.view_history', 'kitchen.pause', 'kitchen.flag_issues', 'menu.view', 'menu.availability', 'inventory.view'];

/**
 * Starting roles every kitchen gets (the administrator edits or deletes them
 * like any other). They have no department: assign the employee to one to limit them.
 */
const DEFAULT_ROLES = [
  {
    key: 'kitchen_manager',
    name: 'Kitchen Manager',
    description: 'Runs the kitchen floor: orders, every preparation queue, the menu and stock.',
    permissions: [
      'overview.dashboard', 'overview.orders', 'overview.pending_orders', 'overview.active_tables', 'overview.active_employees',
      'orders.view', 'orders.receive', 'orders.accept', 'orders.reject', 'orders.cancel', 'orders.details', 'orders.history', 'orders.handover',
      ...PREP, 'kitchen.manage_stations', 'kitchen.item_handover', 'kitchen.completed',
      'service.view_ready', 'service.view_assigned', 'service.collect', 'service.serve', 'service.takeaway', 'service.dine_in', 'service.table_info',
      'delivery.view_orders', 'delivery.view_locations', 'delivery.track',
      'menu.edit', 'menu.descriptions', 'menu.activate', 'inventory.update', 'inventory.adjust', 'inventory.view_alerts', 'inventory.reports',
      'tables.view', 'tables.sessions_view', 'reports.orders', 'reports.departments', 'reports.products', 'staff.view',
    ],
  },
  { key: 'chef', name: 'Chef', description: 'Prepares food tickets and can switch dishes off when they run out.', permissions: [...PREP] },
  { key: 'barista', name: 'Barista', description: 'Prepares coffee and drink tickets.', permissions: [...PREP] },
  { key: 'baker', name: 'Baker', description: 'Prepares bakery tickets and manages bakery availability.', permissions: [...PREP] },
  { key: 'bartender', name: 'Bartender', description: 'Prepares bar tickets.', permissions: [...PREP] },
  {
    key: 'server',
    name: 'Server / Waiter',
    description: 'Collects ready items, serves tables and shows customers their bill.',
    permissions: [
      'service.view_assigned', 'service.order_for_guests', 'service.request_packing', 'service.customer_requests', 'tables.sessions_view', 'orders.add_items', 'orders.quantities',
      'orders.view', 'orders.details', 'departments.view', 'service.view_ready', 'service.collect', 'service.serve', 'service.takeaway',
      'service.dine_in', 'service.table_info', 'kitchen.item_handover', 'tables.view', 'tables.sessions_view', 'invoices.view',
      'invoices.print', 'invoices.receipts', 'menu.view',
    ],
  },
  {
    key: 'cashier',
    name: 'Cashier',
    description: 'Creates invoices, takes payments and prints receipts.',
    permissions: [
      'orders.view', 'orders.details', 'orders.handover', 'tables.view', 'tables.close_sessions', 'invoices.view', 'invoices.generate',
      'invoices.receipts', 'invoices.print', 'invoices.download', 'invoices.process_payment', 'invoices.cash', 'invoices.digital',
      'invoices.partial', 'invoices.payment_history', 'invoices.outstanding', 'invoices.cashier_reports',
    ],
  },
  {
    key: 'host',
    name: 'Host / Receptionist',
    description: 'Welcomes guests, seats them, runs the waiting list and the bookings.',
    permissions: [
      'tables.view', 'tables.seat', 'tables.waitlist', 'tables.transfer_sessions', 'tables.sessions_view', 'service.assign_servers', 'service.table_info',
      'reservations.view', 'reservations.create', 'reservations.edit', 'reservations.cancel', 'reservations.confirm', 'reservations.check_in',
      'reservations.assign_tables', 'reservations.table_availability', 'reservations.active_sessions', 'reservations.deposits', 'reservations.preorders',
      'customers.view',
    ],
  },
  {
    key: 'service_supervisor',
    name: 'Service Supervisor',
    description: 'Oversees the floor: tables, servers, sessions and exceptions.',
    permissions: [
      'orders.view', 'orders.details', 'orders.history', 'orders.priorities', 'orders.assign_employees', 'orders.change_fulfillment', 'orders.add_items', 'orders.quantities', 'orders.remove_items',
      'tables.view', 'tables.seat', 'tables.waitlist', 'tables.transfer_sessions', 'tables.transfer_orders', 'tables.close_sessions', 'tables.session_override', 'tables.sessions_view',
      'service.view_ready', 'service.collect', 'service.serve', 'service.dine_in', 'service.takeaway', 'service.assign_servers', 'service.transfer_servers', 'service.customer_requests',
      'service.order_for_guests', 'service.request_packing', 'packing.view', 'invoices.view', 'reservations.view', 'reservations.active_sessions',
    ],
  },
  {
    key: 'packing_staff',
    name: 'Packing Staff',
    description: 'Packs leftovers, takeaway and delivery orders and hands them over.',
    permissions: ['orders.view', 'orders.details', 'packing.view', 'packing.pack', 'packing.handover', 'packing.report_issue', 'service.takeaway'],
  },
  {
    key: 'kitchen_driver',
    name: 'Delivery Driver (kitchen)',
    description: 'Delivers the orders the kitchen brings itself. Sees only their own deliveries.',
    permissions: ['delivery.drive'],
  },
  {
    key: 'stock_manager',
    name: 'Stock Manager',
    description: 'Keeps stock up to date: adds and removes stock, waste, suppliers, purchase orders and transfers.',
    permissions: [
      'inventory.view', 'inventory.add', 'inventory.update', 'inventory.remove', 'inventory.adjust', 'inventory.movements',
      'inventory.ingredients', 'inventory.raw_materials', 'inventory.low_stock_alerts', 'inventory.view_alerts', 'inventory.suppliers',
      'inventory.receive_deliveries', 'inventory.waste', 'inventory.reports', 'reports.inventory', 'menu.view',
      'inventory.purchase_orders', 'inventory.transfers', 'inventory.categories', 'departments.view',
    ],
  },
  {
    key: 'accountant',
    name: 'Accountant',
    description: 'Reads the money side: invoices, payments, refunds and financial reports.',
    permissions: [
      'overview.dashboard', 'overview.statistics', 'overview.sales', 'overview.financial_summary',
      'orders.view', 'orders.history', 'orders.details', 'invoices.view', 'invoices.payment_history', 'invoices.outstanding', 'invoices.refund',
      'finance.revenue', 'finance.department_revenue', 'finance.payment_summaries', 'finance.transactions', 'finance.export',
      'reports.sales', 'reports.orders', 'reports.products', 'reports.departments', 'reports.inventory', 'reports.financial',
      'reports.payments', 'reports.export', 'reports.historical', 'audit.financial_logs',
    ],
  },
  {
    key: 'delivery_coordinator',
    name: 'Delivery Coordinator',
    description: 'Follows delivery and takeaway orders through dispatch and handover.',
    permissions: [
      'orders.view', 'orders.details', 'orders.handover', 'service.view_ready', 'service.collect', 'service.takeaway', 'kitchen.item_handover',
      'delivery.view_orders', 'delivery.view_locations', 'delivery.track', 'delivery.history', 'delivery.confirm_completion',
      'delivery.assign_workers', 'delivery.create_assignments', 'delivery.change_assignments', 'delivery.cancel_assignments', 'packing.view',
    ],
  },
];

const SHOP_VIEW = ['overview.dashboard', 'products.view', 'categories.view', 'stock.view'];
const SHOP_PICK = ['orders.view', 'orders.details', 'picking.view_tasks', 'picking.confirm_items', 'picking.report_unavailable', 'picking.propose_substitution', 'picking.complete'];
const SHOP_STOCK = ['stock.view', 'stock.add', 'stock.remove', 'stock.adjust', 'stock.write_off', 'stock.movements', 'stock.thresholds', 'stock.count'];
const SHOP_CATALOGUE = [
  'products.view', 'products.create', 'products.update', 'products.delete', 'products.publish', 'products.manage_images',
  'products.manage_variants', 'products.manage_availability', 'categories.view', 'categories.create', 'categories.update', 'categories.delete',
];
const SHOP_TILL = [
  'orders.view', 'orders.details', 'orders.handover', 'invoices.view', 'invoices.generate', 'invoices.receipts', 'invoices.print',
  'invoices.process_payment', 'invoices.cash', 'invoices.digital', 'invoices.payment_history', 'invoices.cashier_reports',
];
const SHOP_DELIVERY = [
  'orders.view', 'orders.details', 'orders.handover', 'delivery.view_orders', 'delivery.view_locations', 'delivery.track', 'delivery.history',
  'delivery.confirm_completion', 'delivery.assign_workers', 'delivery.create_assignments', 'delivery.change_assignments', 'delivery.cancel_assignments',
];
const SHOP_REPORTS = ['reports.sales', 'reports.orders', 'reports.products', 'reports.inventory', 'reports.payments', 'reports.export'];

/**
 * Starting roles of a grocery shop (instead of the kitchen's Chef, Waiter...).
 * The first ones are created for every shop; `library: true` ones are offered
 * as templates to add (a small shop doesn't need twenty roles).
 */
const GROCERY_ROLES = [
  {
    key: 'shop_manager',
    name: 'Store Manager',
    description: 'Runs the shop day to day: orders, products, prices, stock, the team and reports.',
    permissions: [
      ...SHOP_VIEW, 'overview.statistics', 'overview.sales', 'overview.orders', 'overview.pending_orders', 'overview.active_employees',
      'orders.receive', 'orders.accept', 'orders.reject', 'orders.cancel', 'orders.history', 'orders.refunds', ...SHOP_PICK,
      ...SHOP_CATALOGUE, 'products.manage_selling_price', 'products.view_cost_price', 'products.manage_cost_price', 'products.manage_barcodes', 'products.manage_tax', 'products.manage_promotions',
      ...SHOP_STOCK, 'stock.approve_counts', 'returns.view', 'returns.create', 'returns.approve', 'inventory.suppliers', 'inventory.purchase_orders', 'inventory.receive_deliveries',
      ...SHOP_DELIVERY, 'staff.view', 'staff.view_activity', 'staff.schedules', 'staff.attendance', 'roles.view', 'customers.view', ...SHOP_REPORTS,
    ],
  },
  { key: 'shop_cashier', name: 'Cashier', description: 'Takes payments at the till, prints receipts and hands over paid orders.', permissions: [...SHOP_TILL, 'products.view'] },
  { key: 'shop_picker', name: 'Picker', description: 'Picks shop orders, reports items that ran out and replaces them when allowed.', permissions: ['products.view', 'stock.view', ...SHOP_PICK.filter((p) => p !== 'picking.complete')] },
  { key: 'shop_packer', name: 'Packer', description: 'Packs picked orders and marks them ready for pickup or delivery.', permissions: ['products.view', 'orders.view', 'orders.details', 'orders.handover', 'picking.view_tasks', 'picking.confirm_items', 'picking.complete', 'packing.view', 'packing.pack', 'packing.handover'] },
  { key: 'shop_stock_controller', name: 'Stock Controller', description: 'Keeps product stock right: deliveries in, counts, damaged and expired stock, low-stock levels.', permissions: [...SHOP_VIEW, ...SHOP_STOCK, 'products.manage_barcodes', 'reports.inventory'] },
  { key: 'shop_product_manager', name: 'Product Manager', description: 'Looks after the catalogue: products, categories, images, variants and prices.', permissions: [...SHOP_VIEW, ...SHOP_CATALOGUE, 'products.manage_selling_price', 'products.manage_barcodes', 'products.manage_tax', 'products.manage_promotions', 'reports.products'] },
  { key: 'shop_delivery_coordinator', name: 'Delivery Coordinator', description: 'Sends ready orders out with the shop’s riders or KitchenLink couriers and follows them.', permissions: [...SHOP_DELIVERY, 'picking.view_tasks'] },
  { key: 'shop_rider', name: 'Delivery Rider', description: 'Delivers the orders the shop sends with its own riders. Sees only their own deliveries.', permissions: ['delivery.drive'] },
  // Templates to add when needed.
  { key: 'shop_owner_admin', library: true, name: 'Business Administrator', description: 'Everything except the wallet and who is an administrator (make them an administrator for that).', permissions: null },
  { key: 'shop_assistant_manager', library: true, name: 'Assistant Store Manager', description: 'Helps run the shop: orders, picking, stock and the team’s day, without price changes.', permissions: [...SHOP_VIEW, 'orders.receive', 'orders.accept', 'orders.reject', 'orders.history', ...SHOP_PICK, ...SHOP_STOCK, 'staff.view', 'staff.attendance', ...SHOP_DELIVERY] },
  { key: 'shop_supervisor', library: true, name: 'Supervisor', description: 'Oversees the floor during a shift: orders, picking and the till.', permissions: [...SHOP_VIEW, 'orders.history', ...SHOP_PICK, ...SHOP_TILL, 'staff.view', 'staff.attendance'] },
  { key: 'shop_pricing_manager', library: true, name: 'Pricing Manager', description: 'Changes selling prices and sees product sales.', permissions: [...SHOP_VIEW, 'products.update', 'products.manage_selling_price', 'products.view_cost_price', 'products.manage_cost_price', 'products.manage_promotions', 'reports.products', 'reports.sales'] },
  { key: 'shop_category_manager', library: true, name: 'Category Manager', description: 'Arranges the catalogue into categories.', permissions: [...SHOP_VIEW, 'categories.create', 'categories.update', 'categories.delete', 'products.update'] },
  { key: 'shop_promotion_manager', library: true, name: 'Promotion Manager', description: 'Runs discounts and promotions.', permissions: [...SHOP_VIEW, 'products.manage_promotions', 'promotions.view', 'promotions.create', 'promotions.edit', 'promotions.products', 'reports.sales'] },
  { key: 'shop_stock_receiver', library: true, name: 'Stock Receiver', description: 'Receives deliveries from suppliers into stock.', permissions: ['products.view', 'stock.view', 'stock.add', 'stock.movements', 'inventory.receive_deliveries'] },
  { key: 'shop_stock_auditor', library: true, name: 'Stock Auditor', description: 'Counts stock and corrects it; reads the stock history.', permissions: ['products.view', 'stock.view', 'stock.adjust', 'stock.count', 'stock.approve_counts', 'stock.movements', 'reports.inventory'] },
  { key: 'shop_expiry_manager', library: true, name: 'Expiry Manager', description: 'Takes damaged and expired products off the shelves and out of stock.', permissions: ['products.view', 'products.manage_availability', 'stock.view', 'stock.write_off', 'stock.movements'] },
  { key: 'shop_purchasing_manager', library: true, name: 'Purchasing Manager', description: 'Manages suppliers and purchase orders and receives what arrives.', permissions: ['products.view', 'stock.view', 'inventory.suppliers', 'inventory.purchase_orders', 'inventory.receive_deliveries', 'stock.add', 'products.view_cost_price', 'reports.inventory'] },
  { key: 'shop_order_manager', library: true, name: 'Order Manager', description: 'Accepts, rejects and cancels orders and follows them to the customer.', permissions: [...SHOP_VIEW, 'orders.receive', 'orders.accept', 'orders.reject', 'orders.cancel', 'orders.history', ...SHOP_PICK, 'delivery.view_orders', 'delivery.track'] },
  { key: 'shop_returns_officer', library: true, name: 'Returns Officer', description: 'Records products customers bring back; someone else approves them.', permissions: ['orders.view', 'orders.details', 'orders.history', 'products.view', 'returns.view', 'returns.create'] },
  { key: 'shop_customer_service', library: true, name: 'Customer Service Agent', description: 'Answers customers: their orders, messages and complaints.', permissions: ['orders.view', 'orders.details', 'orders.history', 'customers.view', 'customers.complaints', 'customers.feedback', 'products.view', 'returns.view', 'returns.create'] },
  { key: 'shop_refund_officer', library: true, name: 'Refund Officer', description: 'Refunds orders and payments.', permissions: ['orders.view', 'orders.details', 'orders.history', 'orders.refunds', 'invoices.view', 'invoices.refund', 'invoices.payment_history', 'returns.view', 'returns.approve'] },
  { key: 'shop_finance_manager', library: true, name: 'Finance Manager', description: 'Reads the money side: payments, refunds, expenses and financial reports.', permissions: ['overview.dashboard', 'overview.sales', 'overview.financial_summary', 'invoices.view', 'invoices.payment_history', 'invoices.cashier_reports', 'finance.revenue', 'finance.transactions', 'finance.expenses_view', 'finance.profit_loss', 'finance.export', 'products.view_cost_price', 'reports.sales', 'reports.financial', 'reports.payments', 'reports.export'] },
  { key: 'shop_till_supervisor', library: true, name: 'Till Supervisor', description: 'Oversees the tills: opening and closing, refunds and the cashier reports.', permissions: [...SHOP_TILL, 'invoices.refund', 'invoices.cashier_sessions', 'returns.view', 'returns.create'] },
  { key: 'shop_report_viewer', library: true, name: 'Report Viewer', description: 'Reads the shop’s reports, changes nothing.', permissions: ['overview.dashboard', 'overview.statistics', 'overview.sales', ...SHOP_REPORTS] },
  { key: 'shop_hr', library: true, name: 'Staff Administrator', description: 'Manages employees, their shifts and attendance (roles stay with administrators).', permissions: ['staff.view', 'staff.create', 'staff.edit', 'staff.deactivate', 'staff.invite', 'staff.view_activity', 'staff.schedules', 'staff.attendance', 'roles.view'] },
];
const ALL_SHOP_PERMISSIONS = () => PERMISSION_KEYS.filter((key) => !PERMISSIONS[key].owner && !PERMISSIONS[key].planned && GROUPS.find((g) => g.id === PERMISSIONS[key].group)?.service !== 'food');
for (const role of GROCERY_ROLES) if (role.permissions === null) role.permissions = ALL_SHOP_PERMISSIONS();

/** The starting roles for a vendor of this service ('food' or 'grocery'). */
const defaultRolesFor = (service) => (service === 'grocery' ? GROCERY_ROLES.filter((r) => !r.library) : DEFAULT_ROLES);

/**
 * Starting roles of an optional module, added to the kitchen's roles the
 * first time the module is on (and then edited or deleted like any role).
 */
const MODULE_ROLES = {
  store: [
    {
      key: 'store_manager',
      name: 'Store Manager',
      description: 'Runs the product store: products, categories, prices and stock, and store orders from new to ready and handed over.',
      permissions: ['store.view', 'store.products', 'store.orders', 'orders.view', 'orders.details', 'orders.handover', 'reports.products'],
    },
    {
      key: 'store_staff',
      name: 'Store Staff',
      description: 'Confirms and packs the store part of orders and hands them over.',
      permissions: ['store.view', 'store.orders', 'orders.view', 'orders.details', 'orders.handover'],
    },
  ],
  big_events: [
    {
      key: 'events_manager',
      name: 'Events Manager',
      description: 'Runs big events: new event bookings and their dates, balances, packages, where events are delivered and special delivery requests.',
      permissions: [
        'events.view', 'events.orders', 'events.packages', 'orders.view', 'orders.details', 'orders.receive', 'orders.accept', 'orders.history',
        'reservations.view', 'delivery.fees', 'delivery.settings',
      ],
    },
  ],
  programmes: [
    {
      key: 'programmes_manager',
      name: 'Programmes Manager',
      description: 'Runs programmes: programmes and cohorts, applications, participants, attendance, and the fee bills at the till.',
      permissions: [
        'programmes.view', 'programmes.manage', 'programmes.cohorts', 'programmes.applications', 'programmes.participants', 'programmes.attendance',
        'invoices.view', 'invoices.process_payment', 'invoices.receipts',
      ],
    },
    {
      key: 'instructor',
      name: 'Instructor / Trainer',
      description: 'Teaches a cohort: sees its participants, records attendance and progress.',
      permissions: ['programmes.view', 'programmes.participants', 'programmes.attendance'],
    },
  ],
};

/** Suggested service categories; a kitchen may type its own instead. */
/**
 * Which kind of department each preparing role works in. When a kitchen
 * creates a department of that kind, the role is limited to it, so a baker
 * sees bakery tickets and not the whole order. The Kitchen Manager stays
 * kitchen-wide; the Chef cooks for the Kitchen.
 */
const ROLE_DEPARTMENT_CATEGORIES = {
  chef: ['restaurant', 'fast_food', 'catering'],
  baker: ['bakery', 'desserts'],
  barista: ['coffee', 'juice_bar'],
  bartender: ['bar'],
};

const DEPARTMENT_CATEGORIES = [
  { id: 'restaurant', label: 'Restaurant / Food', prefix: 'F' },
  { id: 'coffee', label: 'Coffee / Barista', prefix: 'C' },
  { id: 'bakery', label: 'Bakery', prefix: 'B' },
  { id: 'bar', label: 'Bar / Beverages', prefix: 'D' },
  { id: 'desserts', label: 'Desserts', prefix: 'S' },
  { id: 'fast_food', label: 'Fast Food', prefix: 'Q' },
  { id: 'juice_bar', label: 'Juice & Smoothies', prefix: 'J' },
  { id: 'catering', label: 'Catering', prefix: 'K' },
  { id: 'custom', label: 'Custom service', prefix: 'X' },
];

/**
 * Preparation stages every ticket moves through. A department may skip
 * `accepted` or `preparing` and rename any stage ("Baking", "Ready for
 * collection"), but the stages keep these meanings so an order's overall
 * status can be worked out from its tickets.
 */
const PREP_STAGES = ['pending', 'accepted', 'preparing', 'ready'];
const PREP_STAGE_LABELS = { pending: 'Pending', accepted: 'Accepted', preparing: 'Preparing', ready: 'Ready', cancelled: 'Cancelled' };

/** What happens to an item after it is prepared (separate from preparation). */
const SERVICE_STATUSES = ['pending', 'waiting_collection', 'collected', 'served', 'handed_over', 'cancelled'];
const SERVICE_STATUS_LABELS = {
  pending: 'Being prepared',
  waiting_collection: 'Waiting for collection',
  collected: 'Collected',
  served: 'Served',
  handed_over: 'Handed over',
  cancelled: 'Cancelled',
};

/**
 * When dine-in customers pay. Each choice is enforced at one point:
 *  - 'on_order' / 'before_preparation': departments can't start until the bill is paid,
 *  - 'after_preparation' / 'before_collection': items can't leave the counter until it's paid,
 *  - 'after_service' / 'end_of_session': no gate; the cashier settles the bill at the end.
 * Marketplace orders (delivery and takeaway in the app) are always paid online first.
 */
const PAYMENT_TIMINGS = [
  { id: 'on_order', label: 'When placing the order', gate: 'preparation' },
  { id: 'before_preparation', label: 'Before preparation', gate: 'preparation' },
  { id: 'after_preparation', label: 'After preparation', gate: 'collection' },
  { id: 'before_collection', label: 'Before collection', gate: 'collection' },
  { id: 'after_service', label: 'After receiving the food', gate: 'none' },
  { id: 'end_of_session', label: 'At the end of the table session', gate: 'none' },
];
const PAYMENT_TIMING_IDS = PAYMENT_TIMINGS.map((t) => t.id);
const paymentGate = (timing) => PAYMENT_TIMINGS.find((t) => t.id === timing)?.gate || 'none';

/** Automatic alerts a kitchen can switch on or off (Operations settings), and each person can mute. */
const ALERT_TYPES = [
  { id: 'order_alerts', label: 'Orders: new orders, urgent orders and ready items', setting: 'notifications.order_alerts' },
  { id: 'employee_alerts', label: 'Team: failed sign-ins and late clock-ins', setting: 'notifications.employee_alerts' },
  { id: 'stock', label: 'Low stock', setting: 'settings.notifications' },
  { id: 'requests', label: 'Guests calling the waiter or asking for the bill', setting: 'settings.notifications' },
  { id: 'reservations', label: 'New and changed reservations, arrivals and deposits', setting: 'settings.notifications' },
  { id: 'floor', label: 'Floor: guests seated, servers assigned, bills paid, tables ready to close', setting: 'settings.notifications' },
  { id: 'packing', label: 'Packing: leftovers and takeaway to pack, orders packed', setting: 'settings.notifications' },
  { id: 'deliveries', label: 'Kitchen deliveries: new deliveries for your couriers, assigned, ready to collect, delivered or failed', setting: 'settings.notifications' },
  { id: 'store', label: 'Store: new orders with products to confirm and pack', setting: 'settings.notifications' },
  { id: 'programme_applications', label: 'Programmes: new applications', setting: 'settings.notifications' },
  { id: 'events', label: 'Big events: new event bookings, and a reminder a day before each event', setting: 'settings.notifications' },
];

/** Ways a cashier records an in-person payment. */
const IN_PERSON_METHODS = [
  { id: 'cash', label: 'Cash' },
  { id: 'mobile_money', label: 'Mobile Money' },
  { id: 'card', label: 'Card' },
  { id: 'other', label: 'Other' },
];

/** Every permission of a group that can go in a role: anyone holding one may see that area's list. */
const inGroup = (...groupIds) => PERMISSION_KEYS.filter((key) => groupIds.includes(PERMISSIONS[key].group) && !PERMISSIONS[key].owner);

const catalogue = (service = 'food') => ({
  service,
  groups: GROUPS.filter((group) => !group.service || group.service === service).map((group) => ({
    ...group,
    permissions: PERMISSION_KEYS.filter((key) => PERMISSIONS[key].group === group.id).map((key) => ({
      key,
      label: PERMISSIONS[key].label,
      scoped: Boolean(PERMISSIONS[key].scoped),
      // Shown in the list but only kitchen administrators have it (never in a role).
      admin_only: Boolean(PERMISSIONS[key].owner),
      // The feature isn't built yet: it can be put in a role, and allows nothing until then.
      planned: Boolean(PERMISSIONS[key].planned),
    })),
  })),
  department_categories: DEPARTMENT_CATEGORIES,
  prep_stages: PREP_STAGES.map((id) => ({ id, label: PREP_STAGE_LABELS[id] })),
  service_statuses: SERVICE_STATUSES.map((id) => ({ id, label: SERVICE_STATUS_LABELS[id] })),
  payment_timings: PAYMENT_TIMINGS,
  in_person_payment_methods: IN_PERSON_METHODS,
  alert_types: ALERT_TYPES,
  default_roles: defaultRolesFor(service).map(({ key, name, description }) => ({ key, name, description })),
  // Templates a grocery shop may add as roles (POST /vendor/roles/from-template).
  role_templates: service === 'grocery' ? GROCERY_ROLES.map(({ key, name, description, library }) => ({ key, name, description, starting: !library })) : [],
  module_roles: Object.fromEntries(Object.entries(MODULE_ROLES).map(([module, roles]) => [module, roles.map(({ key, name, description }) => ({ key, name, description }))])),
});

module.exports = {
  GROUPS,
  PERMISSIONS,
  PERMISSION_KEYS,
  inGroup,
  SCOPED,
  ROLE_ASSIGNABLE,
  DEPARTMENT_MANAGER_PERMISSIONS,
  DEFAULT_ROLES,
  GROCERY_ROLES,
  defaultRolesFor,
  IMPLIES,
  implied,
  MODULE_ROLES,
  DEPARTMENT_CATEGORIES,
  ROLE_DEPARTMENT_CATEGORIES,
  PREP_STAGES,
  PREP_STAGE_LABELS,
  SERVICE_STATUSES,
  SERVICE_STATUS_LABELS,
  PAYMENT_TIMINGS,
  PAYMENT_TIMING_IDS,
  IN_PERSON_METHODS,
  ALERT_TYPES,
  paymentGate,
  catalogue,
};
