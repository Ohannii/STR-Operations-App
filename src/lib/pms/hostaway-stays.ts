// Pure Hostaway reservation -> normalised stay / turnover-candidate projection.
//
// Shadow mode only: this module performs no I/O, reads no clock, writes nothing
// and logs nothing. It turns an already-fetched Hostaway reservation page into
// facts plus explicit reasons. It never guesses a physical unit, time, guest or
// booking, and it never reads guest, contact or payment fields (only an explicit
// allow-list of fields is parsed). Started/submitted pack evidence is out of
// scope here: callers reconcile against live work; this function never mutates it.
//
// Provider semantics (see docs/HOSTAWAY_STAYS_NORMALISER.md for open questions):
// - arrivalDate / departureDate are calendar dates at the listing.
// - checkInTime / checkOutTime hours (reservation or listing default) are read as
//   listing-local hours, converted with the listing's IANA time zone.
// - insertedOn / updatedOn are UTC timestamps ("YYYY-MM-DD HH:mm:ss").

export type HostawayContext = { companyId: string; connectionId: string }

/** One reviewed physical identity from the company's mapping register. */
export type PhysicalIdentity = {
  listingId: string
  /** null = the listing was explicitly confirmed as exactly one physical apartment. */
  unitId: string | null
  propertyId: string
  status: 'active' | 'retired'
}

/** Raw listing fields as returned by Hostaway; validated here. */
export type ListingTimeInfo = {
  listingId: string
  timeZoneName?: unknown
  checkInTimeStart?: unknown
  checkOutTime?: unknown
}

export type StatusExclusion = 'cancelled' | 'owner_stay' | 'inquiry' | 'declined' | 'expired' | 'status_needs_review'
export type AllocationException =
  | 'unmapped_listing' | 'unmapped_unit' | 'retired_identity' | 'unallocated_multi_unit'
  | 'multiple_units_allocated' | 'unit_on_single_apartment_listing' | 'identity_register_conflict'
export type TimeFlag =
  | 'time_zone_unknown' | 'arrival_hour_unknown' | 'checkout_hour_unknown'
  | 'invalid_provider_hour' | 'ambiguous_local_time' | 'nonexistent_local_time'
export type StayReason = StatusExclusion | AllocationException | TimeFlag

export type StayMoment = {
  /** Calendar date at the listing, as supplied by the provider. */
  localDate: string
  localHour: number | null
  hourSource: 'reservation' | 'listing_default' | null
  /** ISO UTC instant; null unless time zone and hour are known and the local time exists. */
  utc: string | null
}

export type NormalisedStay = {
  provider: 'hostaway'
  /** Stable across date and unit changes: company + connection + reservation. */
  reservationKey: string
  /** Stable physical stay identity; null while no physical unit can be identified. */
  turnoverKey: string | null
  companyId: string
  connectionId: string
  reservationId: string
  listingId: string
  unitId: string | null
  propertyId: string | null
  providerStatus: string
  decision: 'candidate' | 'excluded' | 'exception'
  reasons: StayReason[]
  timeZone: string | null
  arrival: StayMoment
  checkout: StayMoment
  providerInsertedAt: string | null
  providerUpdatedAt: string | null
}

export type RejectionReason =
  | 'not_an_object' | 'invalid_reservation_id' | 'invalid_listing_id' | 'invalid_status'
  | 'invalid_dates' | 'departure_not_after_arrival' | 'invalid_unit_allocation' | 'conflicting_duplicate'

/** A provider row that could not be normalised. Carries no provider data. */
export type RejectedReservation = { index: number; reservationId: string | null; reason: RejectionReason }

export type TurnoverFlag = 'overlapping_stay' | 'possible_extension_verify_occupancy' | 'next_occupancy_is_owner_stay'

export type TurnoverCandidate = {
  turnoverKey: string
  reservationKey: string
  propertyId: string
  listingId: string
  unitId: string | null
  timeZone: string | null
  checkout: StayMoment
  /** Next incoming guest stay at the same apartment within the supplied page; a separate fact. */
  nextArrival: { reservationKey: string; turnoverKey: string; arrival: StayMoment } | null
  changeover: 'same_day' | 'gap' | 'overlap' | 'none_known'
  gapNights: number | null
  flags: TurnoverFlag[]
  reasons: StayReason[]
}

export type NormaliseResult =
  | { ok: true; stays: NormalisedStay[]; rejected: RejectedReservation[]; turnovers: TurnoverCandidate[] }
  | { ok: false; code: 'invalid_context' | 'invalid_register' | 'invalid_response' }

export type NormaliseInput = {
  context: HostawayContext
  register: readonly PhysicalIdentity[]
  listings: readonly ListingTimeInfo[]
  /** The `result` array of a Hostaway reservations response (or its concatenated pages). */
  reservations: unknown
}

const MAX_ROWS = 10_000
const INCLUDED = new Set(['new', 'modified'])
const EXCLUDED: Record<string, StatusExclusion> = {
  cancelled: 'cancelled', ownerStay: 'owner_stay', declined: 'declined', expired: 'expired',
  inquiry: 'inquiry', inquiryPreapproved: 'inquiry', inquiryDenied: 'inquiry',
  inquiryTimedout: 'inquiry', inquiryNotPossible: 'inquiry',
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function hostawayId(value: unknown): string | null {
  if (typeof value === 'number' && (!Number.isSafeInteger(value) || value <= 0)) return null
  const text = typeof value === 'string' || typeof value === 'number' ? String(value) : ''
  return /^[1-9]\d{0,17}$/.test(text) ? text : null
}

function calendarDate(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const [y, m, d] = value.split('-').map(Number)
  const t = new Date(Date.UTC(y, m - 1, d))
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? value : null
}

function utcTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(value)
  if (!m || !calendarDate(m[1]) || Number(m[2]) > 23 || Number(m[3]) > 59 || Number(m[4]) > 59) return null
  return `${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`
}

type Hour = { hour: number | null; invalid: boolean }
function hour(value: unknown): Hour {
  if (value === null || value === undefined) return { hour: null, invalid: false }
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 23
    ? { hour: value, invalid: false } : { hour: null, invalid: true }
}

const formatters = new Map<string, Intl.DateTimeFormat>()
function ianaTimeZone(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.length > 100) return null
  try { formatter(value); return value } catch { return null }
}
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    })
    formatters.set(timeZone, f)
  }
  return f
}
function offsetMs(timeZone: string, utcMs: number): number {
  const parts = formatter(timeZone).formatToParts(new Date(utcMs))
  const get = (type: string) => Number(parts.find(p => p.type === type)?.value)
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'))
  return asUtc - Math.floor(utcMs / 1000) * 1000
}

/** Converts a listing-local wall-clock hour to UTC, reporting DST gaps and overlaps. */
export function localHourToUtc(date: string, localHour: number, timeZone: string):
  { utc: string | null; note: 'ambiguous_local_time' | 'nonexistent_local_time' | null } {
  const [y, m, d] = date.split('-').map(Number)
  const wall = Date.UTC(y, m - 1, d, localHour)
  const found = new Set<number>()
  for (const probe of [wall - 86_400_000, wall, wall + 86_400_000]) {
    const t = wall - offsetMs(timeZone, probe)
    if (t + offsetMs(timeZone, t) === wall) found.add(t)
  }
  const sorted = [...found].sort((a, b) => a - b)
  if (sorted.length === 0) return { utc: null, note: 'nonexistent_local_time' }
  // Ambiguous (clocks going back): report it and use the earlier instant.
  return { utc: new Date(sorted[0]).toISOString(), note: sorted.length > 1 ? 'ambiguous_local_time' : null }
}

type Parsed = {
  index: number; reservationId: string; listingId: string; units: string[]; status: string
  arrivalDate: string; departureDate: string; arrivalHour: Hour; checkoutHour: Hour
  insertedAt: string | null; updatedAt: string | null
}

function parseRow(row: unknown, index: number): Parsed | RejectedReservation {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return { index, reservationId: null, reason: 'not_an_object' }
  const r = row as Record<string, unknown>
  const reservationId = hostawayId(r.id)
  if (!reservationId) return { index, reservationId: null, reason: 'invalid_reservation_id' }
  const reject = (reason: RejectionReason): RejectedReservation => ({ index, reservationId, reason })
  const listingId = hostawayId(r.listingMapId)
  if (!listingId) return reject('invalid_listing_id')
  if (typeof r.status !== 'string' || !/^[A-Za-z]{1,40}$/.test(r.status)) return reject('invalid_status')
  const arrivalDate = calendarDate(r.arrivalDate), departureDate = calendarDate(r.departureDate)
  if (!arrivalDate || !departureDate) return reject('invalid_dates')
  if (departureDate <= arrivalDate) return reject('departure_not_after_arrival')
  const units: string[] = []
  if (r.reservationUnit !== undefined && r.reservationUnit !== null) {
    if (!Array.isArray(r.reservationUnit)) return reject('invalid_unit_allocation')
    for (const item of r.reservationUnit) {
      const unit = item && typeof item === 'object' ? hostawayId((item as Record<string, unknown>).listingUnitId) : null
      if (!unit) return reject('invalid_unit_allocation')
      if (!units.includes(unit)) units.push(unit)
    }
  }
  return {
    index, reservationId, listingId, units: units.sort(), status: r.status, arrivalDate, departureDate,
    arrivalHour: hour(r.checkInTime), checkoutHour: hour(r.checkOutTime),
    insertedAt: utcTimestamp(r.insertedOn), updatedAt: utcTimestamp(r.updatedOn),
  }
}

const fingerprint = (p: Parsed) => JSON.stringify({ ...p, index: 0 })

/** Keeps the most recently updated copy of a reservation; equal-time conflicting copies are rejected. */
function dedupe(rows: Parsed[], rejected: RejectedReservation[]): Parsed[] {
  const groups = new Map<string, Parsed[]>()
  for (const row of rows) groups.set(row.reservationId, [...(groups.get(row.reservationId) ?? []), row])
  const kept: Parsed[] = []
  for (const group of groups.values()) {
    const latest = group.reduce((a, b) => ((b.updatedAt ?? '') > (a.updatedAt ?? '') ? b : a))
    const rivals = group.filter(p => (p.updatedAt ?? '') === (latest.updatedAt ?? '') && fingerprint(p) !== fingerprint(latest))
    if (rivals.length) {
      for (const p of group) rejected.push({ index: p.index, reservationId: p.reservationId, reason: 'conflicting_duplicate' })
    } else kept.push(latest)
  }
  return kept
}

type RegisterIndex = Map<string, { single: PhysicalIdentity | null; units: Map<string, PhysicalIdentity>; conflict: boolean }>

function indexRegister(register: readonly PhysicalIdentity[]): RegisterIndex | null {
  const index: RegisterIndex = new Map()
  for (const entry of register) {
    if (!entry || !hostawayId(entry.listingId) || (entry.unitId !== null && !hostawayId(entry.unitId))
      || typeof entry.propertyId !== 'string' || !UUID.test(entry.propertyId)
      || (entry.status !== 'active' && entry.status !== 'retired')) return null
    const listing = index.get(entry.listingId) ?? { single: null, units: new Map(), conflict: false }
    if (entry.unitId === null) {
      if (listing.single) listing.conflict = true
      listing.single = entry
    } else {
      if (listing.units.has(entry.unitId)) listing.conflict = true
      listing.units.set(entry.unitId, entry)
    }
    if (listing.single && listing.units.size) listing.conflict = true
    index.set(entry.listingId, listing)
  }
  return index
}

type Allocation = { unitId: string | null; propertyId: string | null; reason: AllocationException | null; physical: boolean }

function allocate(row: Parsed, register: RegisterIndex): Allocation {
  const unitId = row.units.length === 1 ? row.units[0] : null
  const listing = register.get(row.listingId)
  if (!listing) return { unitId, propertyId: null, reason: 'unmapped_listing', physical: row.units.length === 1 }
  if (listing.conflict) return { unitId, propertyId: null, reason: 'identity_register_conflict', physical: row.units.length === 1 }
  if (row.units.length > 1) return { unitId: null, propertyId: null, reason: 'multiple_units_allocated', physical: false }
  if (listing.single) {
    if (unitId) return { unitId, propertyId: null, reason: 'unit_on_single_apartment_listing', physical: true }
    return listing.single.status === 'retired'
      ? { unitId: null, propertyId: null, reason: 'retired_identity', physical: true }
      : { unitId: null, propertyId: listing.single.propertyId, reason: null, physical: true }
  }
  if (!unitId) return { unitId: null, propertyId: null, reason: 'unallocated_multi_unit', physical: false }
  const entry = listing.units.get(unitId)
  if (!entry) return { unitId, propertyId: null, reason: 'unmapped_unit', physical: true }
  if (entry.status === 'retired') return { unitId, propertyId: null, reason: 'retired_identity', physical: true }
  return { unitId, propertyId: entry.propertyId, reason: null, physical: true }
}

function moment(date: string, provided: Hour, listingDefault: number | null, timeZone: string | null,
  missing: TimeFlag, reasons: Set<StayReason>): StayMoment {
  if (provided.invalid) reasons.add('invalid_provider_hour')
  const localHour = provided.hour ?? listingDefault
  const hourSource = provided.hour !== null ? 'reservation' : listingDefault !== null ? 'listing_default' : null
  if (localHour === null) reasons.add(missing)
  let utc: string | null = null
  if (timeZone && localHour !== null) {
    const converted = localHourToUtc(date, localHour, timeZone)
    utc = converted.utc
    if (converted.note) reasons.add(converted.note)
  }
  return { localDate: date, localHour, hourSource, utc }
}

const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000)
const byKey = <T>(key: (t: T) => string) => (a: T, b: T) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0)

export function normaliseHostawayReservations(input: NormaliseInput): NormaliseResult {
  const { context } = input
  if (!context || !UUID.test(context.companyId ?? '') || !UUID.test(context.connectionId ?? '')) return { ok: false, code: 'invalid_context' }
  const register = Array.isArray(input.register) ? indexRegister(input.register) : null
  if (!register) return { ok: false, code: 'invalid_register' }
  if (!Array.isArray(input.reservations) || input.reservations.length > MAX_ROWS) return { ok: false, code: 'invalid_response' }

  const listingTimes = new Map<string, { timeZone: string | null; checkIn: number | null; checkOut: number | null }>()
  for (const l of input.listings ?? []) {
    const id = hostawayId(l?.listingId)
    if (id) listingTimes.set(id, { timeZone: ianaTimeZone(l.timeZoneName), checkIn: hour(l.checkInTimeStart).hour, checkOut: hour(l.checkOutTime).hour })
  }

  const rejected: RejectedReservation[] = []
  const parsed: Parsed[] = []
  input.reservations.forEach((row: unknown, i: number) => {
    const result = parseRow(row, i)
    if ('reason' in result) rejected.push(result)
    else parsed.push(result)
  })

  const base = `hostaway/${context.companyId.toLowerCase()}/${context.connectionId.toLowerCase()}`
  const stays: NormalisedStay[] = dedupe(parsed, rejected).map(row => {
    const reasons = new Set<StayReason>()
    const status: StatusExclusion | null = INCLUDED.has(row.status) ? null : EXCLUDED[row.status] ?? 'status_needs_review'
    if (status) reasons.add(status)
    const allocation = allocate(row, register)
    if (allocation.reason) reasons.add(allocation.reason)
    const times = listingTimes.get(row.listingId)
    const timeZone = times?.timeZone ?? null
    if (!timeZone) reasons.add('time_zone_unknown')
    const arrival = moment(row.arrivalDate, row.arrivalHour, times?.checkIn ?? null, timeZone, 'arrival_hour_unknown', reasons)
    const checkout = moment(row.departureDate, row.checkoutHour, times?.checkOut ?? null, timeZone, 'checkout_hour_unknown', reasons)
    const reservationKey = `${base}/r${row.reservationId}`
    const stay: NormalisedStay = {
      provider: 'hostaway',
      reservationKey,
      turnoverKey: allocation.physical ? `${reservationKey}/l${row.listingId}/u${allocation.unitId ?? '-'}` : null,
      companyId: context.companyId, connectionId: context.connectionId,
      reservationId: row.reservationId, listingId: row.listingId, unitId: allocation.unitId,
      propertyId: allocation.propertyId, providerStatus: row.status,
      decision: status ? 'excluded' : allocation.reason ? 'exception' : 'candidate',
      reasons: [...reasons].sort(),
      timeZone, arrival, checkout,
      providerInsertedAt: row.insertedAt, providerUpdatedAt: row.updatedAt,
    }
    return stay
  }).sort(byKey(s => s.reservationKey))

  return { ok: true, stays, rejected: rejected.sort((a, b) => a.index - b.index), turnovers: buildTurnovers(stays) }
}

function buildTurnovers(stays: NormalisedStay[]): TurnoverCandidate[] {
  const guests = new Map<string, NormalisedStay[]>()
  const owners = new Map<string, NormalisedStay[]>()
  for (const s of stays) {
    if (!s.propertyId) continue
    if (s.decision === 'candidate') guests.set(s.propertyId, [...(guests.get(s.propertyId) ?? []), s])
    else if (s.providerStatus === 'ownerStay') owners.set(s.propertyId, [...(owners.get(s.propertyId) ?? []), s])
  }
  const turnovers: TurnoverCandidate[] = []
  for (const [propertyId, list] of guests) {
    const ordered = [...list].sort(byKey(s => `${s.arrival.localDate}/${s.reservationKey}`))
    for (const stay of ordered) {
      const flags = new Set<TurnoverFlag>()
      const others = ordered.filter(o => o !== stay)
      const overlapping = others.filter(o => o.arrival.localDate < stay.checkout.localDate && stay.arrival.localDate < o.checkout.localDate)
      if (overlapping.length) flags.add('overlapping_stay')
      const next = others.find(o => o.arrival.localDate >= stay.checkout.localDate) ?? null
      const owner = (owners.get(propertyId) ?? [])
        .filter(o => o.arrival.localDate >= stay.checkout.localDate)
        .sort(byKey(o => o.arrival.localDate))[0]
      if (owner && (!next || owner.arrival.localDate <= next.arrival.localDate)) flags.add('next_occupancy_is_owner_stay')
      const gapNights = next ? daysBetween(stay.checkout.localDate, next.arrival.localDate) : null
      // Booked while the outgoing guest was already in-house and starting on their checkout day:
      // may be an extension recorded as a new reservation. A flag for people, not a decision.
      if (next && gapNights === 0 && next.providerInsertedAt && next.providerInsertedAt.slice(0, 10) >= stay.arrival.localDate) {
        flags.add('possible_extension_verify_occupancy')
      }
      turnovers.push({
        turnoverKey: stay.turnoverKey as string, reservationKey: stay.reservationKey, propertyId,
        listingId: stay.listingId, unitId: stay.unitId, timeZone: stay.timeZone, checkout: stay.checkout,
        nextArrival: next ? { reservationKey: next.reservationKey, turnoverKey: next.turnoverKey as string, arrival: next.arrival } : null,
        changeover: overlapping.length ? 'overlap' : !next ? 'none_known' : gapNights === 0 ? 'same_day' : 'gap',
        gapNights, flags: [...flags].sort(), reasons: stay.reasons,
      })
    }
  }
  return turnovers.sort(byKey(t => t.turnoverKey))
}
