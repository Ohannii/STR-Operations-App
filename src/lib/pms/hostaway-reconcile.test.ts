import { describe, expect, it } from 'vitest'
import { reconcileHostawayShadow, type Coverage, type ManualJob, type ReconcileInput, type SyncedJob } from './hostaway-reconcile'
import type { PhysicalIdentity } from './hostaway-stays'

// All fixtures are synthetic: invented IDs, no real guests, bookings or credentials.
const COMPANY = '00000000-0000-4000-8000-0000000000c1'
const CONNECTION = '00000000-0000-4000-8000-0000000000a1'
const BASE = `hostaway/${COMPANY}/${CONNECTION}`
const P1 = '00000000-0000-4000-8000-0000000000b1', P2 = '00000000-0000-4000-8000-0000000000b2'
const L = '5001', OTHER = '5002', OLD = '5003', U1 = '9101', U2 = '9102'
const register: PhysicalIdentity[] = [
  { listingId: L, unitId: U1, propertyId: P1, status: 'active' },
  { listingId: L, unitId: U2, propertyId: P2, status: 'active' },
  { listingId: OLD, unitId: '9001', propertyId: P1, status: 'retired' },
  { listingId: OTHER, unitId: '9201', propertyId: '00000000-0000-4000-8000-0000000000b3', status: 'active' },
]
const listings = [L, OTHER, OLD].map(listingId => ({ listingId, timeZoneName: 'Africa/Johannesburg', checkInTimeStart: 15, checkOutTime: 10 }))
const FULL: Coverage = { kind: 'complete', from: '2026-12-01', to: '2027-01-31' }
const V1 = '2026-11-01 08:00:00', V2 = '2026-11-20 08:00:00'

type Row = Record<string, unknown>
const row = (id: number, arrivalDate: string, departureDate: string, over: Row = {}): Row => ({
  id, listingMapId: L, status: 'new', arrivalDate, departureDate, insertedOn: V1, updatedOn: V1,
  reservationUnit: [{ listingUnitId: U1 }], ...over,
})
// A departs 12 Dec; B is the next arrival at the same apartment.
const A = (over: Row = {}) => row(1, '2026-12-10', '2026-12-12', over)
const B = (over: Row = {}) => row(2, '2026-12-14', '2026-12-16', over)
const key = (id: number, unit = U1) => `${BASE}/r${id}/l${L}/u${unit}`
const job = (over: Partial<SyncedJob> = {}): SyncedJob => ({
  source: 'hostaway', jobId: 'job-1', turnoverKey: key(1), reservationKey: `${BASE}/r1`, propertyId: P1, state: 'unstarted',
  dueOn: '2026-12-12', checkoutUtc: '2026-12-12T08:00:00Z', nextArrivalUtc: '2026-12-14T13:00:00Z', nextArrivalTurnoverKey: key(2),
  providerUpdatedAt: '2026-11-01T08:00:00Z', observedAt: '2026-11-15T00:00:00Z', ...over,
})
const input = (reservations: unknown, jobs: (SyncedJob | ManualJob)[] = [], over: Partial<ReconcileInput> = {}): ReconcileInput => ({
  provider: { context: { companyId: COMPANY, connectionId: CONNECTION }, register, listings, reservations },
  coverage: FULL, observedAt: '2026-12-02T06:00:00Z', existing: { complete: true, jobs }, ...over,
})
function run(...args: Parameters<typeof input>) {
  const result = reconcileHostawayShadow(input(...args))
  if (!result.ok) throw new Error(result.code)
  return result
}
const of = (result: ReturnType<typeof run>, id = 1, unit = U1) => result.actions.find(a => a.turnoverKey === key(id, unit))!
const kinds = (result: ReturnType<typeof run>) => new Set(result.actions.map(a => a.kind))

describe('happy path previews', () => {
  it('creates, then is unchanged on an identical replay', () => {
    const created = of(run([A(), B()]))
    expect(created).toMatchObject({ kind: 'create', propertyId: P1, jobId: null, proposed: {
      dueOn: '2026-12-12', checkoutUtc: '2026-12-12T08:00:00.000Z', nextArrivalUtc: '2026-12-14T13:00:00.000Z', nextArrivalTurnoverKey: key(2),
    } })
    expect(of(run([A(), B()], [job()]))).toMatchObject({ kind: 'unchanged', proposed: null })
  })

  it('updates an unstarted job when a newer booking version moves the checkout', () => {
    expect(of(run([A({ departureDate: '2026-12-13', updatedOn: V2 }), B()], [job()])))
      .toMatchObject({ kind: 'update', jobId: 'job-1', proposed: { dueOn: '2026-12-13', checkoutUtc: '2026-12-13T08:00:00.000Z' } })
  })

  it('cancels an unstarted job on a complete, newer, explicit cancellation before arrival', () => {
    expect(of(run([A({ status: 'cancelled', updatedOn: V2 }), B()], [job()]))).toMatchObject({ kind: 'cancel', jobId: 'job-1', proposed: null })
  })

  it('previews each apartment of a multi-unit booking separately', () => {
    const units = { reservationUnit: [{ listingUnitId: U1 }, { listingUnitId: U2 }] }
    const result = run([A(units), B(units)])
    expect([of(result, 1, U1).kind, of(result, 1, U2).kind]).toEqual(['create', 'create'])
  })

  it('is deterministic whatever the row or job order', () => {
    const jobs = [job(), job({ jobId: 'job-9', turnoverKey: key(9), reservationKey: `${BASE}/r9` })]
    expect(run([B(), A()], [...jobs].reverse())).toEqual(run([A(), B()], jobs))
  })
})

describe('missing bookings are never cancellations', () => {
  it.each<[string, unknown[], Coverage, string]>([
    ['an empty partial page', [], { kind: 'partial' }, 'unchanged'],
    ['an empty result claimed as complete', [], FULL, 'review'],
    ['a page with only another booking', [B()], FULL, 'review'],
  ])('keeps the job for %s', (_name, rows, coverage, kind) => {
    const result = run(rows, [job()], { coverage })
    expect(of(result)).toMatchObject({ kind, proposed: null })
    expect(of(result).reasons).toContain('job_kept')
    expect(kinds(result).has('cancel')).toBe(false)
  })

  it('returns no actions at all when the provider response is invalid', () => {
    for (const bad of [null, undefined, {}, { result: [] }]) {
      expect(reconcileHostawayShadow(input(bad, [job()]))).toEqual({ ok: false, code: 'invalid_provider_input' })
    }
  })

  it('keeps the job when its own row is malformed, even beside an older cancelled copy', () => {
    expect(of(run([A({ arrivalDate: null }), B()], [job()]))).toMatchObject({ kind: 'review', reasons: ['job_kept', 'provider_row_rejected'] })
    const mixed = of(run([A({ status: 'cancelled', updatedOn: V2 }), A({ arrivalDate: 'bad', updatedOn: V2 }), B()], [job()]))
    expect(mixed.kind).toBe('review')
    expect(mixed.reasons).toContain('rejected_provider_rows')
  })

  it('never lets a dated cancellation beat a differing copy with no version', () => {
    const result = run([A({ status: 'cancelled', updatedOn: V2 }), A({ updatedOn: null }), B()], [job()])
    expect(of(result)).toMatchObject({ kind: 'review' })
    expect(result.rejected.map(r => r.reason)).toEqual(['conflicting_duplicate', 'conflicting_duplicate'])
  })

  it('keeps the job when the unit allocation disappears, for active and cancelled bookings', () => {
    for (const status of ['modified', 'cancelled']) {
      const result = run([A({ status, updatedOn: V2, reservationUnit: [] }), B()], [job()])
      expect(of(result)).toMatchObject({ kind: 'review', reasons: ['job_kept', 'unit_allocation_changed_or_missing'] })
      expect(kinds(result).has('cancel')).toBe(false)
    }
  })

  it('holds both sides of a possible unit move', () => {
    const result = run([A({ updatedOn: V2, reservationUnit: [{ listingUnitId: U2 }] }), B(), row(3, '2026-12-15', '2026-12-17', { reservationUnit: [{ listingUnitId: U2 }] })], [job()])
    expect(of(result).kind).toBe('review')
    expect(of(result, 1, U2)).toMatchObject({ kind: 'review', reasons: ['possible_unit_move'] })
  })
})

describe('explicit cancellations still need proof', () => {
  const cancelled = (over: Row = {}) => A({ status: 'cancelled', updatedOn: V2, ...over })
  it.each<[string, unknown[], Partial<SyncedJob>, Partial<ReconcileInput>, string]>([
    ['coverage is partial', [cancelled(), B()], {}, { coverage: { kind: 'partial' } }, 'coverage_incomplete'],
    ['the window misses part of the stay', [cancelled(), B()], {}, { coverage: { kind: 'complete', from: '2026-12-11', to: '2026-12-31' } }, 'outside_covered_window'],
    ['another row was rejected', [cancelled(), B(), 'garbage'], {}, {}, 'rejected_provider_rows'],
    ['the version is missing', [cancelled({ updatedOn: null }), B()], {}, {}, 'provider_version_unknown'],
    ['the version is not newer', [cancelled({ updatedOn: V1 }), B()], {}, {}, 'provider_version_conflict'],
    ['the version is older', [cancelled(), B()], { providerUpdatedAt: '2026-11-25T00:00:00Z' }, {}, 'stale_provider_version'],
    ['the fetch is older than the job', [cancelled(), B()], { observedAt: '2026-12-03T00:00:00Z' }, {}, 'stale_observation'],
    ['the arrival day has begun locally', [cancelled(), B()], {}, { observedAt: '2026-12-09T22:30:00Z' }, 'guest_may_have_arrived'],
    ['a rebooking overlaps', [cancelled(), B(), row(3, '2026-12-11', '2026-12-13')], {}, {}, 'possible_rebooking'],
    ['a pending rebooking overlaps', [cancelled(), B(), row(3, '2026-12-11', '2026-12-13', { status: 'pending' })], {}, {}, 'possible_rebooking'],
    ['an unallocated booking overlaps', [cancelled(), B(), row(3, '2026-12-11', '2026-12-13', { reservationUnit: [] })], {}, {}, 'unresolved_stay_may_be_here'],
    ['the job is at another apartment', [cancelled(), B()], { propertyId: P2 }, {}, 'cancelled_apartment_unconfirmed'],
  ])('holds for review when %s', (_name, rows, jobOver, over, reason) => {
    const action = of(run(rows, [job(jobOver)], over))
    expect(action.kind).toBe('review')
    expect(action.reasons).toContain(reason)
  })

  it('never cancels on any other status', () => {
    for (const status of ['declined', 'expired', 'inquiry', 'ownerStay', 'pending', 'awaitingPayment', 'unknown', 'canceled']) {
      expect(of(run([A({ status, updatedOn: V2 }), B()], [job()])).kind).toBe('review')
    }
  })
})

describe('uncertain turnovers are never scheduled', () => {
  const other = (over: Row = {}) => row(3, '2026-12-11', '2026-12-13', over)
  it.each<[string, unknown[], Partial<ReconcileInput>, string]>([
    ['coverage is partial', [A(), B()], { coverage: { kind: 'partial' } }, 'coverage_incomplete'],
    ['the window stops before the next arrival', [A(), B()], { coverage: { kind: 'complete', from: '2026-12-01', to: '2026-12-13' } }, 'outside_covered_window'],
    ['no next arrival is known', [A()], {}, 'next_arrival_unknown'],
    ['a row was rejected', [A(), B(), {}], {}, 'rejected_provider_rows'],
    ['the checkout hour is invalid', [A({ checkOutTime: '10am' }), B()], {}, 'checkout_not_schedulable'],
    ['the next arrival hour is invalid', [A(), B({ checkInTime: 'late' })], {}, 'next_arrival_time_unverified'],
    ['a same-day arrival is before checkout', [A(), B({ arrivalDate: '2026-12-12', checkInTime: 8 })], {}, 'next_arrival_before_checkout'],
    ['the provider version is missing', [A({ updatedOn: null }), B()], {}, 'provider_version_unknown'],
    ['stays overlap', [A(), B(), other()], {}, 'overlapping_stay'],
    ['the next stay is itself disputed', [A(), B(), row(3, '2026-12-15', '2026-12-18')], {}, 'next_arrival_unreliable'],
    ['a pending stay may come next', [A(), B(), row(3, '2026-12-12', '2026-12-13', { status: 'pending' })], {}, 'next_occupancy_needs_review'],
    ['an owner stay comes next', [A(), B(), row(3, '2026-12-12', '2026-12-13', { status: 'ownerStay' })], {}, 'next_occupancy_is_owner_stay'],
    ['a pending stay overlaps', [A(), B(), other({ status: 'pending' })], {}, 'overlapping_owner_or_unconfirmed_stay'],
    ['the booking is partly mapped', [A({ reservationUnit: [{ listingUnitId: U1 }, { listingUnitId: 9999 }] }), B()], {}, 'partially_mapped_reservation'],
    ['an unallocated stay may be here', [A(), B(), other({ reservationUnit: [] })], {}, 'unresolved_stay_may_be_here'],
    ['a retired identity of this apartment is booked', [A(), B(), other({ listingMapId: OLD, reservationUnit: [{ listingUnitId: 9001 }] })], {}, 'unresolved_stay_may_be_here'],
    ['an unmapped listing is booked', [A(), B(), other({ listingMapId: 7777 })], {}, 'unresolved_stay_may_be_here'],
    ['the checkout has passed', [A(), B()], { observedAt: '2026-12-13T06:00:00Z' }, 'checkout_in_past'],
    ['the work snapshot is incomplete', [A(), B()], { existing: { complete: false, jobs: [] } }, 'existing_work_unproven'],
  ])('holds for review when %s', (_name, rows, over, reason) => {
    const action = of(run(rows, [], over))
    expect(action).toMatchObject({ kind: 'review', proposed: null })
    expect(action.reasons).toContain(reason)
  })

  it('is not held by stays that cannot be at this apartment', () => {
    const elsewhere = other({ listingMapId: OTHER, reservationUnit: [] })
    const inquiry = other({ id: 4, status: 'inquiry' })
    expect(of(run([A(), B(), elsewhere, inquiry])).kind).toBe('create')
  })

  it('keeps unresolved bookings visible and ignores only confirmed non-bookings', () => {
    const result = run([A({ reservationUnit: [] }), B({ status: 'cancelled' })])
    expect(result.actions.map(a => a.kind)).toEqual(['review', 'ignore'])
  })
})

describe('known arrivals are never erased by missing data', () => {
  it('holds when the stored next arrival is missing, even if a later one is present', () => {
    expect(of(run([A()], [job()])).reasons).toEqual(expect.arrayContaining(['next_arrival_unknown', 'previous_next_arrival_not_observed']))
    const later = of(run([A(), row(3, '2026-12-20', '2026-12-22')], [job()]))
    expect(later).toMatchObject({ kind: 'review', proposed: null, reasons: ['previous_next_arrival_not_observed'] })
  })

  it('updates the next arrival only when the old one is explicitly cancelled', () => {
    const later = row(3, '2026-12-20', '2026-12-22')
    expect(of(run([A(), B({ status: 'cancelled', updatedOn: V2 }), later], [job()])))
      .toMatchObject({ kind: 'update', proposed: { nextArrivalTurnoverKey: key(3) } })
    expect(of(run([A(), B({ status: 'declined', updatedOn: V2 }), later], [job()])).reasons).toContain('previous_next_arrival_uncertain')
  })

  it('holds a new turnover when another known stay at the apartment is missing', () => {
    const known = job({ jobId: 'job-5', turnoverKey: key(5), reservationKey: `${BASE}/r5`, dueOn: '2026-12-13' })
    expect(of(run([A(), B()], [known]))).toMatchObject({ kind: 'review', reasons: ['known_stay_not_observed'] })
  })
})

describe('protected and conflicting work', () => {
  it('never changes started or submitted work', () => {
    for (const state of ['started', 'submitted'] as const) {
      for (const over of [{ departureDate: '2026-12-13' }, { status: 'cancelled' }, { reservationUnit: [] }]) {
        expect(of(run([A({ updatedOn: V2, ...over }), B()], [job({ state })])).kind).toBe('review')
      }
      expect(of(run([A(), B()], [job({ state })])).kind).toBe('unchanged')
    }
  })

  it('keeps manager cancellations as tombstones and reviews provider reinstatements', () => {
    expect(of(run([A({ departureDate: '2026-12-13', updatedOn: V2 }), B()], [job({ state: 'manager_cancelled' })]))).toMatchObject({ kind: 'unchanged', reasons: ['manager_cancelled_tombstone'] })
    expect(of(run([A({ updatedOn: V2 }), B()], [job({ state: 'provider_cancelled' })])).kind).toBe('review')
  })

  it('reviews a manual visit on the same apartment and day instead of duplicating or adopting it', () => {
    const manual: ManualJob = { source: 'manual', jobId: 'm-1', propertyId: P1.toUpperCase(), state: 'unstarted', dueOn: '2026-12-12' }
    expect(of(run([A(), B()], [manual]))).toMatchObject({ kind: 'review', jobId: null, reasons: ['manual_visit_collision'] })
    expect(of(run([A(), B()], [{ ...manual, state: 'manager_cancelled' }])).kind).toBe('create')
  })

  it('holds stale or contradictory updates', () => {
    const moved = { departureDate: '2026-12-13' }
    expect(of(run([A(moved), B()], [job()])).reasons).toContain('provider_version_conflict')
    expect(of(run([A(moved), B()], [job({ providerUpdatedAt: '2026-11-10T00:00:00Z' })])).reasons).toContain('stale_provider_version')
    expect(of(run([A({ ...moved, updatedOn: V2 }), B()], [job({ observedAt: '2026-12-05T00:00:00Z' })])).reasons).toContain('stale_observation')
  })
})

describe('input validation and privacy', () => {
  it('refuses jobs of another connection, duplicates and malformed snapshots', () => {
    const foreign = job({ reservationKey: `hostaway/${COMPANY}/${P1}/r1`, turnoverKey: `hostaway/${COMPANY}/${P1}/r1/l${L}/u${U1}` })
    for (const jobs of [[foreign], [job(), job({ jobId: 'job-2' })], [job({ dueOn: '2026-02-30' })], [job({ nextArrivalTurnoverKey: null })]]) {
      expect(reconcileHostawayShadow(input([A(), B()], jobs))).toEqual({ ok: false, code: 'invalid_existing' })
    }
  })

  it('refuses invalid coverage and observation times', () => {
    expect(reconcileHostawayShadow(input([], [], { coverage: { kind: 'complete', from: '2026-12-31', to: '2026-12-01' } }))).toEqual({ ok: false, code: 'invalid_coverage' })
    expect(reconcileHostawayShadow(input([], [], { observedAt: 'now' }))).toEqual({ ok: false, code: 'invalid_observed_at' })
  })

  it('does not mutate its input or copy guest fields', () => {
    const value = input([A({ guestName: 'SYNTHETIC-GUEST' }), B()], [job()])
    const before = structuredClone(value)
    expect(JSON.stringify(reconcileHostawayShadow(value))).not.toContain('SYNTHETIC-GUEST')
    expect(value).toEqual(before)
  })
})

describe('property: removing data never creates a cancellation', () => {
  it('holds for every subset of rows and every stripped field, at either coverage level', () => {
    const rows = [A({ updatedOn: V2 }), B(), row(3, '2026-12-18', '2026-12-20'), row(4, '2026-12-10', '2026-12-12', { reservationUnit: [{ listingUnitId: U2 }] })]
    const jobs = [job(), job({ jobId: 'job-2', turnoverKey: key(2), reservationKey: `${BASE}/r2`, dueOn: '2026-12-16', checkoutUtc: '2026-12-16T08:00:00Z', nextArrivalUtc: '2026-12-18T13:00:00Z', nextArrivalTurnoverKey: key(3) })]
    const inputs: Row[][] = []
    for (let mask = 0; mask < 1 << rows.length; mask++) inputs.push(rows.filter((_, i) => mask & (1 << i)))
    for (let i = 0; i < rows.length; i++) for (const field of Object.keys(rows[i])) {
      inputs.push(rows.map((r, n) => (n === i ? Object.fromEntries(Object.entries(r).filter(([k]) => k !== field)) : r)))
    }
    for (const coverage of [FULL, { kind: 'partial' } as Coverage]) for (const rowsIn of inputs) {
      const result = run(rowsIn, jobs, { coverage })
      expect(kinds(result).has('cancel')).toBe(false)
      // Every known job is always accounted for exactly once.
      for (const j of jobs) expect(result.actions.filter(a => a.jobId === j.jobId)).toHaveLength(1)
    }
  })
})
