// Pure Hostaway reservation -> normalised stay / turnover-candidate projection.
//
// Shadow mode only: this module performs no I/O, reads no clock, writes nothing
// and logs nothing. It turns an already-fetched Hostaway reservation page into
// facts plus explicit reasons. It never guesses a physical unit, time, guest or
// booking, and it never reads guest, contact or payment fields (only an explicit
// allow-list of fields is parsed). Started/submitted pack evidence is out of
// scope here: callers reconcile against live work; this function never mutates it.
//
// One provider reservation may allocate several physical units. It is expanded
// into one unit-scoped stay (and, when mapped, one turnover candidate) per unit,
// all sharing the reservation's stable reservationKey.
//
// Provider semantics (see docs/HOSTAWAY_STAYS_NORMALISER.md for open questions):
// - arrivalDate / departureDate are calendar dates at the listing.
// - checkInTime / checkOutTime hours (reservation or listing default) are read as
//   listing-local hours, converted with the listing's IANA time zone.
// - insertedOn / updatedOn are UTC timestamps ("YYYY-MM-DD HH:mm:ss").
//
// Automation gate: future code may schedule work automatically only when a
// turnover's `schedulable` is true. Everything else needs a person.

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
  | 'unit_on_single_apartment_listing' | 'identity_register_conflict'
/** Informational: another unit of the same reservation has an allocation exception. */
export type SiblingNotice = 'partially_mapped_reservation'
export type TimeFlag =
  | 'time_zone_unknown' | 'arrival_hour_unknown' | 'checkout_hour_unknown'
  | 'invalid_provider_hour' | 'ambiguous_local_time' | 'nonexistent_local_time'
export type StayReason = StatusExclusion | AllocationException | SiblingNotice | TimeFlag

/** Why one moment (arrival or checkout) cannot be placed on the clock automatically. */
export type MomentIssue = 'time_zone_unknown' | 'hour_unknown' | 'invalid_provider_hour' | 'ambiguous_local_time' | 'nonexistent_local_time'

export type StayMoment = {
  /** Calendar date at the listing, as supplied by the provider. */
  localDate: string
  /** null when unknown or when the provider supplied an invalid explicit hour (never replaced by a default). */
  localHour: number | null
  hourSource: 'reservation' | 'listing_default' | null
  /** ISO UTC instant; null unless time zone and hour are known and the local time exists. */
  utc: string | null
  /** Empty only when the moment is unambiguous and safe for automated scheduling. */
  issues: MomentIssue[]
}

export type NormalisedStay = {
  provider: 'hostaway'
  /** Stable across date and unit changes: company + connection + reservation. Shared by all units of a reservation. */
  reservationKey: string
  /** Stable physical stay identity (+ listing + unit); null while no physical unit can be identified. */
  turnoverKey: string | null
  companyId: string
  connectionId: string
  reservationId: string
  listingId: string
  unitId: string | null
  propertyId: string | null
  providerStatus: string
  decision: 'candidate' | 'excluded' | 'exception'
  /** True only for a mapped candidate whose checkout moment has no issues. */
  schedulable: boolean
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

/**
 * `possible_extension_verify_occupancy` is informational only (an unmeasured heuristic);
 * it must not drive decisions until it has been measured in shadow mode.
 */
export type TurnoverFlag =
  | 'overlapping_stay' | 'possible_extension_verify_occupancy'
  | 'next_occupancy_is_owner_stay' | 'next_occupancy_needs_review'

export type TurnoverCandidate = {
  turnoverKey: string
  reservationKey: string
  propertyId: string
  listingId: string
  unitId: string | null
  timeZone: string | null
  checkout: StayMoment
  /** Automation gate: false means a person must confirm the checkout time first. */
  schedulable: boolean
  scheduleBlockers: MomentIssue[]
  /** Next confirmed guest stay at the same apartment within the supplied page; a separate fact. */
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
function wallClock(timeZone: string, utcMs: number) {
  const parts = formatter(timeZone).formatToParts(new Date(utcMs))
  const get = (type: string) => Number(parts.find(p => p.type === type)?.value)
  return { y: get('year'), m: get('month'), d: get('day'), h: get('hour') % 24, min: get('minute'), s: get('second') }
}
function offsetMs(timeZone: string, utcMs: number): number {
  const w = wallClock(timeZone, utcMs)
  return Date.UTC(w.y, w.m - 1, w.d, w.h, w.min, w.s) - Math.floor(utcMs / 1000) * 1000
}
/** Listing-local calendar date of a UTC instant. */
export function utcToLocalDate(iso: string, timeZone: string): string {
  const w = wallClock(timeZone, Date.parse(iso))
  return `${String(w.y).padStart(4, '0')}-${String(w.m).padStart(2, '0')}-${String(w.d).padStart(2, '0')}`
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
  // Ambiguous (clocks going back): report it and show the earlier instant; it still blocks scheduling.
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
      if (!units.includes(unit)) units.push(unit) // a repeated unit ID is one physical unit
    }
  }
  return {
    index, reservationId, listingId, units: units.sort(), status: r.status, arrivalDate, departureDate,
    arrivalHour: hour(r.checkInTime), checkoutHour: hour(r.checkOutTime),
    insertedAt: utcTimestamp(r.insertedOn), updatedAt: utcTimestamp(r.updatedOn),
  }
}

const fingerprint = (p: Parsed) => JSON.stringify({ ...p, index: 0 })

/**
 * Keeps the most recently updated copy of a reservation. Differing copies are rejected when they
 * cannot be ordered: equal times, or any copy without a valid updatedOn.
 */
function dedupe(rows: Parsed[], rejected: RejectedReservation[]): Parsed[] {
  const groups = new Map<string, Parsed[]>()
  for (const row of rows) groups.set(row.reservationId, [...(groups.get(row.reservationId) ?? []), row])
  const kept: Parsed[] = []
  for (const group of groups.values()) {
    const latest = group.reduce((a, b) => ((b.updatedAt ?? '') > (a.updatedAt ?? '') ? b : a))
    const rivals = group.filter(p => (!p.updatedAt || p.updatedAt === latest.updatedAt) && fingerprint(p) !== fingerprint(latest))
    if (rivals.length) {
      for (const p of group) rejected.push({ index: p.index, reservationId: p.reservationId, reason: 'conflicting_duplicate' })
    } else kept.push(latest)
  }
  return kept
}

type RegisterEntry = PhysicalIdentity & { conflict: boolean }
type RegisterListing = { single: RegisterEntry | null; units: Map<string, RegisterEntry>; conflict: boolean }
type RegisterIndex = Map<string, RegisterListing>

function indexRegister(register: readonly PhysicalIdentity[]): RegisterIndex | null {
  const index: RegisterIndex = new Map()
  const activeByProperty = new Map<string, RegisterEntry[]>()
  for (const raw of register) {
    if (!raw || !hostawayId(raw.listingId) || (raw.unitId !== null && !hostawayId(raw.unitId))
      || typeof raw.propertyId !== 'string' || !UUID.test(raw.propertyId)
      || (raw.status !== 'active' && raw.status !== 'retired')) return null
    const entry: RegisterEntry = { ...raw, propertyId: raw.propertyId.toLowerCase(), conflict: false }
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
    if (entry.status === 'active') activeByProperty.set(entry.propertyId, [...(activeByProperty.get(entry.propertyId) ?? []), entry])
  }
  // One apartment may have only one active source identity (across all listings).
  // Retired identities are historical and may point at the same apartment.
  for (const entries of activeByProperty.values()) if (entries.length > 1) for (const e of entries) e.conflict = true
  return index
}

type Allocation = { unitId: string | null; propertyId: string | null; reason: AllocationException | null; physical: boolean }

function resolveEntry(unitId: string | null, entry: RegisterEntry): Allocation {
  if (entry.status === 'retired') return { unitId, propertyId: null, reason: 'retired_identity', physical: true }
  if (entry.conflict) return { unitId, propertyId: null, reason: 'identity_register_conflict', physical: true }
  return { unitId, propertyId: entry.propertyId, reason: null, physical: true }
}

/** One allocation per physical unit on the reservation (or one unit-less allocation). */
function allocate(row: Parsed, register: RegisterIndex): Allocation[] {
  const listing = register.get(row.listingId)
  const perUnit = (reason: AllocationException): Allocation[] => row.units.length
    ? row.units.map(unitId => ({ unitId, propertyId: null, reason, physical: true }))
    : [{ unitId: null, propertyId: null, reason, physical: false }]
  if (!listing) return perUnit('unmapped_listing')
  if (listing.conflict) return perUnit('identity_register_conflict')
  if (listing.single) {
    return row.units.length ? perUnit('unit_on_single_apartment_listing') : [resolveEntry(null, listing.single)]
  }
  if (!row.units.length) return [{ unitId: null, propertyId: null, reason: 'unallocated_multi_unit', physical: false }]
  return row.units.map(unitId => {
    const entry = listing.units.get(unitId)
    return entry ? resolveEntry(unitId, entry) : { unitId, propertyId: null, reason: 'unmapped_unit', physical: true }
  })
}

function moment(date: string, provided: Hour, listingDefault: number | null, timeZone: string | null): StayMoment {
  const issues: MomentIssue[] = []
  if (!timeZone) issues.push('time_zone_unknown')
  let localHour: number | null = null
  let hourSource: StayMoment['hourSource'] = null
  if (provided.invalid) {
    // Fail closed: an invalid explicit reservation hour is never replaced by the listing default.
    issues.push('invalid_provider_hour')
  } else if (provided.hour !== null) {
    localHour = provided.hour; hourSource = 'reservation'
  } else if (listingDefault !== null) {
    localHour = listingDefault; hourSource = 'listing_default'
  } else issues.push('hour_unknown')
  let utc: string | null = null
  if (timeZone && localHour !== null) {
    const converted = localHourToUtc(date, localHour, timeZone)
    utc = converted.utc
    if (converted.note) issues.push(converted.note)
  }
  return { localDate: date, localHour, hourSource, utc, issues }
}

function momentReasons(m: StayMoment, which: 'arrival' | 'checkout'): TimeFlag[] {
  return m.issues.map(i => (i === 'hour_unknown' ? (which === 'arrival' ? 'arrival_hour_unknown' : 'checkout_hour_unknown') : i))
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
  const stays: NormalisedStay[] = dedupe(parsed, rejected).flatMap(row => {
    const status: StatusExclusion | null = INCLUDED.has(row.status) ? null : EXCLUDED[row.status] ?? 'status_needs_review'
    const times = listingTimes.get(row.listingId)
    const timeZone = times?.timeZone ?? null
    const arrival = moment(row.arrivalDate, row.arrivalHour, times?.checkIn ?? null, timeZone)
    const checkout = moment(row.departureDate, row.checkoutHour, times?.checkOut ?? null, timeZone)
    const reservationKey = `${base}/r${row.reservationId}`
    const allocations = allocate(row, register)
    const partial = allocations.some(a => a.reason) && allocations.some(a => !a.reason)
    return allocations.map((allocation): NormalisedStay => {
      const reasons = new Set<StayReason>([...momentReasons(arrival, 'arrival'), ...momentReasons(checkout, 'checkout')])
      if (status) reasons.add(status)
      if (allocation.reason) reasons.add(allocation.reason)
      if (partial) reasons.add('partially_mapped_reservation')
      const decision = status ? 'excluded' : allocation.reason ? 'exception' : 'candidate'
      return {
        provider: 'hostaway',
        reservationKey,
        turnoverKey: allocation.physical ? `${reservationKey}/l${row.listingId}/u${allocation.unitId ?? '-'}` : null,
        companyId: context.companyId, connectionId: context.connectionId,
        reservationId: row.reservationId, listingId: row.listingId, unitId: allocation.unitId,
        propertyId: allocation.propertyId, providerStatus: row.status,
        decision,
        schedulable: decision === 'candidate' && checkout.issues.length === 0 && checkout.utc !== null,
        reasons: [...reasons].sort(),
        timeZone, arrival, checkout,
        providerInsertedAt: row.insertedAt, providerUpdatedAt: row.updatedAt,
      }
    })
  }).sort(byKey(s => `${s.reservationKey}/${s.unitId ?? ''}`))

  return { ok: true, stays, rejected: rejected.sort((a, b) => a.index - b.index), turnovers: buildTurnovers(stays) }
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V) { map.set(key, [...(map.get(key) ?? []), value]) }
const earliestFrom = (list: NormalisedStay[] | undefined, date: string) =>
  (list ?? []).filter(o => o.arrival.localDate >= date).sort(byKey(o => `${o.arrival.localDate}/${o.reservationKey}`))[0]

function buildTurnovers(stays: NormalisedStay[]): TurnoverCandidate[] {
  const guests = new Map<string, NormalisedStay[]>()
  const owners = new Map<string, NormalisedStay[]>()
  const unconfirmed = new Map<string, NormalisedStay[]>()
  for (const s of stays) {
    if (!s.propertyId) continue
    if (s.decision === 'candidate') push(guests, s.propertyId, s)
    else if (s.providerStatus === 'ownerStay') push(owners, s.propertyId, s)
    else if (s.reasons.includes('status_needs_review')) push(unconfirmed, s.propertyId, s)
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
      const beforeNext = (o: NormalisedStay | undefined) => !!o && (!next || o.arrival.localDate <= next.arrival.localDate)
      if (beforeNext(earliestFrom(owners.get(propertyId), stay.checkout.localDate))) flags.add('next_occupancy_is_owner_stay')
      // A pending/awaiting-payment stay may be the real next arrival: show it, never treat it as confirmed.
      if (beforeNext(earliestFrom(unconfirmed.get(propertyId), stay.checkout.localDate))) flags.add('next_occupancy_needs_review')
      const gapNights = next ? daysBetween(stay.checkout.localDate, next.arrival.localDate) : null
      // Informational heuristic: a same-day next stay booked (listing-local date) on or after the
      // outgoing stay's arrival may be an extension recorded as a new reservation. Needs shadow measurement.
      if (next && gapNights === 0 && next.providerInsertedAt && stay.timeZone
        && utcToLocalDate(next.providerInsertedAt, stay.timeZone) >= stay.arrival.localDate) {
        flags.add('possible_extension_verify_occupancy')
      }
      turnovers.push({
        turnoverKey: stay.turnoverKey as string, reservationKey: stay.reservationKey, propertyId,
        listingId: stay.listingId, unitId: stay.unitId, timeZone: stay.timeZone, checkout: stay.checkout,
        schedulable: stay.schedulable, scheduleBlockers: stay.checkout.issues,
        nextArrival: next ? { reservationKey: next.reservationKey, turnoverKey: next.turnoverKey as string, arrival: next.arrival } : null,
        changeover: overlapping.length ? 'overlap' : !next ? 'none_known' : gapNights === 0 ? 'same_day' : 'gap',
        gapNights, flags: [...flags].sort(), reasons: stay.reasons,
      })
    }
  }
  return turnovers.sort(byKey(t => t.turnoverKey))
}
