# Hostaway shadow reconciler: compact specification

`src/lib/pms/hostaway-reconcile.ts` compares fetched Hostaway reservations with a
snapshot of existing inspection work and returns a **preview** of actions. It is a
pure function: no network, database, clock, logging or writes. Nothing calls it.
It runs the normaliser (`HOSTAWAY_STAYS_NORMALISER.md`) itself, so stays and the
identity register cannot come from different runs.

## Rule zero: missing data is not evidence

- A booking missing from the input is **never** treated as cancelled, at any
  coverage level. Its job is kept.
- A failed or invalid input returns `ok: false` and no actions. It is never an
  empty calendar.
- "No next arrival found" is never "apartment empty" or "vacant". With complete
  coverage it is shown as **No arrival booked within checked period**; a partial
  feed says nothing about future arrivals. A known next arrival is never erased or
  replaced because its booking is missing.
- Uncertain cases become `review`, which proposes no change.

## Inputs

- **`provider`**: the normaliser input (context, register, listings, reservations).
- **`coverage`**: what the caller can prove about the fetch. `partial` is the safe
  value. `complete` means every page was read, for every status and every listing
  of the connection, with unit resources, for all stays touching `from` to `to`.
- **`observedAt`**: UTC time the fetch **started**. The function reads no clock.
- **`existing`**: jobs plus `complete`. `complete: true` must include all history,
  including manager cancellations. The #74 workboard read model keeps only 30 days
  of cancelled work, so it does **not** qualify.
- **`outOfScope`**: the reviewed register of listings deliberately outside STR scope
  (company + connection + listing ID). Pass `[]` when there are none. Entries for
  another company or connection, malformed IDs, or listings the identity register
  maps are refused (`invalid_out_of_scope`). Nothing is inferred or hard-coded.

## Actions

| Action | Meaning |
|---|---|
| `create` | New checkout work; every check below passed |
| `update` | Change an **unstarted** job; every check passed |
| `cancel` | Cancel an **unstarted** job on an explicit provider cancellation |
| `unchanged` | Nothing to do |
| `review` | A person must look; no change is proposed |
| `ignore` | An excluded booking, or a booking on a reviewed out-of-scope listing, that has no job |

### Anything here turns `create` and `update` into `review`

- Coverage is partial, or does not span the checkout through the next arrival.
- Any provider row was rejected. Its apartment is unknown, so this holds the whole run.
- The checkout is not `schedulable`, or the provider version is missing.
- The reservation is only partly mapped.
- Stays overlap, or an owner or unconfirmed stay overlaps the guest stay.
- Coverage is partial and no next arrival was seen (`next_arrival_unknown`).
- The next arrival has an unverified time, precedes the checkout, or is itself
  overlapping or partly mapped.
- A pending or otherwise unconfirmed stay may come next.
- An unresolved stay may be at this apartment:
  - a retired identity affects its former apartment;
  - an unmapped listing affects every apartment, because it could be an alias,
    unless it is in the reviewed out-of-scope register;
  - any other unresolved stay affects its whole listing.
- A stay we already have a job for at this apartment is missing from the input.
- The stored next arrival is missing from the input.
- The data is older than what the job already reflects, or the same provider
  version now gives a different checkout.
- The checkout date has passed.

`create` is also held when the snapshot is incomplete, when a manual visit exists
for that apartment and day, or when the reservation may have moved units.

### Proposals

`create` and `update` carry the checkout and the next guest arrival as separate facts.
When complete coverage found no next guest arrival, `nextArrivalUtc` and
`nextArrivalTurnoverKey` are `null` and `nextArrivalLabel` is
"No arrival booked within checked period". When an owner stay or block comes next,
the action is still proposed, with reasons `next_occupancy_is_owner_stay` and
`access_review_before_dispatch` and `accessReviewBeforeDispatch: true`. The owner
stay is never treated as a guest arrival.

### `cancel` needs all of these

- The status is exactly `cancelled`, for the **same** reservation, unit and apartment.
- The job is unstarted and the provider version is newer than the job's.
- Coverage is complete across the whole stay, and no row was rejected.
- The arrival date is still in the future at the listing. After that, a guest may
  have been in the apartment, so the inspection may still be needed.
- No other occupying, unresolved or unobserved stay could be a rebooking.

`declined`, `expired`, `inquiry*`, `ownerStay` and unknown statuses never cancel an
existing job. They become `review`.

### Protected work

- Started and submitted jobs are never changed. A difference becomes `review`.
- A manager cancellation is a permanent tombstone. It is never recreated.
- A booking that is active again after a provider cancellation becomes `review`.
- A job on a listing now registered as out of scope is kept and becomes `review`.

## Normaliser change in this branch

Differing copies of one reservation are now rejected when any copy has no valid
`updatedOn`. Before, the dated copy won even if it was a stale cancellation.

## Limits

- This is a preview only. A future writer must re-check job state and revision
  inside its own transaction, with a fresh `observedAt`.
- The function cannot verify the caller's `complete` claims. A future writer must
  prove complete coverage and pagination provenance for the fetch, and a complete
  work history including tombstones, before it acts on `create`, `update` or `cancel`.
- The booking API contract questions in the normaliser document remain open.

## Decisions (7 Dec 2026, owner and lead on issue #77 and PR #81)

1. **No known next arrival:** a confirmed guest checkout is created when complete
   coverage spans the checkout and nothing else blocks it, labelled
   "No arrival booked within checked period". A partial feed never produces this label
   and never erases a stored next arrival.
2. **Owner stay or block next:** the checkout inspection is created or kept and
   flagged for access review before dispatch. Overlapping, pending or unclear
   occupancy still holds for review.
3. **Out-of-scope listings:** an explicit reviewed register scoped by company,
   connection and listing ID. Unknown listings that are not in it still hold every
   apartment.
4. **Rejected provider rows: fail closed.** A rejected row cannot be conclusively
   assigned to an authorised in-scope listing, so any rejected row holds every
   `create`, `update` and `cancel` in the run. Scoped holding may come later, only
   with evidence and tests proving identity and alias safety. Missing or unreliable
   data never cancels.
