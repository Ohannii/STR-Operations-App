# Hostaway stays normaliser (shadow mode)

`src/lib/pms/hostaway-stays.ts` turns an already-fetched page of Hostaway
reservations into normalised stays and turnover candidates. It is a **pure
function**: no network, database, clock, logging or writes. Nothing calls it yet.
It does not create, move or cancel inspection work, and it never touches started
or submitted pack evidence. A later reconciler decides what to do with its output.

## Inputs

- **Context:** company UUID and PMS connection UUID.
- **Register:** reviewed physical identities: `(listingId, unitId | null) -> propertyId`,
  `active` or `retired`.
  - `unitId: null` means the listing was explicitly confirmed as one physical apartment.
  - Unit IDs are looked up **within their listing**. Unit numbers are never read,
    so BL 91 and BV 91 cannot collide.
- **Listings:** raw `timeZoneName`, `checkInTimeStart`, `checkOutTime` per listing.
- **Reservations:** the `result` array of the reservations endpoint (requested
  with `includeResources=1`). Only an allow-list of fields is read:
  `id`, `listingMapId`, `status`, `arrivalDate`, `departureDate`, `checkInTime`,
  `checkOutTime`, `insertedOn`, `updatedOn`, `reservationUnit[].listingUnitId`.
  Guest, contact, payment and free-text fields are never read or returned.

## Outputs

- **Stays are unit-scoped.** A reservation that allocates several physical units
  becomes **one stay per unit**.
  - All of its stays share the reservation's `reservationKey` (company + connection
    + reservation).
  - Each has its own `turnoverKey` (+ listing + physical unit).
  - The date is never part of either key.
  - A unit ID repeated in `reservationUnit` is one unit.
  - A reservation with no allocated unit on a multi-unit listing stays as **one**
    unit-less exception.
  - Each stay gets one decision: `candidate`, `excluded` (a status reason) or
    `exception` (an allocation reason).
  - Each stay also lists explicit time reasons and a `schedulable` gate.
- **Rejected rows:** row index, reservation id (if valid) and the reason. No provider
  data is copied.
- **Turnover candidates** (mapped `candidate` stays only, one per apartment):
  - the checkout, and the **next confirmed guest arrival** at the same apartment,
    as separate facts;
  - the changeover type: `same_day`, `gap`, `overlap` or `none_known`. `none_known`
    means there is no later confirmed arrival in the supplied page. It is not
    proof the apartment is vacant;
  - `schedulable` and `scheduleBlockers` (see the automation gate below);
  - flags:
    - `overlapping_stay`;
    - `next_occupancy_is_owner_stay`;
    - `next_occupancy_needs_review`: a `pending`, `awaitingPayment` or unknown-status
      stay arrives before the next confirmed arrival. It is never treated as a
      confirmed arrival, and it does not suppress the checkout;
    - `possible_extension_verify_occupancy`: **informational only**, see below.

## Automation gate (fail closed)

Future code may schedule work automatically **only** when a turnover's
`schedulable` is `true`. That requires all of the following:
- the stay is a mapped `candidate`;
- its checkout moment has no `issues`;
- its checkout moment has a UTC instant.

Any of these checkout issues blocks scheduling (`scheduleBlockers`):

| Issue | Meaning |
|---|---|
| `time_zone_unknown` | Listing zone missing or not a valid IANA zone |
| `hour_unknown` | No reservation hour and no listing default |
| `invalid_provider_hour` | The reservation supplied an invalid explicit hour. It is **not** replaced by the listing default. |
| `nonexistent_local_time` | The local time falls in a DST gap |
| `ambiguous_local_time` | The local time falls in a DST overlap. The earlier instant is shown, but a person must confirm. |

Arrival-time problems are reported in `reasons`. They do not block the checkout.
A turnover that is not schedulable is still output so it stays visible.

## Policies encoded

| Provider data | Result |
|---|---|
| `new`, `modified` | candidate |
| `cancelled`, `ownerStay`, `declined`, `expired`, `inquiry*` | excluded, with that reason (applies to every unit) |
| `pending`, `awaitingPayment`, `unknown`, any other status | excluded, `status_needs_review` |
| Listing not in the register | `unmapped_listing` |
| Unit not in the register | `unmapped_unit` |
| Register entry `retired` | `retired_identity` (never auto-mapped) |
| Multi-unit listing, no unit allocated | `unallocated_multi_unit` (no unit guessed) |
| Several units on one reservation | one stay per unit; each is resolved independently |
| Some units of a reservation map, others don't | mapped units stay candidates; every unit of that reservation gets `partially_mapped_reservation` |
| Unit on a confirmed single-apartment listing | `unit_on_single_apartment_listing` |
| Contradictory register for a listing | `identity_register_conflict` |
| Two **active** identities on one apartment (any listings, UUIDs compared case-insensitively) | `identity_register_conflict` on both. Retired identities may share an apartment. |
| Repeated reservation in one response | latest `updatedOn` wins; differing copies with equal times, or any without a valid `updatedOn`, are rejected |

## Time handling

- `arrivalDate` and `departureDate` are treated as listing-local calendar dates.
- **Hour source.** The hour comes from the reservation's `checkInTime`/`checkOutTime`
  if that is a valid integer from 0 to 23. If the reservation gives no hour, the
  listing default is used. `hourSource` records which one.
- **Conversion.** Hours are converted to UTC with the listing's IANA zone.
- `insertedOn` and `updatedOn` are parsed as UTC. They are used only for
  de-duplication and the extension heuristic, never for stay dates.

## Extension heuristic (informational, unmeasured)

`possible_extension_verify_occupancy` is raised when all of these hold:
- the next confirmed stay starts on the checkout day;
- that stay was booked on or after the outgoing stay's arrival date;
- the booking date is compared in the **listing's local date** (it is skipped when
  the zone is unknown).

An ordinary last-minute same-day booking will also match, so expect false
positives. It never blocks or decides anything. Measure it during shadow
evaluation before using it for any decision.

## Open source-contract questions (verify before enabling)

1. **`reservationUnit` shape.** It is assumed to be an array of objects carrying
   `listingUnitId`, present only with `includeResources=1`. Verify:
   - how an unallocated multi-unit stay looks;
   - whether entries carry per-unit dates or history (for example after a move);
   - whether a multi-unit booking can have different dates or statuses per unit.
     Today the reservation's dates and status apply to every unit.
2. **Reservation-level `checkInTime`/`checkOutTime`.** Are they listing-local hours
   (assumed here) or UTC? Are they ever non-integers (for example a half hour)?
   Non-integers are currently treated as invalid and block scheduling.
3. **Statuses.** Confirm the full current list, and whether `pending` or
   `awaitingPayment` stays should block the apartment for turnover planning.
4. **Retired IDs `78430` / `78267`.** Are they listing IDs or subunit IDs? Classify
   them in the register only after this is confirmed.
5. **Extensions.** How does Hostaway record extensions? Options include modifying
   the same reservation, cancel-and-rebook, or a new back-to-back reservation.
6. **Pagination with `sortOrder=updatedOn` and `afterId`.** Can a row repeat or be
   skipped while it is being updated? De-duplication covers repeats; skips need
   reconciliation.
7. **Time zone field name.** Is the listing time zone always `timeZoneName`?
   Confirm with a read-only listing response once an approved connection exists.
