# Hostaway stays normaliser (shadow mode)

`src/lib/pms/hostaway-stays.ts` turns an already-fetched page of Hostaway
reservations into normalised stays and turnover candidates. It is a **pure
function**: no network, database, clock, logging or writes. Nothing calls it yet.
It does not create, move or cancel inspection work, and it never touches started
or submitted pack evidence. A later reconciler decides what to do with its output.

## Inputs

- **Context:** company UUID and PMS connection UUID.
- **Register:** reviewed physical identities: `(listingId, unitId | null) -> propertyId`,
  `active` or `retired`. `unitId: null` means the listing was explicitly confirmed
  as one physical apartment. Unit IDs are looked up **within their listing**; unit
  numbers are never read, so BL 91 and BV 91 cannot collide.
- **Listings:** raw `timeZoneName`, `checkInTimeStart`, `checkOutTime` per listing.
- **Reservations:** the `result` array of the reservations endpoint (requested
  with `includeResources=1`). Only an allow-list of fields is read:
  `id`, `listingMapId`, `status`, `arrivalDate`, `departureDate`, `checkInTime`,
  `checkOutTime`, `insertedOn`, `updatedOn`, `reservationUnit[].listingUnitId`.
  Guest, contact, payment and free-text fields are never read or returned.

## Outputs

- **Stays.** Each stay has a `reservationKey` (company + connection + reservation)
  and a `turnoverKey` (+ listing + physical unit). The date is never part of either
  key. Each stay gets one decision:
  - `candidate`;
  - `excluded`: a status reason;
  - `exception`: an allocation reason.
  Each stay also lists explicit time reasons.
- **Rejected rows:** row index, reservation id (if valid) and the reason. No provider
  data is copied.
- **Turnover candidates** (mapped `candidate` stays only):
  - the checkout, and the **next guest arrival** at the same apartment, as separate facts;
  - the changeover type: `same_day`, `gap`, `overlap` or `none_known`. `none_known`
    means there is no later arrival in the supplied page. It is not proof the
    apartment is vacant;
  - flags: `overlapping_stay`, `possible_extension_verify_occupancy`,
    `next_occupancy_is_owner_stay`.

## Policies encoded

| Provider data | Result |
|---|---|
| `new`, `modified` | candidate |
| `cancelled`, `ownerStay`, `declined`, `expired`, `inquiry*` | excluded, with that reason |
| `pending`, `awaitingPayment`, `unknown`, any other status | excluded, `status_needs_review` |
| Listing not in the register | `unmapped_listing` |
| Unit not in the register | `unmapped_unit` |
| Register entry `retired` | `retired_identity` (never auto-mapped) |
| Multi-unit listing, no unit allocated | `unallocated_multi_unit` (no unit guessed) |
| More than one unit on one reservation | `multiple_units_allocated` |
| Unit on a confirmed single-apartment listing | `unit_on_single_apartment_listing` |
| Contradictory register for a listing | `identity_register_conflict` |
| Repeated reservation in one response | latest `updatedOn` wins; equal-time conflicts rejected |

## Time handling

- `arrivalDate` and `departureDate` are treated as listing-local calendar dates.
- The hour comes from the reservation's `checkInTime`/`checkOutTime` if present.
  Otherwise the listing default is used. `hourSource` records which one.
- Hours are converted to UTC with the listing's IANA zone.
  - DST gaps give `utc: null` and the reason `nonexistent_local_time`.
  - DST overlaps give the earlier instant and the reason `ambiguous_local_time`.
- A missing or invalid zone or hour is never defaulted. The result is `utc: null`
  with the reason `time_zone_unknown`, `arrival_hour_unknown`,
  `checkout_hour_unknown` or `invalid_provider_hour`.
- `insertedOn` and `updatedOn` are parsed as UTC. They are used only for
  de-duplication and the extension flag, never for dates.

## Open source-contract questions (verify before enabling)

1. **`reservationUnit` shape.** It is assumed to be an array of objects carrying
   `listingUnitId`, present only with `includeResources=1`. Verify:
   - how an unallocated multi-unit stay looks;
   - whether entries carry history or dates (for example after a move).
2. **Reservation-level `checkInTime`/`checkOutTime`.** Are they listing-local hours
   (assumed here) or UTC? Are they ever non-integers (for example a half hour)?
3. **Statuses.** Confirm the full current list, and whether `pending` or
   `awaitingPayment` stays should block the apartment for turnover planning.
4. **Retired IDs `78430` / `78267`.** Are they listing IDs or subunit IDs? Classify
   them in the register only after this is confirmed.
5. **Extensions.** How does Hostaway record extensions? Options include modifying
   the same reservation, cancel-and-rebook, or a new back-to-back reservation.
   The flag only marks the third case for a person to check.
6. **Pagination with `sortOrder=updatedOn` and `afterId`.** Can a row repeat or be
   skipped while it is being updated? De-duplication covers repeats; skips need
   reconciliation.
