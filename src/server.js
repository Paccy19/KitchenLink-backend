const mongoose = require('mongoose');
const { runInBackground } = require('./utils/background');
const config = require('./config');
const { startupReport } = require('./config/startupCheck');
const { checkEmailSetup } = require('./utils/email');
const app = require('./app');
const { connectPostgres, closePostgres, maskUri } = require('./db/postgres');
const adminAuthService = require('./services/adminAuthService');
const commissionRepository = require('./repositories/commissionRepository');
const driverRepository = require('./repositories/driverRepository');
const platformLedgerService = require('./services/platformLedgerService');
const platformSweepService = require('./services/platformSweepService');
const vendorOfferService = require('./services/vendorOfferService');
const eventBalanceService = require('./services/eventBalanceService');
const deliveryService = require('./services/deliveryService');
const deliverySettingsService = require('./services/deliverySettingsService');
const bankSettingsService = require('./services/bankSettingsService');
const deliveryFeeSettingsService = require('./services/deliveryFeeSettingsService');
const dispatchSettingsService = require('./services/dispatchSettingsService');
const bigEventDeliverySettingsService = require('./services/bigEventDeliverySettingsService');
const specialDeliveryService = require('./services/specialDeliveryService');
const migrateSpecialDelivery = require('./scripts/migrateSpecialDelivery');
const privateDocumentsService = require('./services/privateDocumentsService');
const maskStoredCardNumbers = require('./scripts/maskCardNumbers');
const normalizeVendorTypes = require('./scripts/normalizeVendorTypes');
const ensureTypeCategories = require('./scripts/ensureTypeCategories');


const bootstrapAdmin = async () => {
  try {
    const seed = await adminAuthService.ensureSeedAdmin();
    if (seed.created) {
      console.log(
        `Seeded admin account: ${config.admin.seedEmail} (change the password after first login)`
      );
    }
    const globalCommission = await commissionRepository.findGlobal();
    if (!globalCommission) {
      await commissionRepository.create({
        name: 'Default platform commission',
        scope: 'global',
        percentage: config.admin.commissionDefaultPercent,
        fixed_fee_rwf: 0,
        is_active: true,
      });
      console.log(
        `Seeded default global commission (${config.admin.commissionDefaultPercent}%)`
      );
    } else if (
      globalCommission.name === 'Default platform commission' &&
      globalCommission.fixed_fee_rwf === 0 &&
      globalCommission.percentage !== config.admin.commissionDefaultPercent &&
      globalCommission.percentage === 0
    ) {
      // Upgrade the untouched legacy default (0%) to the configured rate.
      await commissionRepository.update(globalCommission._id, {
        percentage: config.admin.commissionDefaultPercent,
      });
      console.log(
        `Updated default global commission to ${config.admin.commissionDefaultPercent}%`
      );
    }
  } catch (error) {
    if (error.code === 'SEED_PASSWORD_REQUIRED') {
      console.error(`Refusing to start: ${error.message}`);
      process.exit(1);
    }
    console.error('Admin bootstrap failed:', error);
  }

  try {
    const backfilled = await driverRepository.backfillAvailableBalances();
    if (backfilled > 0) {
      console.log(`Opened withdrawable balances for ${backfilled} existing delivery worker(s)`);
    }
  } catch (error) {
    console.error('Delivery worker balance backfill failed:', error);
  }

  try {
    const { renamed, backfilled } = await platformLedgerService.migrateLegacyLedger();
    if (renamed > 0) console.log(`Upgraded ${renamed} ledger entries to owed-money accounting`);
    if (backfilled > 0) console.log(`Recorded ${backfilled} past customer payment(s) missing from the ledger`);
    const books = await platformLedgerService.snapshot();
    if (books.unreconciled_rwf !== 0) {
      console.warn(
        `[ledger] Books do not balance: ${books.unreconciled_rwf} RWF unaccounted for (see /admin/platform/wallet)`
      );
    }
  } catch (error) {
    console.error('Ledger check failed:', error);
  }
};

const start = async () => {
  // Every setting checked at once (config/startupCheck.js). A live server
  // refuses to start until all errors are fixed; a server whose .env
  // explicitly says development/test only lists them.
  const { errors, warnings } = startupReport(config);
  if (errors.length && !config.explicitDev) {
    console.error(`Refusing to start. Fix these settings in .env:\n${errors.map((e) => `  - ${e}`).join('\n')}`);
    process.exit(1);
  }
  if (errors.length) {
    console.warn(`[config] Fine for local development, required before going live:\n${errors.map((e) => `  - ${e}`).join('\n')}`);
  }
  if (config.payments.forcedSimulation) {
    console.warn('[payments] PAYMENTS_SIMULATED=true: payments are simulated on this server; no money is collected.');
  } else if (config.explicitDev && config.payments.simulated) {
    console.warn('[payments] Payments are simulated (development): orders are marked paid without collecting money.');
  } else if (warnings.length) {
    console.warn(`[config] Optional features that are off:\n${warnings.map((w) => `  - ${w}`).join('\n')}`);
  }

  // Email is optional (invitations fall back to a link the owner shares), but
  // a setup that's present and wrong should show now, not at the first invite.
  runInBackground('server: checkEmailSetup', checkEmailSetup()
    .then(({ status, detail }) => {
      if (status === 'ok') console.log(`Email ready: ${detail}`);
      if (status === 'problem') {
        console.error(`[email] Email is set up but not working (${detail}). Team invitations won't be emailed; the owner gets the link to share instead.`);
      }
    }));

  try {
    await mongoose.connect(config.mongoUri);
    // Never print the database password.
    console.log(`MongoDB connected: ${maskUri(config.mongoUri)}`);

    // Same-server PostgreSQL mirror: both databases run with this one server.
    await connectPostgres();

    await bootstrapAdmin();

    // Vendor types not in the current list (old labels, removed types) become
    // current codes (unknown -> other), so a changed list never leaves stale data.
    try {
      const converted = await normalizeVendorTypes(mongoose.connection.db);
      if (converted > 0) console.log(`Converted ${converted} outdated vendor type(s)`);
    } catch (error) {
      console.error('Converting outdated vendor types failed:', error.message);
    }

    // Nationwide events need the kitchen's consent: record each kitchen's
    // current state once (on without consent stays on, flagged for review).
    try {
      const recorded = await require('./scripts/recordNationwideConsent')(mongoose.connection.db);
      if (recorded.legacy_unconfirmed) console.log(`Nationwide events: ${recorded.legacy_unconfirmed} kitchen(s) on without recorded consent, flagged for review`);
    } catch (error) {
      console.error('Recording nationwide consent failed:', error.message);
    }

    // Categories meant for a vendor type (Breads, Pastries, Cakes, Cookies for
    // Bakery): created when missing, never deleted or changed once there.
    try {
      const { created, tagged, reused } = await ensureTypeCategories();
      if (created.length) console.log(`Added categories: ${created.join(", ")}`);
      if (tagged.length) console.log(`Tagged categories with their vendor type: ${tagged.join(", ")}`);
      if (reused.length) console.log(`Default categories using an existing equivalent: ${reused.join(", ")}`);
      // Kitchens with no food category get their type's defaults (others are left as they are).
      const filled = await require('./services/vendorCategoryService').backfillMissing();
      if (filled > 0) console.log(`Gave ${filled} kitchen(s) their vendor type's default food categories`);
    } catch (error) {
      console.error("Adding vendor-type categories failed:", error.message);
    }

    // Marketplace categories and attributes: the starting set, loaded only
    // into an empty database (administrators own them after that).
    try {
      const seeded = await require('./services/marketCatalogService').ensureSeed();
      if (seeded.categories || seeded.attributes) console.log(`Marketplace catalogue: added ${seeded.categories} categories and ${seeded.attributes} attributes`);
    } catch (error) {
      console.error('Loading the marketplace categories failed:', error.message);
    }

    // Card numbers saved before only the last 4 digits were kept.
    try {
      const masked = await maskStoredCardNumbers();
      if (masked > 0) console.log(`Masked ${masked} stored card number(s) (only the last 4 digits are kept)`);
    } catch (error) {
      console.error('Masking stored card numbers failed:', error.message);
    }

    // Verification documents uploaded before they were private leave the
    // public uploads folder (old links stop working).
    try {
      const moved = await privateDocumentsService.migratePublicDocuments();
      if (moved > 0) console.log(`Moved ${moved} verification document(s) / delivery proof photo(s) to private storage`);
    } catch (error) {
      console.error('Moving verification documents to private storage failed:', error.message);
    }

    // Refunds: the old unique index counted every order-less (taxi) refund as
    // the same order; it is replaced by one that only covers orders.
    try {
      const { Refund } = require('./models');
      const indexes = await Refund.collection.indexes().catch(() => []);
      if (indexes.some((i) => i.name === 'one_refund_per_order_and_kind')) {
        await Refund.collection.dropIndex('one_refund_per_order_and_kind');
        await Refund.syncIndexes();
        console.log('Refund index updated: one refund per order and kind (orders only)');
      }
    } catch (error) {
      console.error('Updating the refund index failed:', error.message);
    }

    // Nearby services: one slot per provider AND team member (service menus),
    // replacing one per provider; bookings holding a slot get slot_member ''.
    try {
      const { NeighbourBooking } = require('./models');
      await NeighbourBooking.updateMany({ slot_hold: true, slot_member: { $exists: false } }, { $set: { slot_member: '' } });
      const indexes = await NeighbourBooking.collection.indexes().catch(() => []);
      if (indexes.some((i) => i.name === 'one_booking_per_provider_slot')) {
        await NeighbourBooking.collection.dropIndex('one_booking_per_provider_slot');
        await NeighbourBooking.syncIndexes();
        console.log('Service booking index updated: one booking per provider, team member and start time');
      }
    } catch (error) {
      console.error('Updating the service booking index failed:', error.message);
    }

    // Nearby services: the starting categories and default service templates
    // (only what is missing: administrators own them after that).
    try {
      const seeded = await require('./services/neighbour/serviceCatalogService').ensureSeed();
      if (seeded.categories || seeded.templates) console.log(`Nearby services catalogue: added ${seeded.categories} categories and ${seeded.templates} templates`);
    } catch (error) {
      console.error('Loading the nearby services catalogue failed:', error.message);
    }

    platformSweepService.start();
    // Orders nobody has accepted: an urgent alert (and an SMS) after a few minutes.
    require('./services/kitchen/newOrderWatchService').start();
    // Nearby deliveries the kitchen's couriers didn't take in time go to KitchenLink workers.
    require('./services/kitchen/courierOfferService').start();
    vendorOfferService.start();
    // Big events: reminders to pay the balance (due a day before the event).
    eventBalanceService.start();
    // Admin-set delivery timing rules (warning, late charge, reassign).
    await deliverySettingsService.load();
    await bankSettingsService.load();
    // Admin approval on or off; while off, nothing is left waiting for an admin.
    {
      const approvalSettingsService = require('./services/approvalSettingsService');
      await approvalSettingsService.load();
      if (!approvalSettingsService.required()) {
        try {
          const released = await approvalSettingsService.releaseWaiting(null);
          if (Object.values(released).some(Boolean)) console.log('Admin approval is off: let through', released);
        } catch (error) {
          console.warn('Admin approval is off, but letting waiting items through failed:', error.message);
        }
      }
    }
    await deliveryFeeSettingsService.load();
    // Big-event delivery pricing (separate from the standard fee).
    await bigEventDeliverySettingsService.load();
    try {
      // My Neighbour: direct chats share the chat collection (index only).
      const { replacedChatIndex } = await require('./scripts/migrateNeighbour')();
      if (replacedChatIndex) console.log('Chats: the one-chat-per-pair index now covers customer–kitchen chats only (My Neighbour)');
    } catch (error) {
      console.error('My Neighbour chat index update failed:', error.message);
    }
    try {
      const { droppedChatIndex, droppedRefundIndex, coverageMigrated } = await migrateSpecialDelivery();
      if (droppedChatIndex) console.log('Chats: replaced the one-chat-per-pair index (negotiation chats per request)');
      if (droppedRefundIndex) console.log('Refunds: replaced the one-refund-per-order index (delivery fee adjustments)');
      if (coverageMigrated > 0) console.log(`Gave ${coverageMigrated} big-event kitchen(s) delivery coverage from their old fee ranges`);
    } catch (error) {
      console.error('Special delivery migration failed:', error.message);
    }
    try {
      // One cart for dishes and store products.
      const cart = await require('./scripts/migrateCartItems')();
      if (cart.droppedOldIndex) console.log('Cart: replaced the one-line-per-dish index (store products share the cart)');
    } catch (error) {
      console.error('Cart migration failed:', error.message);
    }
    try {
      const { relaxed } = await require('./scripts/relaxVendorPhoneIndex')();
      if (relaxed) console.log('Businesses: one phone number may now own several businesses');
    } catch (error) {
      console.error('Business phone index update failed:', error.message);
    }
    try {
      // Hosts are paid by the business they earned from: take what is still owed.
      const taken = await require('./services/hostChargeService').collectAll();
      if (taken > 0) console.log(`Hosts: ${taken} RWF taken from business balances for their hosts`);
    } catch (error) {
      console.error('Host charges failed:', error.message);
    }
    try {
      const identity = await require('./scripts/migrateCustomerIdentity')();
      if (identity.droppedOldPhoneIndex) console.log('Customers: phone numbers are now unique only among customers who have one (email sign-up)');
      if (identity.normalized > 0) console.log(`Customers: wrote ${identity.normalized} phone number(s) in the standard +2507… form`);
      if (identity.duplicates.length || identity.invalid.length) {
        console.warn(
          `[customers] ${identity.duplicates.length} phone number(s) shared by several customer accounts and ${identity.invalid.length} invalid number(s) need an admin to sort them out (nothing was changed). List them: npm run report:customer-phones`
        );
      }
    } catch (error) {
      console.error('Customer phone migration failed:', error.message);
    }
    // Expires delivery quotations past their validity.
    specialDeliveryService.start();
    // Admin-set dispatch rules (notification radius, re-offer interval...).
    await dispatchSettingsService.load();
    // Re-offers open orders to drivers who came into range and runs the
    // late-pickup clock.
    deliveryService.start();
    // Daily, weekly, monthly and yearly kitchen reports, saved when each period ends.
    require('./services/kitchen/reportService').start();
    require('./services/kitchen/reservationService').start();
    // Big events a day away: the kitchen is reminded.
    require('./services/kitchen/bookingService').start();
    // Programmes module: reminds participants before their cohort starts.
    require('./services/kitchen/programmeService').startReminders();
    // Dish popularity (score, Popular / Best Seller badges) from real customer activity.
    require('./services/popularityService').start();

    app.listen(config.port, () => {
      console.log(`API listening on http://localhost:${config.port}/api/v1`);
    });
  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
};

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection:', reason);
});

// Close both database connections cleanly on Ctrl+C / container stop.
const shutdown = async (signal) => {
  console.log(`${signal} received, closing database connections...`);
  await closePostgres();
  await mongoose.disconnect().catch(() => {});
  process.exit(0);
};
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

// Anything that fails outside start()'s own try (the settings check, the
// warnings) still ends the process with exit code 1, so a process manager sees
// a failed boot, not a normal stop.
start().catch((error) => {
  console.error('[startup] failed:', error);
  process.exit(1);
});
