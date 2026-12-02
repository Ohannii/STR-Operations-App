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
- "No next arrival found" is never "apartment empty". A known next arrival is never
  erased or replaced because its booking is missing.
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

## Actions

| Action | Meaning |
|---|---|
| `create` | New checkout work; every check below passed |
| `update` | Change an **unstarted** job; every check passed |
| `cancel` | Cancel an **unstarted** job on an explicit provider cancellation |
| `unchanged` | Nothing to do |
| `review` | A person must look; no change is proposed |
| `ignore` | An excluded booking that has no job |

### Anything here turns `create` and `update` into `review`

- Coverage is partial, or does not span the checkout through the next arrival.
- Any provider row was rejected. Its apartment is unknown, so this holds the whole run.
- The checkout is not `schedulable`, or the provider version is missing.
- The reservation is only partly mapped.
- Stays overlap, or an owner or unconfirmed stay overlaps or comes next.
- The next arrival is unknown, has an unverified time, precedes the checkout, or is
  itself overlapping or partly mapped.
- An unresolved stay may be at this apartment:
  - a retired identity affects its former apartment;
  - an unmapped listing affects every apartment, because it could be an alias;
  - any other unresolved stay affects its whole listing.
- A stay we already have a job for at this apartment is missing from the input.
- The stored next arrival is missing from the input.
- The data is older than what the job already reflects, or the same provider
  version now gives a different checkout.
- The checkout date has passed.

`create` is also held when the snapshot is incomplete, when a manual visit exists
for that apartment and day, or when the reservation may have moved units.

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

## Normaliser change in this branch

Differing copies of one reservation are now rejected when any copy has no valid
`updatedOn`. Before, the dated copy won even if it was a stale cancellation.

## Limits

- This is a preview only. A future writer must re-check job state and revision
  inside its own transaction, with a fresh `observedAt`.
- The function cannot verify the caller's `complete` claims.
- The booking API contract questions in the normaliser document remain open.

## Policy questions for the lead

1. Should a checkout with complete coverage but no known next arrival be creatable?
   It is held for now.
2. Should a known owner stay as the next occupancy hold the checkout? It does for now.
3. Is an explicit "out of scope" listing register acceptable, so that unrelated
   unmapped listings stop holding every apartment?
4. Should one rejected row hold the whole run, or only its listing when that is known?
