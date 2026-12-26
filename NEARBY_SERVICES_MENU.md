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

## Booking

- `POST /neighbour/services/:id/price` previews a selection: items, subtotal, duration, `price_status`, and what is missing. Clients call it on every change for the live total, so it has its own limit (120 a minute per person, `NEIGHBOUR_PRICE_LIMITED`), apart from searches (30 a minute).
- `POST /neighbour/services/:id/bookings` keeps working as today with no selection (a `FIXED` service). It now also takes `selection` (options, add-ons, quantity, duration, answers) and `more_services[]` (other services from the same provider, each with its selection), and `team_member_id`.
- One booking holds one time block: the services one after another, then the provider's buffer. The slot engine checks that block against the provider's (or the chosen team member's) other bookings. The unique slot index becomes per provider *and* team member, so two team members can work at the same time while one person never has two bookings that overlap.
- The snapshot (`items[]`): listing id, service name, pricing model, each chosen option and add-on with its price, quantity and unit, unit price, minutes, the line's subtotal, and the rule applied. Later menu edits never change a booking.

## Quotations and price changes

- A `QUOTATION` service is booked as a request: `status: quote_requested`, the customer's answers and a preferred time, no payment, no slot held yet.
- The provider answers with `price_rwf`, `duration_minutes`, a message and a validity (`POST /neighbour/bookings/:id/quote`), or declines. The customer accepts (the time is checked and held, then payment as today) or declines.
- After booking, a provider who needs to change the price (a `STARTING_FROM` job turned out bigger, a laundry load weighed more) proposes an adjustment with a reason. Nothing changes until the customer approves: more is paid with the same mobile money flow, less is refunded through `refundService`. Declined adjustments leave the booking as it was.

## Administration

Super admins, under My Neighbour in the admin panel:
- Categories: create, rename, reorder, activate / deactivate, allowed pricing models, whether providers may add custom services.
- Templates: create and edit default services with their full configuration. Editing bumps `version`; services already added keep their own copy.
- Custom services: a list of provider services not made from a template, to review (keep, or pause with a reason the provider sees).
- Platform switches: quotations on/off, multiple services per booking on/off, team members on/off.

## Phases

1. **Backend core**: categories and templates (seeded from today's six, with the requested default services), admin endpoints, the pricing engine with unit tests, extended listings with validation, price preview, menu (publish, draft, buffer, team), bookings with several services, snapshot and team availability. Existing clients keep working unchanged.
2. **Backend quotations and price adjustments.**
3. **Website**: provider menu editor (templates, customise, packages, extras, drafts, publish), the customer's menu and dynamic booking form with a live price, admin catalogue pages, `API_CONTRACT.md`, the demo server.
4. **App**: the same screens in `lib/neighbour/` and the admin pages, and the admin demo server.
5. End-to-end tests across all three, then deploy.

Each phase is tested (API tests for the backend, UI paths for the clients) and deployed before the next one starts.
