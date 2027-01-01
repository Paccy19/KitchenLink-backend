# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

The reference backend for KitchenLink, a multi-vendor food marketplace in Rwanda. It answers every request in `../KitchenLink-frontend/API_CONTRACT.md`, which the website and the Flutter apps (`../KitchenLink-Mobile`) also follow. Node 18+, Express 5, Mongoose, CommonJS.

## Commands

```bash
npm install && cp .env.example .env     # first time
npm run dev                             # nodemon → http://localhost:4000/api/v1
npm start
npm test                                # node --test --require ./test/helpers/testEnv.js "test/**/*.test.js"
node --test --require ./test/helpers/testEnv.js test/unit/pricing.test.js   # one file
node --test --require ./test/helpers/testEnv.js --test-name-pattern="fee ranges" test/unit/pricing.test.js   # one test
TEST_VERBOSE=1 npm test                 # show server request logs
```

Tests never read your `.env`: `test/helpers/testEnv.js` sets `NODE_ENV=test`, and then `src/config` skips dotenv. A test sees only the code defaults and what the tests pin, exactly like CI, which has no `.env`. Keep the `--require` when running a single file. A setting a test depends on must be pinned in `test/helpers/testServer.js` or in the test itself.

There is no build step. `npm run lint` runs ESLint (`no-floating-promises`, type-aware via `tsconfig.lint.json`) on all of `src/` (no findings or warnings allowed); CI runs it too.

- `test/unit/` covers pure logic (pricing, deposits, fee ranges, validators).
- `test/api/` runs the real app against MongoDB, which must be running locally (`TEST_MONGODB_SERVER` picks another server). Each file gets its own database `kitchenlink_<pid>_test`, which is dropped afterwards. `test/helpers/testServer.js` refuses any database whose name doesn't end in `_test`. It also sets `NODE_ENV=test` and turns off SMS, email, Google Maps and real payouts before loading `src/`.

Seeding and maintenance:
- Seed demo data: `seed:admin`, `seed:categories`, `seed:drivers` (demo drivers 0788100001–004).
- Postgres mirror: `migrate:pg` then `seed:pg`.
- One-off fixes: `migrate:vendors`, `migrate:vendor-types`, `strip:metadata`.

## Architecture

Requests flow **routes → controllers → services → repositories → models**:
- `src/routes/index.js` mounts everything under `/api/v1`.
- Controllers are thin `asyncHandler` wrappers.
- Business rules live in `src/services/`.
- Mongo queries live in `src/repositories/`.
- Mongoose schemas live in `src/models/` (snake_case fields).

Throw `ApiError` (`src/utils/ApiError.js`). `middleware/errorHandler.js` turns it, and Mongoose, Cast and Multer errors, into the `{ error: { code, message, details } }` shape, and never sends internal messages to clients.

**Boot (`src/server.js`) does a lot.** It runs the startup check, connects MongoDB and then Postgres, seeds the admin and the global commission, migrates the legacy ledger and checks it balances, normalises vendor types, masks card numbers, and moves old documents into `private-uploads/`. It loads the admin-editable settings (delivery, bank, delivery fee and dispatch settings services) and starts the background schedulers: `platformSweepService`, `vendorOfferService`, `eventBalanceService`, `deliveryService.start()` and `popularityService` (dish popularity, below). `src/app.js` builds the Express app without listening, which is what the tests import.

**Development vs live.** Only `NODE_ENV=development` or `test` counts as development (`config.explicitDev`). Anything else, including no `NODE_ENV`, is live:
- `src/config/startupCheck.js` refuses to start a live server until the required settings are set (`JWT_SECRET`, credentials in the DB URIs, `AGENT_API_KEY`, the public URLs, SMS).
- In development, OTP and delivery codes come back in responses (`dev_otp`).
- Mobile money goes through Paypack (`services/paypackService.js`) once its keys are set: checkout leaves the order `pending`, and Paypack's signed webhook (`POST /payments/paypack/webhook`) or the app's poll (`POST /orders/:id/payment/check`) settles it through `orderService.settleProviderPayment`, which runs the same paid steps (`#announcePaid`, settlement) as an instant payment. Without the keys payments are simulated (`config.payments.simulated`), and a live server takes no orders.
- Read `SECURITY.md` before touching sign-in, sessions, uploads, payments or settings code.

**Settings.** `src/config/index.js` reads `.env`. Many delivery and dispatch values there are only starting values: once an admin saves Settings, the `*SettingsService` loaded at boot supplies the saved values.

**Order and delivery state machines.** Allowed transitions live in `config` (vendor transitions near `transitions` in `src/config/index.js`, delivery transitions under `config.delivery.transitions`) and are returned to clients as `allowed_next_statuses`.
- The vendor statuses are a translation over the customer order statuses (`new→placed`, `accepted→confirmed`, `completed→delivered`), so it's one Order record, not two.
- Vendors never complete a delivery order. It completes only when a driver confirms the customer's code (`POST /driver/deliveries/:id/confirm-delivery`). That step credits the vendor's balance net of commission and pays the driver. (Pickup orders complete with the customer's pickup code; dine-in orders complete when everything is served, with no platform settlement.)
- Marking an order `ready` auto-creates a Delivery and dispatches it to nearby online drivers (`$geoNear`). The first driver to accept wins atomically (`findOneAndUpdate` with `driver_id: null`).
- Once a driver accepts, nobody can cancel (`409 DELIVERY_IN_PROGRESS`). Details are in `DELIVERY.md`.

**Kitchen operations** (departments, staff roles and permissions, department tickets inside each Order, table QR ordering, invoices, stock, reports) live in `src/services/kitchen/` and are described in `KITCHEN_OPERATIONS.md`. Every `/vendor/*` route is gated by `requireKitchenPermission` (catalogue: `src/config/kitchenAccess.js`); kitchen staff sign in with the kitchen code and get a kitchen token carrying `staff_id`.

**Optional kitchen modules** (product store, programmes & cohorts, preview-first reports with PDF/Excel and saved snapshots) use the existing systems: store products share the cart, checkout, order (`items[].item_type`, a `kind: 'store'` ticket) and invoice; programme fees are invoices of kind `programme`. Their own routes are `kitchenModuleRoutes.js`, `moduleRoutes.js` and `adminModuleRoutes.js`. Rules, endpoints and the revenue policy are in `KITCHEN_MODULES.md`. Gate a module's kitchen routes with `requireKitchenModule(key)` and its public endpoints with `moduleService.assertActive`.

**Nearby service menus** (My Neighbour → Nearby Services) are described in `NEARBY_SERVICES_MENU.md`. Categories, default service templates and platform switches live in the database (`ServiceCategory`, `ServiceTemplate`, `ServiceCatalogSettings`, seeded at start-up from `services/neighbour/defaultServiceCatalogue.js`, then owned by super admins). A provider's services are still `NeighbourListing` documents, each with a structured pricing configuration validated by `services/neighbour/serviceConfig.js`. One pure pricing engine (`services/neighbour/servicePricing.js`, unit-tested) prices every category and model. Bookings (`NeighbourBooking`) keep a snapshot in `items`. `QUOTATION` services are requested first (`quote_requested` → `quoted` → accepted, then paid like any booking), and a provider may propose a different total after booking (`adjustments`), which changes nothing until the customer accepts; money held is `paid_rwf − refunded_rwf`. A provider's discount on a service (a percentage or an amount, optionally dated) is one negative line from the same engine; the booking stores `subtotal_rwf`, `discount_rwf` and the total as `price_rwf`. Prices can also be shown in other currencies a super admin turns on (`settings.currencies`, `services/neighbour/serviceCurrencies.js`): display only, the server writes the "≈" labels (`price_equivalents`, `total_equivalents`), and money stays RWF. Team members hold their own slots: the unique index is per provider, `slot_member` and start time, and `block_end` includes the provider's buffer.

**Car rental** (`CAR_RENTAL.md`) is a Nearby Services category built on the same bookings: vehicles are `RentalVehicle` documents, a rental is a `NeighbourBooking` of `kind: 'rental'` (`vehicle_id`, `slot_member: 'vehicle:<id>'`, `price_rwf` = charges + refundable deposit), priced by `services/neighbour/rentalPricing.js`, with the statuses `requested` → `pending_payment` → `confirmed` → `active` (handover) → `returned` → `completed`. `carRentalService.js` reuses payment, settlement and refunds through `nearby.rentalKit()`; service slot checks ignore rentals.

**Site search.** `GET /search` (`services/siteSearchService.js`) is the header's search, or one service's with `?service=food|grocery|marketplace|taxi|services`. It only calls each service's own search (`searchService` scoped by `parseVendorTypeFilter`, `groceryService.searchProducts`, `storeService.marketplaceProducts`, `taxiService.rides`, `nearbyServicesService.list`, `carRentalService.vehicles`) and returns grouped items with the website `link` that opens each. A closed service is left out; Nearby services need a signed-in customer.

**Hero adverts.** `GET /home/hero-adverts?service=food|grocery|taxi|marketplace` (`services/heroAdvertService.js`, model `HeroAdvert`) gives the pictures and descriptions turning in each service's hero every 5 seconds: the running adverts (active, inside `starts_at`/`ends_at`, by `sort_order`, at most 12, paid customer adverts among them), or KitchenLink's default slides (`DEFAULTS`, photos the website serves from `/images/home`). Super admins manage them under `/admin/hero-adverts` (a picture and a title required; `link` a site page or https). Anyone with a customer account can also pay to advertise (`/hero-adverts`, `source: 'customer'` on the same model): they send the advert and the weeks, a super admin approves or rejects it (`/admin/hero-adverts/:id/approve|reject`), then they pay `price_rwf` = weeks × `HERO_ADVERT_WEEK_PRICE_RWF` (3,000) by mobile money (Paypack, or simulated; the webhook routes advert payments to `heroAdvertService.settleProviderPayment`). Paying switches it on from now for the weeks paid. The money is the owner's: a settled `advert_payment` Transaction that the platform ledger adds to cash and to the owner's balance. Approval comes before payment, so a rejected advert never needs a refund.

**Dish popularity is system-calculated.** `popularityService` recalculates every dish's `popularity_score` and its `is_popular` / `is_best_seller` / `is_kitchen_best_seller` badges from delivered orders by customer accounts, repeat buyers and favourites (the vendor's own accounts are ignored), at start-up and every `POPULARITY_INTERVAL_MINUTES`, behind a `JobLock` document so only one run goes at a time. The pure scoring rules are in `services/popularity/scoring.js` and every weight and threshold in `config/popularity.js`. Vendors can never set these fields (`vendorMenuService` strips them). Manual run: `npm run popularity:recalculate` or `POST /admin/popularity/recalculate` (super admin).

**Kitchen consent.** A kitchen's vendor type and its nationwide events change only with the kitchen's agreement (`services/vendorConsentService.js`, model `VendorConsentRequest`): administrators propose a type or invite to nationwide events (`POST /admin/vendors/:id/consent-requests`), the kitchen accepts or rejects (`/vendor/consent-requests/:id/accept|reject`) and can withdraw from nationwide events (`POST /vendor/nationwide/withdraw`). `PATCH /admin/vendors/:id/type` only approves or declines the kitchen's own request; `PATCH /admin/vendors/:id/nationwide` is refused (`403 CONSENT_REQUIRED`). Nationwide is on only for `nationwide.consent.status` `opted_in`, or `legacy_unconfirmed` (on before consent existed, flagged for review; recorded at start-up by `scripts/recordNationwideConsent.js`). Never write `vendor_type` or `nationwide.consent` anywhere else.

**Money.** All amounts are integer RWF (`*_rwf`). Commission comes from the food subtotal only, never the delivery fee. Drivers keep the delivery fee (`DELIVERY_DRIVER_SHARE_PERCENT`), minus the late-pickup penalty. A double-entry style platform ledger (`platformLedgerService`) is checked at boot and must balance.

**PostgreSQL is a read-only mirror.** MongoDB is the source of truth, and application code never reads or writes Postgres. `src/db/postgres.js` only checks the connection at boot (a warning if it's down, never fatal). The mirror changes only through `npm run migrate:pg`, a full drop-and-recopy with parity verification that needs a superuser, or `seed:pg`. `postgres/schema.sql` holds the DDL. A Mongo schema change needs a matching edit to `schema.sql` and to `src/scripts/migratePostgres.js`. Re-run `migrate:pg` after customer erasures (`DATA_RETENTION.md`).

**Security plumbing that applies to every request.**
- `rejectOperatorKeys` refuses any body or query containing `$` operator keys.
- Per-IP rate limits are kept in memory (one server only).
- Auth middleware comes in per role: `requireAuth` (customer), `requireVendorAuth` + `requireApprovedVendor`, `requireDriverAuth`, and `requireAdminAuth` + `requirePermission` / `requireSuperAdmin`.
- Sessions can be revoked (the `revokedtokens` collection), and admins time out after 30 idle minutes.
- Trusted devices (`services/sessionService.js`, model `AuthSession`): every sign-in creates a device session named in its tokens (`sid`) and checked on each request. The website (`X-Auth-Mode: cookie`) renews short access tokens from an HttpOnly cookie for 30 days after the code; the apps keep one bearer token. Sign-in services call `sessionService.issue`, never `signToken` directly.
- `/internal/*` endpoints need the `x-agent-key` header.

**Uploads.**
- Public images (menus, kitchens, profiles) go in `uploads/` and are served statically.
- Verification documents and delivery proof photos go in `private-uploads/` and are only served through signed-in endpoints.
- Files are checked by content (`utils/fileSignature.js`), and images are re-encoded to strip EXIF (`sharp`).

## Conventions

- Soft delete uses `deleted_at`, and every read must exclude deleted records.
- Paged lists return `{ items|<name>, meta: { page, limit, total, ... } }`.
- `400 VALIDATION_ERROR` carries field-level `details`.
- Error messages are written for end users, in plain language.
- Never print secrets or DB passwords: use `maskUri` and `redactUrl`.
- When handing over a generated or configured value, read it from its actual source in the same task; never reconstruct it from memory or treat raw config-file text as the runtime value. For credentials, use the application's parser/runtime and verify the exact value being handed over with a safe authentication check where possible, without logging or echoing the secret.
- When you add or change an endpoint, update `../KitchenLink-frontend/API_CONTRACT.md` and the frontend's `src/api/`. The mobile apps and the website's demo server (`src/demo/server.js` in the frontend) mirror these endpoints too.
