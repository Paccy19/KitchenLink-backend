# Kitchen modules

KitchenLink kitchens are different businesses: a restaurant, a coffee shop that sells machines and trains baristas, a bakery that runs classes. Every kitchen keeps everything KitchenLink already does, then turns on the optional modules it needs.

Kigali Coffee Lab (KCL) was the reference for the store, the training programmes and the reports. They were adapted so that nothing is specific to one business.

**Ground rule: one system.** A module never adds a second cart, checkout, order type, payment path or kind of bill.
- Store products go in the **same cart** as the dishes and check out into **one order** with one payment and **one invoice**.
- In that order, dishes go to the kitchen's departments as before, and products go to a **store ticket** in the same order. Pickup codes, delivery, refunds and settlement are the order's, as for any order.
- Programme fees are **invoices** too (kind `programme`), paid and refunded at the till like a table bill.

Everything else works as before: food-only orders, tables, inventory, suppliers, reservations, delivery, cashier tills, loyalty and the Reports page.

## 1. What already existed, and what was reused

| Area | Already in KitchenLink | How the modules use it |
| --- | --- | --- |
| Staff, roles, permissions | Permission catalogue with department scope, `requireKitchenPermission` | New permission groups `store` and `programmes`, plus `reports.saved`. Module routes check the module and then the permission. |
| Cart, checkout, orders | One cart per customer (one kitchen at a time), `orderService.checkout`, department tickets | Product lines in the same cart (`CartItem.item_type`), the same checkout, the same order (`items[].item_type`), plus a `kind: 'store'` ticket. |
| Payments and bills | Paypack (or simulated), invoices with in-person payments and refunds | Products are paid with the order on its one invoice. Programme fees are invoices of kind `programme`, paid at the till like a table bill. |
| Notifications | `notificationService` (customers), `alertService` (staff inbox), SMS | All module notifications go through them. |
| Audit | `activityService` (kitchen), `adminActionLogService` (platform) | Every module action is recorded. |
| Inventory, suppliers, reservations, delivery, cashier, loyalty | Built and in use | **Part of every kitchen**, never switched off. The new reports read them. |
| Reports | `reportService` (Reports page, CSV, PDF, scheduled snapshots) | Unchanged. The preview-first reports are `reportPreviewService`. |

KCL pieces that were **not** copied:
- fixed course types and certification levels
- "one open session per course" (now an optional setting)
- the coffee-machine-only product model
- the download-only report
- the single-business settings

## 2. Module system

The catalogue is `src/config/kitchenModules.js`.

| Key | Module | Default |
| --- | --- | --- |
| `store` | Product store | off |
| `programmes` | Programmes & cohorts | off |
| `big_events` | Big events (event packages, deposit and balance orders, event delivery and special deliveries) | on |
| `advanced_reports` | Advanced reports (every report category, Excel, saved reports) | on |

- **Who controls what.** The platform turns a module off everywhere (`PlatformModuleSettings.unavailable`) or restricts it for one kitchen (`KitchenModuleState.restricted`). The kitchen administrator turns available modules on or off, and sets the one option there is (`programmes.one_active_cohort`).
- **Requirements.** A module can list `requires`. Turning one on refuses with `MODULE_REQUIRES` until its requirements are on. Turning off a module that others need refuses with `MODULE_IN_USE`. Nothing is switched as a side effect.
- **Enforcement.**
  - Kitchen routes: `requireKitchenModule(key)` returns `403 MODULE_DISABLED`.
  - Public and customer endpoints, adding a product to the cart, and checking out with products: `404 MODULE_DISABLED`.
- **Turning a module off deletes nothing.** Turning it on grants no permission.
- **Big events** existed before modules, so it is on for every kitchen unless the kitchen, or the platform, turns it off. Off: the kitchen leaves the Big Event lists (`/home/vendors?events=1` and the map, filtered in the query through `moduleService.vendorIdFilter`, so paging stays right), and new event quotes, event checkouts and special-delivery requests answer `404 MODULE_DISABLED`; saving event packages answers `403`. Events already booked carry on: paying the balance, delivery, handover codes and open special-delivery negotiations. Tests: `test/api/bigEventsModule.test.js`.

## 3. Reports: preview first

`reportPreviewService.build()` makes one report object, used four ways:
- the **preview** (records paged and searchable)
- the **PDF** (`reportExport.buildPdf`)
- the **Excel** file (`reportExport.buildExcel`)
- a **saved snapshot** (`SavedReport`, never recalculated)

The same filters give the same numbers everywhere.

**Periods:** today, yesterday, this week, this month, this year, lifetime, one date, a date range. Rwanda time. Future and impossible dates are refused.

**Categories:**

| Category | Needs |
| --- | --- |
| Sales & revenue, Orders | Core: always available with the role's report permission |
| Financial transactions, Cashier & till, Inventory, Staff performance, Bookings, Customer activity | Advanced reports |
| Programmes & cohorts | Advanced reports and the Programmes module |
| Product sales, Shop stock & suppliers | Advanced reports and the Store module |

**Shop stock & suppliers** (`shop`, permission `reports.inventory` or `inventory.reports`): stock on hand now and its value at selling price, and at cost only for people with `products.view_cost_price` (products without a cost price are left out of that figure and counted in its hint); batches expiring within 30 days and expired ones not yet written off; low and out of stock; for the period, write-offs and stock count differences (valued at cost), approved returns and what they refunded, and purchases by supplier (expenses linked to the supplier, plus what open purchase orders still have to deliver). Purchases are treated as paid when recorded: there is no supplier credit or balance owed. Till sales (`source: counter`) are ordinary paid orders, so they count in Sales, and their payments show as "Till sale" in Financial transactions.

**Revenue policy** (in `reportPreviewService`):
- An order counts when it is paid and not cancelled. Its lines count (dishes and store products, split by `item_type`); the delivery fee never counts, since it is the rider's.
- Programme fees count as paid on their bills.
- Net = gross − discounts − refunds (bill refunds and online order refunds).
- Pending, unpaid, partially paid and cancelled orders are reported with their state and never added to revenue.

## 4. Programmes & cohorts

Models: `Programme`, `Cohort`, `ProgrammeApplication`, `Participant` (one per enrolment) and `ParticipantAttendance`.

**Programmes and cohorts**
- A programme has a free-text type, optional price, application fee, instructor, location, cover image and extra application questions.
- A programme can exist with no cohort, and can have many cohorts at once.
- The setting `one_active_cohort` allows only one cohort per programme at a time that is taking applications or running.

**Applications**
- A full cohort waitlists new applicants.
- Status flow:
  - pending → under review, approved, rejected or waitlisted
  - under review → approved, rejected or waitlisted
  - waitlisted → under review, approved or rejected
  - Approved, rejected and withdrawn are final.

**Capacity**
- An approval increments `enrolled_count` atomically, only while it is below capacity. The loser of a race gets `COHORT_FULL`.
- Only an approval creates a participant.
- Withdrawing frees the seat once.

**Fees are invoices** (`Invoice.kind = 'programme'`):
- An application fee is billed when someone applies; the programme fee when they are approved.
- Staff take payment, refund, print and cancel them on the Invoices page, with the same permissions and idempotency keys as any bill. They count in cashier, finance and report figures.
- The participant or application mirrors its bill (`invoice_id`, `amount_paid_rwf`, `refunded_rwf`; `programmeService.syncFromInvoice`).
- Changing a fee changes the bill's line. Withdrawing voids an unpaid bill.

**Attendance** is recorded per day. Changing a recorded day needs a reason and is kept in `edits`.

**Notifications** go in-app and by SMS:
- application received, approved, rejected or waitlisted
- schedule change or cancellation
- completion
- a reminder two days before the start

## 5. Product store

**Models.** `ProductCategory` and `Product` (optional `variants`, each with its own SKU, price and stock).

**Buying.** `POST /cart { product_id, variant_id?, quantity }` puts a product in the customer's cart next to the dishes; one kitchen per cart still applies. `PATCH` / `DELETE /cart/:id` take the line id, because products have no dish id. `POST /orders/checkout` then makes **one order**:
- Dishes get their department tickets as before.
- Products get one ticket of `kind: 'store'` (code `S…`), shown on the Store page and kept out of the preparation queue. It moves through the same stages (shown as Confirmed, Packing, Ready), with `store.orders` instead of the kitchen permissions.
- The order is ready when all its tickets are. It is then handed over with the pickup code or delivered, like any order.

**Stock** (`storeStock.js`):
- Taken at checkout with a conditional decrement, all or nothing. It never goes below zero, and two buyers can't both get the last unit (`OUT_OF_STOCK`).
- If the order can't be created, the stock goes back.
- A cancelled order returns it exactly once (`Order.product_stock_released_at`), however it was cancelled.
- Order lines snapshot the name with its option, the SKU and the price.

**Money.** Products are paid with the order and appear on its invoice. Commission and settlement work as for any order. A product that was ever ordered is archived, never deleted.

## 6. Who runs a module: roles and alerts

- **Starting roles.** Turning a module on adds its roles to the kitchen's
  roles once (`kitchenAccess.MODULE_ROLES`, `roleService.ensureModuleRoles`;
  the kitchen edits or deletes them like any role): **Store Manager**
  (products, categories, stock, store orders, handover) and **Store Staff**
  (confirm, pack and hand over store orders); **Programmes Manager**
  (programmes, cohorts, applications, participants, attendance, fee bills at
  the till) and **Instructor / Trainer** (participants and attendance).
- **Alerts, like orders.** A paid order with products alerts whoever holds
  `store.orders` (alert type `store`); a new application alerts
  `programmes.applications` (`programme_applications`). `/vendor/workspace`
  counts `new_store_orders` (the dashboard rings for them, like new orders),
  `store_to_pack` (Store badge) and `applications_to_review` (Programmes badge).

## Endpoints added

The kitchen endpoints below are under `/vendor` and need a kitchen session. `API_CONTRACT.md` ("Optional kitchen modules") lists every endpoint with its body.

| Area | Endpoints |
| --- | --- |
| Modules | `GET /vendor/modules`; `PUT /vendor/modules/:key` (kitchen administrators); `GET /vendors/:vendor_id/modules` (public) |
| Store (kitchen) | `/vendor/store/categories` (CRUD); `/vendor/store/products` (CRUD, multipart `image`); `/vendor/store/products/:product_id/images`; `/vendor/store/products/:product_id/stock`; `GET /vendor/store/orders`; `PATCH /vendor/store/orders/:order_id/status` (the store ticket) |
| Store (customers) | `GET /vendors/:vendor_id/store`; `GET /vendors/:vendor_id/store/products/:product_id`; `GET /marketplace/products` (MARKETPLACE, the fourth home service: every food kitchen store's published products, each with its kitchen). Buying is `POST /cart` and `POST /orders/checkout`. |
| Programmes (kitchen) | `/vendor/programmes`, `/vendor/cohorts` (CRUD); `/vendor/cohorts/:cohort_id/attendance`; `/vendor/programme-applications` (list, get, `POST /:id/decision`); `/vendor/participants` (list, get, `PATCH`). Fees: `/vendor/invoices/:invoice_id/payments` and `/refunds`. |
| Programmes (public and customers) | `GET /vendors/:vendor_id/programmes[/:programme_id]`; `POST /vendors/:vendor_id/programme-applications`; `GET /programme-applications`; `POST /programme-applications/:id/withdraw` |
| Reports | `GET /vendor/reports/catalogue`; `GET /vendor/reports/preview`; `GET /vendor/reports/export/pdf` and `/excel`; `/vendor/reports/saved` (list, save, get, delete, `/pdf`, `/excel`) |
| Platform | `GET /admin/modules`; `PUT /admin/modules/:key`; `GET /admin/modules/vendors/:vendor_id`; `PUT /admin/modules/vendors/:vendor_id/:key` |

## Database changes

**New collections:**
- `kitchenmodulestates`, `platformmodulesettings`
- `programmes`, `cohorts`, `programmeapplications`, `participants`, `participantattendances`
- `productcategories`, `products`
- `savedreports`

All are mirrored to Postgres as JSON.

**New fields:**

| Collection | Fields |
| --- | --- |
| `cartitems` | `item_type`, `product_id`, `variant_key` |
| `orders` | `items[].item_type`, `product_id`, `variant_id`, `variant_name`, `sku`, `stock_reserved`; `tickets[].kind`; `product_stock_released_at` |
| `invoices` | `kind: 'programme'`, `programme_participant_id`, `programme_application_id` |

**Cart index migration** (at boot, `scripts/migrateCartItems.js`, idempotent):
- drops the old unique cart index (`customer_id + menu_item_id`), which would refuse a second product line
- creates partial unique indexes per dish and per product option
- marks existing lines as dishes

New dependency: `exceljs`.

## Tests

`test/api/kitchenModules.test.js` covers:
- modules: defaults, toggles, permissions, platform controls, dependency checks, and disabled modules refusing direct calls while keeping their data
- one cart holding dishes and products
- one checkout giving one order, one payment and one invoice with every line
- the dish to the kitchen and the products to the store ticket, with each side's permissions
- one pickup code handing over everything
- the last-unit race, and stock returned once on cancellation
- programme capacity under concurrent approvals
- programme fees as invoices paid at the till, the participant following the bill, and a voided bill on withdrawal
- report periods and module gating
- sales split into food, store and programmes
- export and preview totals matching, immutable saved reports, and kitchen isolation

The permission sweep (`everyPermission.test.js`) runs every new route.
