import { describe, expect, it } from 'vitest'
import {
  localHourToUtc, normaliseHostawayReservations,
  type NormaliseInput, type NormalisedStay, type PhysicalIdentity,
} from './hostaway-stays'

// All fixtures are synthetic: invented IDs, no real guests, bookings or credentials.
const COMPANY = '00000000-0000-4000-8000-0000000000c1'
const CONNECTION = '00000000-0000-4000-8000-0000000000a1'
const P = {
  bl91: '00000000-0000-4000-8000-000000000091',
  bv91: '00000000-0000-4000-8000-000000000191',
  bl12: '00000000-0000-4000-8000-000000000012',
  bl14: '00000000-0000-4000-8000-000000000014',
  villa: '00000000-0000-4000-8000-000000000777',
}
// Two multi-unit listings (BL and BV) that both contain a unit labelled "91".
const BL = '5001', BV = '5002', VILLA = '5003', LONDON = '5004', UNMAPPED = '5999'
const BL91 = '9101', BV91 = '9201', BL12 = '9112', BL14 = '9114', BL_RETIRED = '9100', BL_UNMAPPED_UNIT = '9199'

const register: PhysicalIdentity[] = [
  { listingId: BL, unitId: BL91, propertyId: P.bl91, status: 'active' },
  { listingId: BL, unitId: BL12, propertyId: P.bl12, status: 'active' },
  { listingId: BL, unitId: BL14, propertyId: P.bl14, status: 'active' },
  { listingId: BL, unitId: BL_RETIRED, propertyId: P.bl91, status: 'retired' },
  { listingId: BV, unitId: BV91, propertyId: P.bv91, status: 'active' },
  { listingId: VILLA, unitId: null, propertyId: P.villa, status: 'active' },
  { listingId: LONDON, unitId: null, propertyId: '00000000-0000-4000-8000-000000000444', status: 'active' },
]
const listings = [
  { listingId: BL, timeZoneName: 'Africa/Johannesburg', checkInTimeStart: 15, checkOutTime: 10 },
  { listingId: BV, timeZoneName: 'Africa/Johannesburg', checkInTimeStart: 15, checkOutTime: 10 },
  { listingId: VILLA, timeZoneName: 'Africa/Johannesburg', checkInTimeStart: 14, checkOutTime: 10 },
  { listingId: LONDON, timeZoneName: 'Europe/London', checkInTimeStart: 15, checkOutTime: 10 },
]

let nextId = 70001
function res(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: nextId++, listingMapId: Number(BL), status: 'new',
    arrivalDate: '2026-12-01', departureDate: '2026-12-05',
    checkInTime: null, checkOutTime: null,
    insertedOn: '2026-11-01 08:00:00', updatedOn: '2026-11-01 08:00:00',
    reservationUnit: [{ listingUnitId: Number(BL91) }],
    ...over,
  }
}
function run(reservations: unknown, over: Partial<NormaliseInput> = {}) {
  const result = normaliseHostawayReservations({ context: { companyId: COMPANY, connectionId: CONNECTION }, register, listings, reservations, ...over })
  if (!result.ok) throw new Error(`unexpected failure ${result.code}`)
  return result
}
const stayOf = (stays: NormalisedStay[], id: unknown) => stays.find(s => s.reservationId === String(id))!

describe('physical identity', () => {
  it('keeps BL 91 and BV 91 as different apartments and never matches by unit number', () => {
    const bl = res({ listingMapId: BL, reservationUnit: [{ listingUnitId: BL91 }] })
    const bv = res({ listingMapId: BV, reservationUnit: [{ listingUnitId: BV91 }] })
    // BL's unit id on the BV listing is not a valid BV identity: unit ids are scoped by listing.
    const crossed = res({ listingMapId: BV, reservationUnit: [{ listingUnitId: BL91 }] })
    const { stays, turnovers } = run([bl, bv, crossed])
    expect(stayOf(stays, bl.id)).toMatchObject({ propertyId: P.bl91, decision: 'candidate', listingId: BL, unitId: BL91 })
    expect(stayOf(stays, bv.id)).toMatchObject({ propertyId: P.bv91, decision: 'candidate', listingId: BV, unitId: BV91 })
    expect(stayOf(stays, crossed.id)).toMatchObject({ propertyId: null, decision: 'exception', reasons: ['unmapped_unit'] })
    expect(turnovers.map(t => t.propertyId).sort()).toEqual([P.bl91, P.bv91].sort())
  })

  it('reports retired, unmapped-unit and unmapped-listing identities as visible exceptions', () => {
    const retired = res({ reservationUnit: [{ listingUnitId: BL_RETIRED }] })
    const unknownUnit = res({ reservationUnit: [{ listingUnitId: BL_UNMAPPED_UNIT }] })
    const unknownListing = res({ listingMapId: UNMAPPED, reservationUnit: [{ listingUnitId: 1234 }] })
    const { stays, turnovers } = run([retired, unknownUnit, unknownListing])
    expect(stayOf(stays, retired.id)).toMatchObject({ decision: 'exception', propertyId: null, unitId: BL_RETIRED })
    expect(stayOf(stays, retired.id).reasons).toContain('retired_identity')
    expect(stayOf(stays, unknownUnit.id).reasons).toContain('unmapped_unit')
    expect(stayOf(stays, unknownListing.id).reasons).toContain('unmapped_listing')
    // Exceptions still carry a stable physical key for reconciliation, but never become turnover work.
    expect(stayOf(stays, retired.id).turnoverKey).toMatch(/\/l5001\/u9100$/)
    expect(turnovers).toEqual([])
  })

  it('treats a multi-unit stay without an allocated unit as an exception and never guesses a unit', () => {
    const none = res({ reservationUnit: undefined })
    const empty = res({ reservationUnit: [] })
    const { stays, turnovers } = run([none, empty])
    for (const r of [none, empty]) {
      expect(stayOf(stays, r.id)).toMatchObject({ decision: 'exception', reasons: ['unallocated_multi_unit'], unitId: null, propertyId: null, turnoverKey: null, schedulable: false })
    }
    expect(turnovers).toEqual([])
  })

  it('maps a confirmed single-apartment listing, but flags a unit appearing on it', () => {
    const plain = res({ listingMapId: VILLA, reservationUnit: null })
    const surprising = res({ listingMapId: VILLA, reservationUnit: [{ listingUnitId: 8888 }] })
    const { stays } = run([plain, surprising])
    expect(stayOf(stays, plain.id)).toMatchObject({ decision: 'candidate', propertyId: P.villa, unitId: null })
    expect(stayOf(stays, plain.id).turnoverKey).toMatch(/\/l5003\/u-$/)
    expect(stayOf(stays, surprising.id)).toMatchObject({ decision: 'exception', reasons: ['unit_on_single_apartment_listing'] })
  })

  it('refuses to map a listing whose register is contradictory', () => {
    const conflicted = [...register, { listingId: BV, unitId: null, propertyId: P.bv91, status: 'active' as const }]
    const { stays } = run([res({ listingMapId: BV, reservationUnit: [{ listingUnitId: BV91 }] })], { register: conflicted })
    expect(stays[0]).toMatchObject({ decision: 'exception', reasons: ['identity_register_conflict'], propertyId: null })
  })

  it('keeps the reservation key but changes the physical key when Hostaway reallocates the unit', () => {
    const id = nextId++
    const before = run([res({ id, reservationUnit: [{ listingUnitId: BL91 }] })]).stays[0]
    const after = run([res({ id, reservationUnit: [{ listingUnitId: BL12 }], updatedOn: '2026-11-02 08:00:00' })]).stays[0]
    expect(after.reservationKey).toBe(before.reservationKey)
    expect(after.turnoverKey).not.toBe(before.turnoverKey)
    expect([before.propertyId, after.propertyId]).toEqual([P.bl91, P.bl12])
  })
})

describe('status policy', () => {
  it('excludes cancelled, owner, inquiry, declined and expired stays with explicit reasons', () => {
    const rows = {
      cancelled: res({ status: 'cancelled' }), ownerStay: res({ status: 'ownerStay' }),
      inquiry: res({ status: 'inquiry' }), inquiryPreapproved: res({ status: 'inquiryPreapproved' }),
      declined: res({ status: 'declined' }), expired: res({ status: 'expired' }),
    }
    const { stays, turnovers } = run(Object.values(rows))
    expect(stayOf(stays, rows.cancelled.id).reasons).toEqual(['cancelled'])
    expect(stayOf(stays, rows.ownerStay.id).reasons).toEqual(['owner_stay'])
    expect(stayOf(stays, rows.inquiry.id).reasons).toEqual(['inquiry'])
    expect(stayOf(stays, rows.inquiryPreapproved.id).reasons).toEqual(['inquiry'])
    expect(stayOf(stays, rows.declined.id).reasons).toEqual(['declined'])
    expect(stayOf(stays, rows.expired.id).reasons).toEqual(['expired'])
    expect(stays.every(s => s.decision === 'excluded')).toBe(true)
    expect(turnovers).toEqual([])
  })

  it('holds ambiguous or unknown statuses for review instead of creating work', () => {
    const rows = ['pending', 'awaitingPayment', 'unknown', 'someFutureStatus'].map(status => res({ status }))
    const { stays, turnovers } = run(rows)
    for (const s of stays) expect(s).toMatchObject({ decision: 'excluded', reasons: ['status_needs_review'] })
    expect(turnovers).toEqual([])
  })

  it('accepts new and modified stays as candidates', () => {
    const { stays } = run([res({ status: 'new' }), res({ status: 'modified', arrivalDate: '2026-12-10', departureDate: '2026-12-12' })])
    expect(stays.map(s => s.decision)).toEqual(['candidate', 'candidate'])
  })

  it('does not count a cancelled stay as the next arrival, but flags an owner stay as next occupancy', () => {
    const out = res({ arrivalDate: '2026-12-01', departureDate: '2026-12-05' })
    const cancelledNext = res({ status: 'cancelled', arrivalDate: '2026-12-05', departureDate: '2026-12-08' })
    const owner = res({ status: 'ownerStay', arrivalDate: '2026-12-06', departureDate: '2026-12-08' })
    const guestNext = res({ arrivalDate: '2026-12-09', departureDate: '2026-12-11' })
    const t = run([out, cancelledNext, owner, guestNext]).turnovers.find(x => x.reservationKey.endsWith(`r${out.id}`))!
    expect(t.nextArrival?.reservationKey).toMatch(new RegExp(`r${guestNext.id}$`))
    expect(t).toMatchObject({ changeover: 'gap', gapNights: 4, flags: ['next_occupancy_is_owner_stay'] })
  })
})

describe('changeovers', () => {
  it('distinguishes same-day changeovers, gaps and the last known stay, per apartment', () => {
    const a = res({ arrivalDate: '2026-12-01', departureDate: '2026-12-05' })
    const b = res({ arrivalDate: '2026-12-05', departureDate: '2026-12-07' })
    const c = res({ arrivalDate: '2026-12-10', departureDate: '2026-12-12' })
    // Same dates at a different apartment must not pair with BL 91.
    const other = res({ listingMapId: BV, reservationUnit: [{ listingUnitId: BV91 }], arrivalDate: '2026-12-07', departureDate: '2026-12-09' })
    const { turnovers } = run([c, other, a, b])
    const by = (r: Record<string, unknown>) => turnovers.find(t => t.reservationKey.endsWith(`r${r.id}`))!
    expect(by(a)).toMatchObject({ changeover: 'same_day', gapNights: 0 })
    expect(by(a).nextArrival?.reservationKey).toMatch(new RegExp(`r${b.id}$`))
    expect(by(b)).toMatchObject({ changeover: 'gap', gapNights: 3 })
    expect(by(c)).toMatchObject({ changeover: 'none_known', nextArrival: null, gapNights: null })
    expect(by(other)).toMatchObject({ changeover: 'none_known', nextArrival: null })
    // Checkout and next arrival are separate facts with their own times.
    expect(by(a).checkout).toEqual({ localDate: '2026-12-05', localHour: 10, hourSource: 'listing_default', utc: '2026-12-05T08:00:00.000Z', issues: [] })
    expect(by(a).nextArrival?.arrival).toEqual({ localDate: '2026-12-05', localHour: 15, hourSource: 'listing_default', utc: '2026-12-05T13:00:00.000Z', issues: [] })
  })

  it('flags overlapping stays at one apartment instead of choosing one', () => {
    const a = res({ arrivalDate: '2026-12-01', departureDate: '2026-12-05' })
    const b = res({ arrivalDate: '2026-12-04', departureDate: '2026-12-06' })
    const { turnovers } = run([a, b])
    expect(turnovers.map(t => [t.changeover, t.flags])).toEqual([['overlap', ['overlapping_stay']], ['overlap', ['overlapping_stay']]])
  })

  it('flags a back-to-back stay booked mid-stay as a possible extension to verify', () => {
    const a = res({ arrivalDate: '2026-12-01', departureDate: '2026-12-05', insertedOn: '2026-10-01 09:00:00' })
    const extension = res({ arrivalDate: '2026-12-05', departureDate: '2026-12-08', insertedOn: '2026-12-03 09:00:00' })
    const planned = res({ listingMapId: BV, reservationUnit: [{ listingUnitId: BV91 }], arrivalDate: '2026-12-01', departureDate: '2026-12-05', insertedOn: '2026-10-01 09:00:00' })
    const plannedNext = res({ listingMapId: BV, reservationUnit: [{ listingUnitId: BV91 }], arrivalDate: '2026-12-05', departureDate: '2026-12-08', insertedOn: '2026-10-15 09:00:00' })
    const { turnovers } = run([a, extension, planned, plannedNext])
    const by = (r: Record<string, unknown>) => turnovers.find(t => t.reservationKey.endsWith(`r${r.id}`))!
    expect(by(a).flags).toEqual(['possible_extension_verify_occupancy'])
    expect(by(planned).flags).toEqual([])
  })
})

describe('time semantics', () => {
  it('converts Africa/Johannesburg local hours (no DST) to UTC all year', () => {
    expect(localHourToUtc('2026-01-15', 10, 'Africa/Johannesburg')).toEqual({ utc: '2026-01-15T08:00:00.000Z', note: null })
    expect(localHourToUtc('2026-07-15', 10, 'Africa/Johannesburg')).toEqual({ utc: '2026-07-15T08:00:00.000Z', note: null })
    expect(localHourToUtc('2026-12-31', 0, 'Africa/Johannesburg')).toEqual({ utc: '2026-12-30T22:00:00.000Z', note: null })
  })

  it('uses real zone rules where daylight saving applies, and reports gaps and overlaps', () => {
    expect(localHourToUtc('2026-01-15', 10, 'Europe/London').utc).toBe('2026-01-15T10:00:00.000Z')
    expect(localHourToUtc('2026-07-15', 10, 'Europe/London').utc).toBe('2026-07-15T09:00:00.000Z')
    expect(localHourToUtc('2026-03-29', 1, 'Europe/London')).toEqual({ utc: null, note: 'nonexistent_local_time' })
    expect(localHourToUtc('2026-10-25', 1, 'Europe/London')).toEqual({ utc: '2026-10-25T00:00:00.000Z', note: 'ambiguous_local_time' })
    const { stays } = run([res({ listingMapId: LONDON, reservationUnit: null, arrivalDate: '2026-03-27', departureDate: '2026-03-29', checkOutTime: 1 })])
    expect(stays[0].checkout).toMatchObject({ localHour: 1, hourSource: 'reservation', utc: null, issues: ['nonexistent_local_time'] })
    expect(stays[0].reasons).toContain('nonexistent_local_time')
  })

  it('reads provider timestamps as UTC and keeps them apart from local listing check-out hours', () => {
    // 22:30 UTC on 4 Dec is already 5 Dec in Johannesburg; it must not shift the checkout date.
    const r = res({ arrivalDate: '2026-12-01', departureDate: '2026-12-05', updatedOn: '2026-12-04 22:30:00', insertedOn: '2026-11-20 23:59:59' })
    const s = run([r]).stays[0]
    expect(s.providerUpdatedAt).toBe('2026-12-04T22:30:00Z')
    expect(s.providerInsertedAt).toBe('2026-11-20T23:59:59Z')
    expect(s.checkout).toEqual({ localDate: '2026-12-05', localHour: 10, hourSource: 'listing_default', utc: '2026-12-05T08:00:00.000Z', issues: [] })
  })

  it('prefers a reservation-specific hour over the listing default and records the source', () => {
    const s = run([res({ checkOutTime: 11, checkInTime: 16 })]).stays[0]
    expect(s.checkout).toMatchObject({ localHour: 11, hourSource: 'reservation', utc: '2026-12-05T09:00:00.000Z' })
    expect(s.arrival).toMatchObject({ localHour: 16, hourSource: 'reservation', utc: '2026-12-01T14:00:00.000Z' })
  })

  it('never guesses a time zone or hour', () => {
    const noZone = [{ listingId: BL, timeZoneName: 'Not/AZone', checkInTimeStart: 15, checkOutTime: 10 }]
    const s1 = run([res()], { listings: noZone }).stays[0]
    expect(s1.timeZone).toBeNull()
    expect(s1.checkout).toEqual({ localDate: '2026-12-05', localHour: 10, hourSource: 'listing_default', utc: null, issues: ['time_zone_unknown'] })
    expect(s1.reasons).toContain('time_zone_unknown')
    expect(s1.decision).toBe('candidate')
    expect(s1.schedulable).toBe(false)

    const noHours = [{ listingId: BL, timeZoneName: 'Africa/Johannesburg' }]
    const s2 = run([res({ checkOutTime: '10am' })], { listings: noHours }).stays[0]
    expect(s2.checkout).toEqual({ localDate: '2026-12-05', localHour: null, hourSource: null, utc: null, issues: ['invalid_provider_hour'] })
    expect(s2.reasons).toEqual(expect.arrayContaining(['arrival_hour_unknown', 'invalid_provider_hour']))
  })
})

describe('malformed and incomplete provider data', () => {
  it('refuses a response that is not a reservation array', () => {
    for (const reservations of [null, undefined, {}, { result: [] }, 'x']) {
      expect(normaliseHostawayReservations({ context: { companyId: COMPANY, connectionId: CONNECTION }, register, listings, reservations }))
        .toEqual({ ok: false, code: 'invalid_response' })
    }
  })

  it('refuses invalid context or register input', () => {
    expect(normaliseHostawayReservations({ context: { companyId: 'acme', connectionId: CONNECTION }, register, listings, reservations: [] }))
      .toEqual({ ok: false, code: 'invalid_context' })
    expect(normaliseHostawayReservations({ context: { companyId: COMPANY, connectionId: CONNECTION }, register: [{ listingId: '91', unitId: null, propertyId: 'x', status: 'active' }], listings, reservations: [] }))
      .toEqual({ ok: false, code: 'invalid_register' })
  })

  it('rejects malformed rows individually with reasons and no provider data', () => {
    const good = res()
    const rows = [
      'nope', [], { listingMapId: BL }, res({ id: -4 }), res({ listingMapId: 'abc' }), res({ status: undefined }),
      res({ arrivalDate: '2026-02-30' }), res({ departureDate: undefined }), res({ arrivalDate: '2026-12-05', departureDate: '2026-12-05' }),
      res({ reservationUnit: 'BL91' }), res({ reservationUnit: [{ unitNumber: '91' }] }), good,
    ]
    const { stays, rejected } = run(rows)
    expect(stays.map(s => s.reservationId)).toEqual([String(good.id)])
    expect(rejected.map(r => r.reason)).toEqual([
      'not_an_object', 'not_an_object', 'invalid_reservation_id', 'invalid_reservation_id', 'invalid_listing_id', 'invalid_status',
      'invalid_dates', 'invalid_dates', 'departure_not_after_arrival', 'invalid_unit_allocation', 'invalid_unit_allocation',
    ])
    for (const r of rejected) expect(Object.keys(r).sort()).toEqual(['index', 'reason', 'reservationId'])
  })

  it('keeps the latest copy of a repeated reservation and rejects equal-time conflicts', () => {
    const id = nextId++
    const older = res({ id, departureDate: '2026-12-04', updatedOn: '2026-11-01 08:00:00' })
    const newer = res({ id, departureDate: '2026-12-06', updatedOn: '2026-11-02 08:00:00' })
    expect(run([newer, older]).stays[0].checkout.localDate).toBe('2026-12-06')
    expect(run([older, newer, newer]).stays).toHaveLength(1)

    const cid = nextId++
    const x = res({ id: cid, departureDate: '2026-12-04' }), y = res({ id: cid, departureDate: '2026-12-06' })
    const conflict = run([x, y])
    expect(conflict.stays).toEqual([])
    expect(conflict.rejected.map(r => r.reason)).toEqual(['conflicting_duplicate', 'conflicting_duplicate'])
  })

  it('rejects differing copies when one has no valid version, in either order', () => {
    const id = nextId++
    const dated = res({ id, status: 'cancelled' }), undated = res({ id, updatedOn: null })
    for (const rows of [[dated, undated], [undated, dated]]) {
      const result = run(rows)
      expect(result.stays).toEqual([])
      expect(result.rejected.map(r => r.reason)).toEqual(['conflicting_duplicate', 'conflicting_duplicate'])
    }
  })

  it('never copies guest, contact or payment fields into its output', () => {
    const r = res({
      guestName: 'SYNTHETIC-GUEST-NAME', guestEmail: 'synthetic@example.invalid', phone: '+00 000 SYNTHETIC',
      totalPrice: 98765.43, doorCode: 'SYNTHETIC-CODE', comment: 'SYNTHETIC-NOTE',
    })
    const output = JSON.stringify(run([r, { ...r, id: 'bad' }]))
    for (const secret of ['SYNTHETIC-GUEST-NAME', 'synthetic@example.invalid', 'SYNTHETIC', '98765']) expect(output).not.toContain(secret)
  })
})

describe('idempotent, stable identities', () => {
  const rows = () => [
    res({ id: 81001, arrivalDate: '2026-12-01', departureDate: '2026-12-05' }),
    res({ id: 81002, arrivalDate: '2026-12-05', departureDate: '2026-12-09' }),
    res({ id: 81003, listingMapId: BV, reservationUnit: [{ listingUnitId: BV91 }] }),
    res({ id: 81004, status: 'cancelled' }),
    res({ id: 81005, reservationUnit: [] }),
    'garbage',
  ]

  it('returns identical output for repeated runs and for any input order', () => {
    const first = run(rows())
    expect(run(rows())).toEqual(first)
    const shuffled = rows().reverse()
    const again = run(shuffled)
    expect(again.stays).toEqual(first.stays)
    expect(again.turnovers).toEqual(first.turnovers)
  })

  it('keys stays by company, connection, reservation and physical unit — never by date', () => {
    const a = run([res({ id: 82001 })]).stays[0]
    const moved = run([res({ id: 82001, arrivalDate: '2027-01-10', departureDate: '2027-01-12' })]).stays[0]
    expect(moved.turnoverKey).toBe(a.turnoverKey)
    expect(a.reservationKey).toBe(`hostaway/${COMPANY}/${CONNECTION}/r82001`)
    expect(a.turnoverKey).toBe(`hostaway/${COMPANY}/${CONNECTION}/r82001/l${BL}/u${BL91}`)

    const otherConnection = '00000000-0000-4000-8000-0000000000a2'
    const b = normaliseHostawayReservations({ context: { companyId: COMPANY, connectionId: otherConnection }, register, listings, reservations: [res({ id: 82001 })] })
    expect(b.ok).toBe(true)
    expect(b.ok && b.stays[0].turnoverKey).not.toBe(a.turnoverKey)
  })

  it('keeps two different stays in the same apartment as distinct work', () => {
    const { turnovers } = run([res({ id: 83001 }), res({ id: 83002, arrivalDate: '2026-12-08', departureDate: '2026-12-10' })])
    expect(new Set(turnovers.map(t => t.turnoverKey)).size).toBe(2)
    expect(new Set(turnovers.map(t => t.propertyId))).toEqual(new Set([P.bl91]))
  })
})

describe('multi-unit reservations (lead review blocker)', () => {
  const two = (over: Record<string, unknown> = {}) => res({ reservationUnit: [{ listingUnitId: BL91 }, { listingUnitId: BL12 }], ...over })
  const staysOf = (stays: NormalisedStay[], id: unknown) => stays.filter(s => s.reservationId === String(id))

  it('expands a two-unit booking into one stay and one turnover per physical apartment', () => {
    const r = two()
    const { stays, turnovers } = run([r])
    const mine = staysOf(stays, r.id)
    expect(mine.map(s => [s.unitId, s.propertyId, s.decision, s.schedulable])).toEqual([
      [BL91, P.bl91, 'candidate', true], [BL12, P.bl12, 'candidate', true],
    ])
    expect(new Set(mine.map(s => s.reservationKey)).size).toBe(1)
    expect(mine.map(s => s.turnoverKey)).toEqual([
      `hostaway/${COMPANY}/${CONNECTION}/r${r.id}/l${BL}/u${BL91}`,
      `hostaway/${COMPANY}/${CONNECTION}/r${r.id}/l${BL}/u${BL12}`,
    ])
    expect(turnovers.map(t => t.propertyId).sort()).toEqual([P.bl12, P.bl91].sort())
    expect(new Set(turnovers.map(t => t.turnoverKey)).size).toBe(2)
  })

  it('keeps partially mapped units visible instead of discarding them', () => {
    const r = res({ reservationUnit: [{ listingUnitId: BL91 }, { listingUnitId: BL_UNMAPPED_UNIT }, { listingUnitId: BL_RETIRED }] })
    const { stays, turnovers } = run([r])
    const mine = staysOf(stays, r.id)
    expect(mine.map(s => [s.unitId, s.decision])).toEqual([
      [BL_RETIRED, 'exception'], [BL91, 'candidate'], [BL_UNMAPPED_UNIT, 'exception'],
    ])
    expect(mine.find(s => s.unitId === BL_RETIRED)!.reasons).toContain('retired_identity')
    expect(mine.find(s => s.unitId === BL_UNMAPPED_UNIT)!.reasons).toContain('unmapped_unit')
    for (const s of mine) expect(s.reasons).toContain('partially_mapped_reservation')
    expect(turnovers.map(t => t.unitId)).toEqual([BL91])
  })

  it('does not create duplicate stays when reservationUnit or the provider row repeats', () => {
    const r = res({ reservationUnit: [{ listingUnitId: BL91 }, { listingUnitId: BL12 }, { listingUnitId: BL91 }] })
    const { stays, turnovers, rejected } = run([r, { ...r }])
    expect(staysOf(stays, r.id).map(s => s.unitId)).toEqual([BL91, BL12])
    expect(turnovers).toHaveLength(2)
    expect(rejected).toEqual([])
  })

  it('tracks a unit move inside a multi-unit booking by stable physical keys', () => {
    const id = nextId++
    const before = run([two({ id })]).stays
    const after = run([res({ id, reservationUnit: [{ listingUnitId: BL91 }, { listingUnitId: BL14 }], updatedOn: '2026-11-03 08:00:00' })]).stays
    const keys = (list: NormalisedStay[]) => list.map(s => s.turnoverKey)
    expect(keys(after).filter(k => keys(before).includes(k))).toEqual([`hostaway/${COMPANY}/${CONNECTION}/r${id}/l${BL}/u${BL91}`])
    expect(keys(after)).toContain(`hostaway/${COMPANY}/${CONNECTION}/r${id}/l${BL}/u${BL14}`)
    expect(keys(after)).not.toContain(`hostaway/${COMPANY}/${CONNECTION}/r${id}/l${BL}/u${BL12}`)
    expect(new Set([...before, ...after].map(s => s.reservationKey)).size).toBe(1)
  })

  it('pairs each apartment of a multi-unit booking with its own next arrival', () => {
    const group = two({ arrivalDate: '2026-12-01', departureDate: '2026-12-05' })
    const next91 = res({ arrivalDate: '2026-12-05', departureDate: '2026-12-07' })
    const next12 = res({ reservationUnit: [{ listingUnitId: BL12 }], arrivalDate: '2026-12-08', departureDate: '2026-12-10' })
    const { turnovers } = run([group, next91, next12])
    const mine = turnovers.filter(t => t.reservationKey.endsWith(`r${group.id}`))
    const of = (unit: string) => mine.find(t => t.unitId === unit)!
    expect(of(BL91)).toMatchObject({ changeover: 'same_day', gapNights: 0 })
    expect(of(BL91).nextArrival?.reservationKey).toMatch(new RegExp(`r${next91.id}$`))
    expect(of(BL12)).toMatchObject({ changeover: 'gap', gapNights: 3 })
    expect(of(BL12).nextArrival?.reservationKey).toMatch(new RegExp(`r${next12.id}$`))
  })

  it('applies reservation status to every unit and keeps unallocated multi-unit bookings as one exception', () => {
    const cancelled = two({ status: 'cancelled' })
    const unallocated = res({ reservationUnit: [] })
    const { stays, turnovers } = run([cancelled, unallocated])
    expect(staysOf(stays, cancelled.id).map(s => [s.unitId, s.decision, s.reasons])).toEqual([
      [BL91, 'excluded', ['cancelled']], [BL12, 'excluded', ['cancelled']],
    ])
    expect(staysOf(stays, unallocated.id)).toHaveLength(1)
    expect(turnovers).toEqual([])
  })
})

describe('scheduling eligibility gate', () => {
  it('marks a fully known checkout as schedulable', () => {
    const { turnovers } = run([res()])
    expect(turnovers[0]).toMatchObject({ schedulable: true, scheduleBlockers: [] })
  })

  it('never falls back to the listing default when the explicit reservation hour is invalid', () => {
    for (const bad of ['10am', 10.5, 24, -1]) {
      const { stays, turnovers } = run([res({ checkOutTime: bad })])
      expect(stays[0].checkout).toEqual({ localDate: '2026-12-05', localHour: null, hourSource: null, utc: null, issues: ['invalid_provider_hour'] })
      expect(turnovers[0]).toMatchObject({ schedulable: false, scheduleBlockers: ['invalid_provider_hour'] })
    }
  })

  it('blocks scheduling when the time zone or checkout hour is unknown', () => {
    const noZone = run([res()], { listings: [{ listingId: BL, checkOutTime: 10, checkInTimeStart: 15 }] }).turnovers[0]
    expect(noZone).toMatchObject({ schedulable: false, scheduleBlockers: ['time_zone_unknown'] })
    const noHour = run([res()], { listings: [{ listingId: BL, timeZoneName: 'Africa/Johannesburg' }] }).turnovers[0]
    expect(noHour).toMatchObject({ schedulable: false, scheduleBlockers: ['hour_unknown'] })
  })

  it('blocks scheduling for DST-ambiguous or nonexistent checkout times', () => {
    const london = (over: Record<string, unknown>) => res({ listingMapId: LONDON, reservationUnit: null, ...over })
    const ambiguous = run([london({ arrivalDate: '2026-10-23', departureDate: '2026-10-25', checkOutTime: 1 })]).turnovers[0]
    expect(ambiguous).toMatchObject({ schedulable: false, scheduleBlockers: ['ambiguous_local_time'] })
    expect(ambiguous.checkout.utc).toBe('2026-10-25T00:00:00.000Z')
    const gap = run([london({ arrivalDate: '2026-03-27', departureDate: '2026-03-29', checkOutTime: 1 })]).turnovers[0]
    expect(gap).toMatchObject({ schedulable: false, scheduleBlockers: ['nonexistent_local_time'] })
  })

  it('only gates on the checkout: an arrival-hour problem does not block the checkout', () => {
    const t = run([res({ checkInTime: 'late' })]).turnovers[0]
    expect(t.schedulable).toBe(true)
    expect(t.reasons).toContain('invalid_provider_hour')
  })

  it('is never schedulable for excluded or exception stays', () => {
    const { stays } = run([res({ status: 'pending' }), res({ reservationUnit: [{ listingUnitId: BL_UNMAPPED_UNIT }] })])
    expect(stays.map(s => s.schedulable)).toEqual([false, false])
  })
})

describe('unconfirmed next occupancy', () => {
  it('flags a pending arrival that comes before the next confirmed arrival, without treating it as confirmed', () => {
    const out = res({ arrivalDate: '2026-12-01', departureDate: '2026-12-05' })
    const pending = res({ status: 'pending', arrivalDate: '2026-12-05', departureDate: '2026-12-07' })
    const confirmed = res({ arrivalDate: '2026-12-09', departureDate: '2026-12-11' })
    const t = run([out, pending, confirmed]).turnovers.find(x => x.reservationKey.endsWith(`r${out.id}`))!
    expect(t.nextArrival?.reservationKey).toMatch(new RegExp(`r${confirmed.id}$`))
    expect(t).toMatchObject({ changeover: 'gap', gapNights: 4, flags: ['next_occupancy_needs_review'] })
  })

  it('flags a pending-only next occupancy and keeps the checkout as work', () => {
    const out = res({ arrivalDate: '2026-12-01', departureDate: '2026-12-05' })
    const awaiting = res({ status: 'awaitingPayment', arrivalDate: '2026-12-05', departureDate: '2026-12-06' })
    const { turnovers } = run([out, awaiting])
    expect(turnovers).toHaveLength(1)
    expect(turnovers[0]).toMatchObject({ changeover: 'none_known', nextArrival: null, flags: ['next_occupancy_needs_review'] })
  })

  it('does not flag an unconfirmed stay after the next confirmed arrival or at another apartment', () => {
    const out = res({ arrivalDate: '2026-12-01', departureDate: '2026-12-05' })
    const confirmed = res({ arrivalDate: '2026-12-06', departureDate: '2026-12-08' })
    const laterPending = res({ status: 'pending', arrivalDate: '2026-12-10', departureDate: '2026-12-12' })
    const elsewhere = res({ status: 'pending', listingMapId: BV, reservationUnit: [{ listingUnitId: BV91 }], arrivalDate: '2026-12-05', departureDate: '2026-12-06' })
    const t = run([out, confirmed, laterPending, elsewhere]).turnovers.find(x => x.reservationKey.endsWith(`r${out.id}`))!
    expect(t.flags).toEqual([])
  })
})

describe('register: one active identity per apartment', () => {
  it('fails closed when two active identities map to the same apartment, across listings', () => {
    const clash = [...register, { listingId: BV, unitId: '9202', propertyId: P.bl91, status: 'active' as const }]
    const a = res({ reservationUnit: [{ listingUnitId: BL91 }] })
    const b = res({ listingMapId: BV, reservationUnit: [{ listingUnitId: '9202' }] })
    const ok = res({ reservationUnit: [{ listingUnitId: BL12 }] })
    const { stays, turnovers } = run([a, b, ok], { register: clash })
    expect(stayOf(stays, a.id)).toMatchObject({ decision: 'exception', propertyId: null, reasons: ['identity_register_conflict'] })
    expect(stayOf(stays, b.id)).toMatchObject({ decision: 'exception', propertyId: null, reasons: ['identity_register_conflict'] })
    expect(turnovers.map(t => t.propertyId)).toEqual([P.bl12])
  })

  it('also catches a case-variant of the same property UUID', () => {
    const clash = [...register, { listingId: BV, unitId: '9202', propertyId: P.bl91.toUpperCase(), status: 'active' as const }]
    expect(run([res()], { register: clash }).stays[0].reasons).toEqual(['identity_register_conflict'])
  })

  it('allows retired historical identities to point at the same apartment as its active identity', () => {
    // The fixture register already has BL_RETIRED (retired) and BL91 (active) on the same apartment.
    expect(run([res()]).stays[0]).toMatchObject({ decision: 'candidate', propertyId: P.bl91 })
  })
})

describe('extension heuristic (informational)', () => {
  it('compares the booking date in listing-local time, not UTC', () => {
    // 23:30 UTC on 30 Nov is 01:30 on 1 Dec in Johannesburg, the outgoing stay's arrival day.
    const a = res({ arrivalDate: '2026-12-01', departureDate: '2026-12-05', insertedOn: '2026-10-01 09:00:00' })
    const next = res({ arrivalDate: '2026-12-05', departureDate: '2026-12-08', insertedOn: '2026-11-30 23:30:00' })
    const t = run([a, next]).turnovers.find(x => x.reservationKey.endsWith(`r${a.id}`))!
    expect(t.flags).toEqual(['possible_extension_verify_occupancy'])
    expect(t.schedulable).toBe(true) // informational only; it never blocks or decides
  })

  it('does not raise the heuristic when the listing time zone is unknown', () => {
    const a = res({ arrivalDate: '2026-12-01', departureDate: '2026-12-05' })
    const next = res({ arrivalDate: '2026-12-05', departureDate: '2026-12-08', insertedOn: '2026-12-03 09:00:00' })
    const t = run([a, next], { listings: [] }).turnovers.find(x => x.reservationKey.endsWith(`r${a.id}`))!
    expect(t.flags).toEqual([])
  })
})
