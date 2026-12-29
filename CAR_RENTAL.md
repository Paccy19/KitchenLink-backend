# Car Rental (My Neighbour → Nearby Services)

Car Rental is one more category of Nearby Services. Providers keep a fleet of vehicles, and customers rent a vehicle for a period. It reuses what Nearby Services already has: the My Neighbour identity and provider record, `NeighbourBooking`, the mobile money payment (`pay`, the held `service_payment`), cancellation fees, refunds through the refunds queue, provider earnings, payouts and notifications. It has no booking or payment system of its own.

Code:
- `src/services/carRentalService.js`: the service.
- `src/services/neighbour/rentalPricing.js`: pure pricing, unit-tested.
- `src/models/RentalVehicle.js`: the vehicle.
- The hooks in `nearbyServicesService.js` (`rentalKit()`, `#serializeRental`).

Tests: `test/unit/rentalPricing.test.js` and `test/api/carRental.test.js`.

## Vehicles

A `RentalVehicle` belongs to a provider (`provider_identity_id`). It holds:
- make, model, year, kind (`sedan`, `suv`, …), transmission, fuel, seats, plate (`registration`), description, photos (up to 8) and location;
- **tariff**: per hour, day, week and month, plus the provider's own periods (`custom`: "Weekend", 48 h), a minimum (`min_hours`) and discounts by length (`discounts[{min_days, percent}]`). At least one price is required. A period the provider did not price is never used;
- **options**: self-drive and/or with a driver (price per day), how the car is handed over (collect it, delivery for a fee, airport pickup for a fee), kilometres included per day and the price of each extra km, insurance options (per day, at most one required) and extras (per rental or per day);
- **deposit** (`deposit_rwf`), refundable and kept apart from the charges;
- **buffer** (`buffer_minutes`, 120 by default): time kept free after each rental for cleaning and checks;
- `instant_booking`: on, the customer pays at once. Off (the default), the owner accepts each request first;
- `status`, set by the owner: `available`, `maintenance` or `inactive`;
- `blocked`: maintenance or other unavailable periods;
- `review.status`: `active`, `pending` (a new vehicle, while the review switch is on) or `paused` (by KitchenLink, with a reason).

Customers see a worked-out status: `maintenance`, `inactive`, `rented` (out now), `reserved` (an upcoming rental) or `available`. The plate is shown to the owner and admins, and to the customer only once the rental is confirmed.

The provider's **rental agreement** (`NeighbourProvider.rental`, `PUT /neighbour/rentals/agreement`) is one for the whole fleet. It holds:
- the terms;
- the fuel policy;
- the late-return rule;
- the requirements: minimum age, licence needed, years with a licence, ID needed, and anything else.

Each booking keeps a copy of the agreement with `accepted_at`.

## Price (server only)

`rentalCharge` covers the hours with the cheapest mix of the priced periods, so 6 days never cost more than a week if a week is priced. A started hour counts as a full hour, and a started day counts for per-day extras. Then:
1. the largest discount whose `min_days` is reached comes off the rental charge;
2. the driver, delivery or airport fee, insurance (a required one is always added) and extras are added;
3. the deposit is shown on its own line.

The result has `charges_rwf` (rental plus extras) and `total_rwf` (charges plus deposit = what is paid). `POST /rentals/vehicles/:id/price` returns it together with `available` and `unavailable_reason`.

## Availability

A rental holds `[pickup, return + buffer)`. That is the booking's `starts_at` to `block_end`, with `slot_hold` and `slot_member = 'vehicle:<id>'`. A new rental is refused when:
- it overlaps a blocked period;
- or another holding rental of the same vehicle overlaps it (requested, pending_payment, confirmed, active or returned).

After creating, the server checks again, and the earlier booking keeps the car, so two customers can never pay for the same time. The unique slot index also refuses an identical start. Service slot checks ignore rentals (`kind: { $ne: 'rental' }`), so a provider's services and cars never block each other.

Other rules:
- Pickup must be at least 60 minutes from now and at most 180 days ahead.
- A rental lasts at most 90 days.
- A customer may have at most 3 unanswered or unpaid rentals and bookings.

## Lifecycle

| Status | How it gets there |
| --- | --- |
| `requested` | Booked without instant booking. The owner accepts (`/accept`) or declines (the bookings' `/cancel`) within 24 hours (never later than pickup), or the request expires. |
| `pending_payment` | Instant booking, or accepted. The customer pays with the existing `/bookings/:id/pay`; unpaid in time, it expires. |
| `confirmed` | Paid: rental charges + deposit are held. The customer's 4-digit code is in their booking. |
| `active` | Handover (`/handover`): the customer's code, the mileage, the fuel level, condition, damage and photos (`/photos?stage=pickup`, added before). |
| `returned` | Return (`/return`): mileage (not below pickup), fuel, condition, damage, photos (`stage=return`) and extra charges `[{label, amount_rwf, note}]`. Kilometres over the included ones are charged automatically. `block_end` becomes now + buffer. |
| `completed` | No extra charges, the customer accepts them (`/charges` `accept`), or KitchenLink settles a dispute. |
| `cancelled` | Either side before handover. A customer cancelling late (inside `SERVICE_FREE_CANCEL_MINUTES` before pickup) pays `SERVICE_LATE_CANCEL_FEE_PERCENT` of the **rental charges**, never of the deposit. An owner who cancels refunds everything. |
| `expired` | Not answered or not paid in time. |

The customer may dispute the charges with a note (`/charges` `dispute`). KitchenLink then decides how much the owner keeps (`POST /admin/neighbour/rentals/bookings/:id/resolve`, between 0 and the charges asked for).

**Settlement** happens once, at completion:
- the owner is credited the rental charges plus the agreed extra charges, less the platform fee (`SERVICE_PLATFORM_FEE_PERCENT`), through the services' `#creditProvider`;
- the rest of the deposit goes back through the refunds queue.

Extra charges come out of the deposit held, so they can be **at most the deposit**. Anything more has to be settled outside the app, and the API says so.

## Endpoints (`/api/v1/neighbour`, any My Neighbour token)

| Customer | |
| --- | --- |
| `GET /rentals/vehicles` | Browse. Filters: `category`, `transmission`, `fuel`, `seats_min`, `price_max` (per day), `driver` (`self` / `chauffeur`), `delivery=true`, `q`, `provider` (handle), `pickup_at` + `return_at` (free then), `lat` + `lng` (nearest first), `sort=price`, `page`. |
| `GET /rentals/vehicles/:id` | The vehicle, the owner's agreement, the busy periods and the policy. |
| `POST /rentals/vehicles/:id/price` | The price (see above). |
| `POST /rentals/vehicles/:id/bookings` | Book. Body: `pickup_at`, `return_at`, `driver`, `handover`, `handover_address` (delivery/airport), `insurance_id`, `extras[]`, `accept_agreement: true`, `driver_details {name, licence_number, licence_years, age, id_number}`, `phone`, `note`. |
| `POST /rentals/bookings/:id/charges` | Answer the extra charges: `{decision: accept|dispute, note}`. |
| `GET /bookings?kind=rental` and `/bookings/:id`, `/pay`, `/payment/check`, `/cancel` | The existing booking endpoints. |

| Provider | |
| --- | --- |
| `GET /rentals/mine` | The fleet, the agreement, the switches and the choices. |
| `POST /rentals/vehicles` | Add a vehicle. |
| `PUT /rentals/vehicles/:id` | Change a vehicle: missing parts keep their value. |
| `DELETE /rentals/vehicles/:id` | Remove a vehicle. Refused while it has open rentals. |
| `POST /rentals/vehicles/:id/images` | Add a photo (`image` file or `image_base64`). |
| `DELETE /rentals/vehicles/:id/images/:imageId` | Remove a photo. |
| `POST /rentals/vehicles/:id/blocks` | Block a period: `{from, to, reason: maintenance|unavailable, note}`. Refused over a rental. |
| `DELETE /rentals/vehicles/:id/blocks/:blockId` | Remove a blocked period. |
| `PUT /rentals/agreement` | Set the rental agreement. |
| `POST /rentals/bookings/:id/accept` | Accept a request. |
| `POST /rentals/bookings/:id/photos?stage=pickup\|return` | Add a handover or return photo. |
| `POST /rentals/bookings/:id/handover` | Hand over the car: `{code, mileage_km, fuel_level, condition, damage}`. |
| `POST /rentals/bookings/:id/return` | Record the return: `{mileage_km, fuel_level, condition, damage, charges[]}`. |

`fuel_level` is one of `empty`, `quarter`, `half`, `three_quarters` or `full`.

A rental booking is serialized like any booking, plus:
- `kind: 'rental'`, `vehicle_id` and `rental`, which holds the vehicle copy, the period, the options, the price lines, the agreement, the driver details, the pickup and return records, the extra charges, `charges_status` (`none`, `pending`, `accepted`, `disputed` or `resolved`) and `deposit_refund_rwf`;
- the flags `can_accept`, `can_handover`, `can_return`, `can_answer_charges`, `can_pay`, `can_cancel` and `handover_blocked`.

`can_complete` is always false for a rental, and `/complete` and `/adjustments` are refused for rentals.

`GET /neighbour/services/categories` also returns `car_rental: {enabled, vehicles_count}`, which shows or hides the Car Rental tile.

Reports: `POST /neighbour/reports` with `vehicle_id`, plus the owner's `handle`. The admin sees a copy (`message_snapshot.kind: 'vehicle'`).

## Admin

| Endpoint | Who | What |
| --- | --- | --- |
| `PUT /admin/neighbour/service-settings` | super admin | `car_rental` turns the whole category on or off (off: 403 `CAR_RENTAL_OFF` for browsing, listing and booking). `car_rental_review` (off by default) makes new vehicles wait for approval. |
| `GET /admin/neighbour/rentals/vehicles?review=&q=&page=` | `neighbour:read` | Every vehicle with its owner, plate, review and number of rentals. |
| `POST /admin/neighbour/rentals/vehicles/:id/review` | super admin | `{decision: activate|pause, note}`. A pause needs a reason, which the owner sees. |
| `GET /admin/neighbour/service-bookings?kind=rental&status=&disputed=true` | `neighbour:read` | Rental bookings, for monitoring. |
| `POST /admin/neighbour/rentals/bookings/:id/resolve` | `neighbour:write` | `{charges_rwf, note}`: settles disputed charges. |

Reported vehicles show up in the My Neighbour reports. Erasing an account takes its vehicles down; its rentals stay for the books.
