const { Router } = require('express');
const homeRoutes = require('./homeRoutes');
const geoRoutes = require('./geoRoutes');
const vendorRoutes = require('./vendorRoutes');
const vendorAuthRoutes = require('./vendorAuthRoutes');
const vendorDashboardRoutes = require('./vendorDashboardRoutes');
const vendorMenuRoutes = require('./vendorMenuRoutes');
const vendorOrderRoutes = require('./vendorOrderRoutes');
const vendorWalletRoutes = require('./vendorWalletRoutes');
const vendorNotificationRoutes = require('./vendorNotificationRoutes');
const authRoutes = require('./authRoutes');
const wishlistRoutes = require('./wishlistRoutes');
const cartRoutes = require('./cartRoutes');
const orderRoutes = require('./orderRoutes');
const notificationRoutes = require('./notificationRoutes');
const driverAuthRoutes = require('./driverAuthRoutes');
const driverRoutes = require('./driverRoutes');
const internalDeliveryRoutes = require('./internalDeliveryRoutes');
const adminAuthRoutes = require('./adminAuthRoutes');
const adminRoutes = require('./adminRoutes');
const { customerChatRoutes, vendorChatRoutes } = require('./chatRoutes');
const {
  customerSpecialDeliveryRoutes,
  vendorSpecialDeliveryRoutes,
  vendorCoverageRoutes,
} = require('./specialDeliveryRoutes');
const { DISTRICTS, publicDistrict } = require('../config/rwandaDistricts');
const requireVendorAuth = require('../middleware/requireVendorAuth');
const can = require('../middleware/requireKitchenPermission');
const kitchenRoutes = require('./kitchenRoutes');
const tableRoutes = require('./tableRoutes');
const identityRoutes = require('./identityRoutes');
const hostRoutes = require('./hostRoutes');

const {
  customerSupportRoutes,
  vendorSupportRoutes,
  driverSupportRoutes,
} = require('./supportRoutes');

const router = Router();

// Banks for withdrawals, with each bank's account-number length (public list).
router.get('/banks', (req, res) => {
  res.json(require('../services/bankSettingsService').list());
});

router.get('/health', (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() });
});

// Rwanda's districts (big-event delivery coverage).
router.get('/districts', (req, res) => {
  res.json({ districts: DISTRICTS.map(publicDistrict) });
});

router.use('/', homeRoutes);
router.use('/geo', geoRoutes);
router.use('/', vendorRoutes);
router.use('/', authRoutes);
router.use('/', wishlistRoutes);
router.use('/', cartRoutes);
router.use('/vendor/auth', vendorAuthRoutes);
// Kitchen staff only reach what their roles allow (config/kitchenAccess.js);
// the kitchen account and kitchen administrators reach everything.
router.use('/vendor/menu', vendorMenuRoutes);
router.use('/vendor/orders', vendorOrderRoutes);
router.use('/vendor/wallet', requireVendorAuth, can('account.wallet'), vendorWalletRoutes);
router.use('/vendor/notifications', requireVendorAuth, can('notifications.view', 'notifications.history'), vendorNotificationRoutes);
// Help & Support: the kitchen's own conversations with the KitchenLink team.
router.use('/vendor/support', requireVendorAuth, can('settings.kitchen_settings'), vendorSupportRoutes);
router.use('/vendor/chats', requireVendorAuth, can('customers.complaints'), vendorChatRoutes);
router.use('/vendor/special-deliveries', requireVendorAuth, can('delivery.fees', 'events.packages'), vendorSpecialDeliveryRoutes);
router.use('/vendor/delivery-coverage', requireVendorAuth, can('delivery.settings', 'events.packages'), vendorCoverageRoutes);
// Departments, staff, roles, tables, preparation, service, invoices, stock, reports.
router.use('/vendor', kitchenRoutes);
router.use('/vendor', vendorDashboardRoutes);
// Optional kitchen modules (KITCHEN_MODULES.md): module settings, store, programmes, report previews.
const kitchenModuleRoutes = require('./kitchenModuleRoutes');
router.use('/vendor', kitchenModuleRoutes);
// What each kitchen route accepts, for GET /vendor/permissions (the website follows it).
{
  const routeAccess = require('../config/routeAccess');
  routeAccess.collect('/vendor/menu', vendorMenuRoutes);
  routeAccess.collect('/vendor/orders', vendorOrderRoutes);
  routeAccess.collect('/vendor/wallet', vendorWalletRoutes, [['account.wallet']]);
  routeAccess.collect('/vendor/notifications', vendorNotificationRoutes, [['notifications.view', 'notifications.history']]);
  routeAccess.collect('/vendor/support', vendorSupportRoutes, [['settings.kitchen_settings']]);
  routeAccess.collect('/vendor/chats', vendorChatRoutes, [['customers.complaints']]);
  routeAccess.collect('/vendor/special-deliveries', vendorSpecialDeliveryRoutes, [['delivery.fees', 'events.packages']]);
  routeAccess.collect('/vendor/delivery-coverage', vendorCoverageRoutes, [['delivery.settings', 'events.packages']]);
  routeAccess.collect('/vendor', kitchenRoutes);
  routeAccess.collect('/vendor', vendorDashboardRoutes);
  routeAccess.collect('/vendor', kitchenModuleRoutes);
}
// Table QR codes (public): the menu and ordering at the table.
router.use('/', require('./moduleRoutes'));
router.use('/tables', tableRoutes);
router.use('/', identityRoutes);
router.use('/', hostRoutes);
// Typing your table and seat, or asking a waiter for one (the QR code's alternatives).
router.use('/dine-in', require('./dineInRoutes'));
// Table bookings from a kitchen's public page.
router.use('/bookings', require('./bookingRoutes'));
router.use('/orders', orderRoutes);
router.use('/payments', require('./paymentWebhookRoutes'));
router.use('/notifications', notificationRoutes);
router.use('/support', customerSupportRoutes);
router.use('/chats', customerChatRoutes);
router.use('/neighbour', require('./neighbourRoutes'));
router.use('/special-deliveries', customerSpecialDeliveryRoutes);
router.use('/taxi', require('./taxiRoutes'));
router.use('/driver/auth', driverAuthRoutes);
router.use('/driver/support', driverSupportRoutes);
router.use('/driver', driverRoutes);
router.use('/internal/deliveries', internalDeliveryRoutes);
router.use('/admin/auth', adminAuthRoutes);
router.use('/admin/modules', require('./adminModuleRoutes'));
router.use('/admin/taxi', require('./adminTaxiRoutes'));
router.use('/admin/grocery', require('./adminGroceryRoutes'));
router.use('/admin', adminRoutes);

// Discovery routes remain public; customer routes apply authentication locally.

module.exports = router;
