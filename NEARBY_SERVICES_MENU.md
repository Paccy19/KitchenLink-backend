# Nearby Services: service menus and tariffs

My Neighbour → Nearby Services lets a person offer services that neighbours book and pay for in the app. This document describes how each provider gets a real **service menu**: services from category templates or their own, priced in several ways, booked one or several at a time, and kept exactly as booked.

It extends the system that already exists. There is still one listing model, one booking model, one slot engine, one payment and settlement path (`nearbyServicesService.js`, Paypack or simulated mobile money, `NeighbourProvider` balances, refunds through `refundService`). Nothing here is a second booking or payment system.

## What exists today (before this work)

| Piece | Where | Today |
| --- | --- | --- |
| Categories | `CATEGORIES` constant in `nearbyServicesService.js` | 6 fixed keys with suggested names, plus `other` + `category_name` |
| A service | `NeighbourListing` | one name, one fixed `price_rwf`, one `duration_minutes`, weekly `hours`, location, `active`/`paused` |
| Provider | `NeighbourProvider` | balance and earnings only |
| Booking | `NeighbourBooking` | one listing, name/price/duration copied in, a slot held per provider and start time, pay → confirm → code → complete |
| Admin | `/admin/neighbour/service-bookings`, `service-payouts` | bookings and payouts, no catalogue |

## Mapping the requested models onto it

| Requested | Becomes | Notes |
| --- | --- | --- |
| ServiceCategory | new `ServiceCategory` collection | Stable `key` (the 6 existing keys are kept, so existing listings stay valid). Name, icon, sort, `active`, `pricing_models` allowed, `allow_custom` |
| ServiceTemplate | new `ServiceTemplate` collection | Belongs to a category (`category_key`), stable `key`, `version`. Holds a full default service configuration (below). Seeded at start-up; admins edit them |
| ProviderService | `NeighbourListing`, extended | `template_id` + `template_version` (or none for a custom service), `pricing`, `option_groups`, `add_ons`, `requirements`, `image_url`, `status` adds `draft`. Existing listings read as `FIXED` with their price and duration |
| ServiceMenu | `NeighbourProvider`, extended with `menu` | `published`, `title`, `about`, `buffer_minutes`, `team` (staff). One menu per person; its services are their listings |
| ServicePackage | a listing with `pricing.model = PACKAGE` | `pricing.includes` lists what the package contains; booked like any service |
| ServiceOption | `option_groups[].options[]` on the listing | Each group: `single` or `multiple`, `required`, `min`/`max`, optional `show_if` (shown only when another option is chosen) |
| ServiceAddOn | `add_ons[]` on the listing | Optional extras, price and extra minutes, optionally per unit |
| PricingRule | `pricing` on the listing | One structured object per model (below), validated by the server. No free-form formulas |
| Availability | the existing slot engine | Adds: provider buffer, team member availability, the combined length of several services |
| Booking | `NeighbourBooking`, extended | `items[]`, `subtotal_rwf`, `discount_rwf`, `price_rwf` (the total, as today), `currency`, `team_member`, `price_status`, `quote`, `adjustments` |
| BookingItem | `NeighbourBooking.items[]` | The snapshot of each booked service |
| BookingQuote | `NeighbourBooking.quote` | Requirements in, provider's price out, customer accepts then pays |

IDs inside a configuration (option groups, options, add-ons, durations, requirements) are short stable strings the server assigns (`og_…`, `op_…`). Bookings and selections refer to them, never to names or positions.

## Pricing models

All amounts are whole RWF. The server computes every price (`services/neighbour/servicePricing.js`, a pure module with unit tests). A client sends only *what was chosen*; any total it sends is ignored.

| Model | Configuration | Price |
| --- | --- | --- |
| `FIXED` | `price_rwf`, `duration_minutes` | the price |
| `VARIANT` | `price_rwf` (base, may be 0) + option groups whose options carry `price_rwf` and `duration_minutes` | base + chosen options |
| `PER_UNIT` | `unit` (`item`, `kg`, `hour`, `room`, `m2`…), `unit_label`, `price_rwf` per unit, `min_quantity`, `max_quantity`, `step`, `minutes_per_unit` | unit price × quantity (at least the minimum charge if set) |
| `DURATION` | `durations[]`: `{ id, minutes, price_rwf }` | the chosen duration's price |
| `PACKAGE` | `price_rwf`, `duration_minutes`, `includes[]` | the package price |
| `STARTING_FROM` | `price_rwf` (starting price) + option groups / add-ons / quantity fields that add charges | estimated: start + chosen extras; the provider may confirm a different final price (see adjustments) |
| `QUOTATION` | `requirements[]` the customer must answer, optional `price_from_rwf` as a guide | no price at booking: the provider sends a quotation |

Every model can also have add-ons, option groups (except `DURATION` uses its durations as the main choice) and `requirements` (questions shown before booking). `minimum_charge_rwf` applies after the sum. Duration = base minutes + option minutes + add-on minutes (+ minutes per unit × quantity).

`price_status` on a booking is `confirmed` for `FIXED`, `VARIANT`, `PER_UNIT`, `DURATION`, `PACKAGE`; `estimated` for `STARTING_FROM`; `quoted` after a quotation is accepted.

## The provider's form (kept simple)

Providers fill in only what most services need: the service's name, its **types** if it has them (each with its own time and price), **extras** if customers can add something, and without types one price and one time. The form sends the same configuration as before, so nothing changes in pricing or booking:
- without types: `FIXED` with `price_rwf` and `duration_minutes`;
- with types: `VARIANT` with `price_rwf: 0` and one required single choice; the service's `duration_minutes` is the shortest type's time and each option's `duration_minutes` is that type's time minus it, so the server (base + option minutes) gives every type exactly its own time;
- extras: `add_ons` with a name and a price.

The examples and names in the form come from the category: `form_words` on each category (`{ service_name, types, type_group, type_name, extra_name, description }`, e.g. car wash: "vehicle types", "e.g. Saloon car, SUV"), and `other_form_words` for a category of the provider's own (`defaultServiceCatalogue.FORM_WORDS`; a category an admin adds with one of its keys, such as `plumbing`, gets those words, any other the plain ones).

A service priced another way (per unit, package, quotation, questions, a minimum charge, several choices) opens in the full editor, as before; "Price it another way" (under More details) opens it for any service, and "Use the simple form" goes back, keeping the price, the types (a length-priced service's lengths become types) and the extras.

**Several from the list as one service.** "Add from the list" lets a provider tick several default services of one category (e.g. Basic wash, Premium wash, Interior cleaning). They become one service named after the category whose types are those services, each with the default's time and lowest price, and their extras merged by name (`POST /neighbour/services/from-template` with `template_ids`). The form opens filled in, so names, times and prices can be changed before it is saved. Ticking one adds that one service, as before.

## Booking

- `POST /neighbour/services/:id/price` previews a selection: items, subtotal, duration, `price_status`, and what is missing. Clients call it on every change for the live total, so it has its own limit (120 a minute per person, `NEIGHBOUR_PRICE_LIMITED`), apart from searches (30 a minute).
- `POST /neighbour/services/:id/bookings` keeps working as today with no selection (a `FIXED` service). It now also takes `selection` (options, add-ons, quantity, duration, answers) and `more_services[]` (other services from the same provider, each with its selection), and `team_member_id`.
- One booking holds one time block: the services one after another, then the provider's buffer. The slot engine checks that block against the provider's (or the chosen team member's) other bookings. The unique slot index becomes per provider *and* team member, so two team members can work at the same time while one person never has two bookings that overlap.
- The snapshot (`items[]`): listing id, service name, pricing model, each chosen option and add-on with its price, quantity and unit, unit price, minutes, the line's subtotal, and the rule applied. Later menu edits never change a booking.

## Quotations and price changes

**Quotations** (`test/api/serviceQuotes.test.js`):
- `POST /neighbour/services/:id/quote-requests` `{ starts_at, selection: { answers }, note? }` asks a `QUOTATION` service for a price. The provider's required questions must be answered (400 otherwise) and `starts_at` must be one of the service's free times. The booking is `status: quote_requested`, `price_status: quote`, `price_rwf: 0`, `payment_status: unpaid`, with `quote.requested_at`. Nothing is paid and no time is held. Refused with `400` for a priced service or your own, `403 QUOTATIONS_CLOSED` while the platform switch is off, `409 TOO_MANY_QUOTES` past 5 open requests, `409 SLOT_TAKEN`. Booking a `QUOTATION` service directly answers `409 QUOTE_REQUIRED`.
- `POST /neighbour/bookings/:id/quote` (the provider) `{ price_rwf, duration_minutes, message?, valid_days? }`: price 100–5,000,000, length 15–720 minutes in steps of 5, valid 1–14 days (3 by default). The booking becomes `quoted` with `quote.{ price_rwf, duration_minutes, message, valid_until, sent_at }`. It can be sent again while not accepted (a new price replaces the old).
- `POST /neighbour/bookings/:id/accept-quote` (the customer) `{ phone }`: the time is checked for the quoted length (`409 SLOT_TAKEN` if it is no longer free), held, and paid as any booking (`pending_payment`, then `confirmed`). The item gets one `quote` line with the price; `price_status: quoted`. Past `valid_until`: `409 QUOTE_EXPIRED` and the booking becomes `expired`.
- Either side cancels a request or a quotation with `POST /neighbour/bookings/:id/cancel` (no money moves). Requests and quotations end (`expired`) when not accepted in time, or when the time asked for has passed. They are listed under `when=upcoming`.
- Booking flags: `can_quote` (provider), `can_accept_quote`, `can_cancel` (both).

**Price changes after booking:**
- `POST /neighbour/bookings/:id/adjustments` (the provider) `{ price_rwf, reason }` on a paid, confirmed booking not yet finished. One at a time (`409 ADJUSTMENT_PENDING`); the reason is required and the price must differ. Nothing changes until the customer answers, and the booking cannot be finished meanwhile (`complete` answers `409 ADJUSTMENT_PENDING`).
- `POST /neighbour/bookings/:id/adjustments/:adjustmentId/answer` (the customer) `{ decision: accept | decline, phone? }`:
  - accept a higher price: the difference is paid by mobile money (a `Payment` with `neighbour_adjustment_id`; with Paypack the change is `awaiting_payment` until the prompt is approved, settled by the same webhook / check); then `price_rwf` and `paid_rwf` rise;
  - accept a lower price: `price_rwf` falls and the difference is refunded (`refunded_rwf`, a `Refund` through `refundService`); a sent refund leaves a live booking `paid`;
  - decline: the booking stays as it was.
- Money held for a booking is `paid_rwf − refunded_rwf`: completing pays the provider on that, and a cancellation refunds (or charges the late fee on) that.
- Booking fields: `adjustments[]` `{ id, from_rwf, to_rwf, reason, status: pending | awaiting_payment | accepted | declined | closed }`, `pending_adjustment`, `can_adjust` (provider), `can_answer_adjustment` (customer). Cancelling closes a waiting change.

## Discounts

A provider can put one discount on a service (`discount` on `POST/PUT /neighbour/services`, validated by `serviceConfig.parseDiscount`):
- `{ kind: 'percent', value: 1-90 }` or `{ kind: 'amount', value: whole RWF from 100 }`, with optional `starts_on` / `ends_on` (Rwanda dates, both days included) and a `label` (up to 40 characters, shown to customers). `null` removes it.
- It applies only on the days it runs, never to a `QUOTATION` (refused when saved; changing a service to a quotation drops it), and never takes an item below RWF 100.
- The pricing engine adds it as one negative line (`kind: 'discount'`, `rule` = the kind) after the minimum charge. Each item has `subtotal_rwf` (before), `discount_rwf` and `total_rwf`; the live price and the booking add them up, and the booking's `price_rwf` is the total. The snapshot keeps the line, so changing or ending a discount never changes a booking.
- Listings show `price_label` / `from_price_rwf` with the discount taken off, `regular_price_label` (crossed out, or null), `discount_active` and `discount_label`; the provider also gets `discount` as saved, even before it starts.
- The `discounts` platform switch: off, running discounts stop applying and new ones are refused (`403 DISCOUNTS_CLOSED`); removing one is always allowed.

## Other currencies

Prices can also be shown in other currencies, for visitors. This is display only: services are priced, booked, paid (mobile money), refunded and paid out in RWF, and every booking's `currency` stays `RWF`.
- Super admins keep the list in the settings (`PUT /admin/neighbour/service-settings` `{ currencies: [{ code, rwf_per_unit, active }] }`, checked by `services/neighbour/serviceCurrencies.js`): a code from the known list (USD, EUR, GBP, KES, UGX, TZS, BIF, CDF, ZAR, AED, CNY, INR), how many RWF one unit is worth, on or off; at most 10. Each rate keeps the date it was last changed (`updated_at`).
- The server writes the text, so every client shows the same: each RWF amount in a label becomes "≈ <amount>" ("From RWF 5,000" → "From ≈ $3.45"; two decimals under 100). Listings carry `price_equivalents` (code → the shown price), the live price `total_equivalents`, bookings `price_equivalents` at today's rate. Labels with no amount ("Quotation") have none.
- The active currencies (`code`, `name`, `symbol`, `rwf_per_unit`, `rate_label`, `updated_at`) come with the service list (`currencies`), a service, a provider's menu and the categories (`settings.currencies`). The customer picks one (or none) on their device; nothing is sent to the server.

## Administration

Super admins, under My Neighbour in the admin panel:
- Categories: create, rename, reorder, activate / deactivate, allowed pricing models, whether providers may add custom services.
- Templates: create and edit default services with their full configuration. Editing bumps `version`; services already added keep their own copy.
- Custom services: a list of provider services not made from a template, to review (keep, or pause with a reason the provider sees).
- Platform switches: quotations on/off, multiple services per booking on/off, team members on/off, discounts on/off.

## Phases

1. **Backend core**: categories and templates (seeded from today's six, with the requested default services), admin endpoints, the pricing engine with unit tests, extended listings with validation, price preview, menu (publish, draft, buffer, team), bookings with several services, snapshot and team availability. Existing clients keep working unchanged.
2. **Backend quotations and price adjustments.**
3. **Website**: provider menu editor (templates, customise, packages, extras, drafts, publish), the customer's menu and dynamic booking form with a live price, admin catalogue pages, `API_CONTRACT.md`, the demo server.
4. **App**: the same screens in `lib/neighbour/` and the admin pages, and the admin demo server.
5. End-to-end tests across all three, then deploy.

6. **Discounts** (backend, website and app): a provider's discount on a service, applied by the pricing engine and kept in the booking's snapshot; a platform switch.
7. **Other currencies** (backend, website and app): prices also shown in currencies a super admin turns on, at the admin's rate; money stays RWF.

Each phase is tested (API tests for the backend, UI paths for the clients) and deployed before the next one starts.
