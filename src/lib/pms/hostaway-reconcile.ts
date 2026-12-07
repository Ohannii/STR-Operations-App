// Pure shadow reconciler: Hostaway reservations + existing work -> previewed actions.
//
// No I/O, clock, logging or writes. Missing data is never evidence: an absent
// booking is never a cancellation, and an unknown next arrival is never an empty
// apartment. Anything uncertain becomes `review`, which proposes no change.
// Contract and policies: docs/HOSTAWAY_SHADOW_RECONCILER.md
import {
  hostawayId, normaliseHostawayReservations, utcToLocalDate,
  type NormaliseInput, type NormalisedStay, type PhysicalIdentity, type RejectedReservation, type TurnoverCandidate,
} from './hostaway-stays'

/** What the caller can prove about the fetch. Use `partial` whenever in doubt. */
export type Coverage =
  | { kind: 'partial' }
  /** Every page, status and listing, with unit resources, for all stays touching from..to (listing dates, inclusive). */
  | { kind: 'complete'; from: string; to: string }

export type JobState = 'unstarted' | 'started' | 'submitted' | 'manager_cancelled' | 'provider_cancelled'

export type SyncedJob = {
  source: 'hostaway'
  jobId: string
  turnoverKey: string
  reservationKey: string
  propertyId: string
  state: JobState
  dueOn: string
  checkoutUtc: string | null
  nextArrivalUtc: string | null
  nextArrivalTurnoverKey: string | null
  /** Provider version and fetch time this job last reflected. */
  providerUpdatedAt: string | null
  observedAt: string
}
export type ManualJob = { source: 'manual'; jobId: string; propertyId: string; state: JobState; dueOn: string }

/**
 * One reviewed listing of this company's connection that is deliberately outside
 * STR inspection scope (decision 7 Dec 2026: e.g. Hostaway-only villas). Supplied
 * by the caller from a reviewed register; never inferred or hard-coded here.
 */
export type OutOfScopeListing = { companyId: string; connectionId: string; listingId: string }

export type ReconcileInput = {
  provider: NormaliseInput
  coverage: Coverage
  /** UTC ISO instant at which the fetch started. */
  observedAt: string
  /** `complete` = all work including old cancellations (tombstones), not a recent-history view. */
  existing: { complete: boolean; jobs: readonly (SyncedJob | ManualJob)[] }
  /** Reviewed out-of-scope listings of THIS company and connection. Use [] when there are none. */
  outOfScope: readonly OutOfScopeListing[]
}

/** Shown instead of a next arrival when complete coverage found none. Never "vacant". */
export const NO_ARRIVAL_LABEL = 'No arrival booked within checked period'

export type Proposal = {
  dueOn: string; checkoutUtc: string
  /** Both null only when complete coverage found no next guest arrival; see `nextArrivalLabel`. */
  nextArrivalUtc: string | null; nextArrivalTurnoverKey: string | null
  nextArrivalLabel: typeof NO_ARRIVAL_LABEL | null
  /** An owner stay or block comes next: access must be reviewed before dispatch. */
  accessReviewBeforeDispatch: boolean
  providerUpdatedAt: string
}
export type ReconcileAction = {
  kind: 'create' | 'update' | 'cancel' | 'unchanged' | 'review' | 'ignore'
  reservationKey: string
  turnoverKey: string | null
  propertyId: string | null
  jobId: string | null
  reasons: string[]
  /** Only present on create and update. */
  proposed: Proposal | null
}
export type ReconcileResult =
  | { ok: true; mode: 'shadow'; actions: ReconcileAction[]; rejected: RejectedReservation[] }
  | { ok: false; code: 'invalid_provider_input' | 'invalid_coverage' | 'invalid_observed_at' | 'invalid_existing' | 'invalid_out_of_scope' }

const NOT_OCCUPYING = new Set<string>(['cancelled', 'declined', 'expired', 'inquiry'])
const STATES = new Set<string>(['unstarted', 'started', 'submitted', 'manager_cancelled', 'provider_cancelled'])
const occupies = (s: NormalisedStay) => !s.reasons.some(r => NOT_OCCUPYING.has(r))
const isDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)
  && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v)
const isInstant = (v: unknown): v is string => typeof v === 'string'
  && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(v) && !Number.isNaN(Date.parse(v))
const nullableInstant = (v: unknown) => v === null || isInstant(v)
const sameInstant = (a: string | null, b: string | null) => (a === null || b === null ? a === b : Date.parse(a) === Date.parse(b))
const closed = (j: { state: JobState }) => j.state === 'manager_cancelled' || j.state === 'provider_cancelled'
const INFORMATIONAL_FLAGS = new Set<string>(['possible_extension_verify_occupancy', 'next_occupancy_is_owner_stay'])
/** Reasons carried on create/update/unchanged: the turnover's flags plus any access-review note. */
const notes = (t: TurnoverCandidate) => (t.flags.includes('next_occupancy_is_owner_stay')
  ? [...t.flags, 'access_review_before_dispatch'] : [...t.flags])

function validJobs(jobs: unknown, base: string): jobs is readonly (SyncedJob | ManualJob)[] {
  if (!Array.isArray(jobs)) return false
  const ids = new Set<string>(), keys = new Set<string>()
  for (const j of jobs as (SyncedJob | ManualJob)[]) {
    if (!j || typeof j.jobId !== 'string' || !j.jobId || ids.has(j.jobId) || typeof j.propertyId !== 'string'
      || !j.propertyId || !STATES.has(j.state) || !isDate(j.dueOn)) return false
    ids.add(j.jobId)
    if (j.source === 'manual') continue
    // A job from another company or connection must never be compared with this feed.
    if (j.source !== 'hostaway' || typeof j.reservationKey !== 'string' || !j.reservationKey.startsWith(`${base}/r`)
      || typeof j.turnoverKey !== 'string' || !j.turnoverKey.startsWith(`${j.reservationKey}/l`) || keys.has(j.turnoverKey)
      || !nullableInstant(j.checkoutUtc) || !nullableInstant(j.nextArrivalUtc) || !nullableInstant(j.providerUpdatedAt)
      || !isInstant(j.observedAt) || (j.nextArrivalUtc !== null && !j.nextArrivalTurnoverKey)) return false
    keys.add(j.turnoverKey)
  }
  return true
}

export function reconcileHostawayShadow(input: ReconcileInput): ReconcileResult {
  const normalised = normaliseHostawayReservations(input.provider)
  if (!normalised.ok) return { ok: false, code: 'invalid_provider_input' }
  const { coverage, observedAt, existing } = input
  if (!coverage || (coverage.kind !== 'partial' && (coverage.kind !== 'complete'
    || !isDate(coverage.from) || !isDate(coverage.to) || coverage.from > coverage.to))) return { ok: false, code: 'invalid_coverage' }
  if (!isInstant(observedAt)) return { ok: false, code: 'invalid_observed_at' }
  const { companyId, connectionId } = input.provider.context
  const base = `hostaway/${companyId.toLowerCase()}/${connectionId.toLowerCase()}`
  if (!existing || typeof existing.complete !== 'boolean' || !validJobs(existing.jobs, base)) return { ok: false, code: 'invalid_existing' }
  // Out-of-scope entries must name exactly this company and connection, and never
  // a listing the identity register maps: a tenant boundary is never weakened.
  const outOfScope = new Set<string>()
  if (!Array.isArray(input.outOfScope)) return { ok: false, code: 'invalid_out_of_scope' }
  const mapped = new Set(input.provider.register.map(r => hostawayId(r.listingId)))
  for (const o of input.outOfScope as OutOfScopeListing[]) {
    const id = hostawayId(o?.listingId)
    if (!id || typeof o.companyId !== 'string' || typeof o.connectionId !== 'string'
      || o.companyId.toLowerCase() !== companyId.toLowerCase() || o.connectionId.toLowerCase() !== connectionId.toLowerCase()
      || mapped.has(id)) return { ok: false, code: 'invalid_out_of_scope' }
    outOfScope.add(id)
  }

  const { stays, turnovers, rejected } = normalised
  const synced = existing.jobs.filter((j): j is SyncedJob => j.source === 'hostaway')
  const manual = existing.jobs.filter((j): j is ManualJob => j.source === 'manual')
  const jobByKey = new Map(synced.map(j => [j.turnoverKey, j]))
  const stayByKey = new Map(stays.filter(s => s.turnoverKey).map(s => [s.turnoverKey as string, s]))
  const turnoverByKey = new Map(turnovers.map(t => [t.turnoverKey, t]))
  const observedReservations = new Set(stays.map(s => s.reservationKey))
  const rejectedReservations = new Set(rejected.filter(r => r.reservationId).map(r => `${base}/r${r.reservationId}`))
  // Work we know about whose exact stay is missing from this input.
  const unobserved = synced.filter(j => !closed(j) && !stayByKey.has(j.turnoverKey))
  const sameProperty = (a: string | null, b: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase()

  const runBlockers: string[] = []
  if (coverage.kind === 'partial') runBlockers.push('coverage_incomplete')
  if (rejected.length) runBlockers.push('rejected_provider_rows')
  const covers = (from: string, to: string) => coverage.kind === 'complete' && coverage.from <= from && to <= coverage.to

  /** Could this stay, whose apartment is unresolved, really be at the given apartment? */
  const mayBeAt = (o: NormalisedStay, propertyId: string, listingId: string) => {
    if (o.propertyId || outOfScope.has(o.listingId)) return false
    if (o.reasons.includes('unmapped_listing') || o.listingId === listingId) return true
    return input.provider.register.some((r: PhysicalIdentity) => r.listingId === o.listingId
      && (o.unitId === null || r.unitId === null || r.unitId === o.unitId) && sameProperty(r.propertyId, propertyId))
  }
  const localToday = (s: { timeZone: string | null }) => (s.timeZone ? utcToLocalDate(observedAt, s.timeZone) : null)

  const staleness = (s: NormalisedStay, job: SyncedJob): string[] => {
    const out: string[] = []
    if (Date.parse(observedAt) < Date.parse(job.observedAt)) out.push('stale_observation')
    if (s.providerUpdatedAt && job.providerUpdatedAt && Date.parse(s.providerUpdatedAt) < Date.parse(job.providerUpdatedAt)) out.push('stale_provider_version')
    return out
  }

  const candidateBlockers = (s: NormalisedStay, t: TurnoverCandidate): string[] => {
    const out = [...runBlockers]
    const next = t.nextArrival
    if (!t.schedulable) out.push('checkout_not_schedulable', ...t.scheduleBlockers)
    if (!s.providerUpdatedAt) out.push('provider_version_unknown')
    if (s.reasons.includes('partially_mapped_reservation')) out.push('partially_mapped_reservation')
    // Informational flags never hold: a possible extension (unmeasured heuristic) and an
    // owner stay/block next (decision 7 Dec: flag for access review, never suppress work).
    for (const f of t.flags) if (!INFORMATIONAL_FLAGS.has(f)) out.push(f)
    if (coverage.kind === 'complete' && !covers(s.checkout.localDate, next?.arrival.localDate ?? s.checkout.localDate)) out.push('outside_covered_window')
    // Only complete coverage can say "no arrival booked"; a partial feed says nothing.
    if (!next) { if (coverage.kind !== 'complete') out.push('next_arrival_unknown') }
    else {
      if (next.arrival.issues.length || !next.arrival.utc) out.push('next_arrival_time_unverified')
      else if (t.checkout.utc && Date.parse(next.arrival.utc) < Date.parse(t.checkout.utc)) out.push('next_arrival_before_checkout')
      const nextTurnover = turnoverByKey.get(next.turnoverKey)
      if (!nextTurnover || nextTurnover.flags.includes('overlapping_stay') || nextTurnover.reasons.includes('partially_mapped_reservation')) out.push('next_arrival_unreliable')
    }
    for (const o of stays) {
      if (o.reservationKey === s.reservationKey || !occupies(o) || o.decision === 'candidate') continue
      const touches = o.checkout.localDate > s.arrival.localDate && (!next || o.arrival.localDate <= next.arrival.localDate)
      if (!touches) continue
      if (sameProperty(o.propertyId, t.propertyId)) {
        if (o.arrival.localDate < s.checkout.localDate) out.push('overlapping_owner_or_unconfirmed_stay')
      } else if (mayBeAt(o, t.propertyId, t.listingId)) out.push('unresolved_stay_may_be_here')
    }
    if (unobserved.some(j => sameProperty(j.propertyId, t.propertyId) && j.dueOn >= s.checkout.localDate)) out.push('known_stay_not_observed')
    const today = localToday(s)
    if (today && s.checkout.localDate < today) out.push('checkout_in_past')
    return out
  }

  const actions: ReconcileAction[] = []
  const emit = (kind: ReconcileAction['kind'], s: { reservationKey: string; turnoverKey: string | null; propertyId: string | null },
    job: SyncedJob | undefined, reasons: string[], proposed: Proposal | null = null) => actions.push({
    kind, reservationKey: s.reservationKey, turnoverKey: s.turnoverKey, propertyId: s.propertyId ?? job?.propertyId ?? null,
    jobId: job?.jobId ?? null, reasons: [...new Set(reasons)].sort(), proposed,
  })

  for (const s of stays) {
    const job = s.turnoverKey ? jobByKey.get(s.turnoverKey) : undefined
    const t = s.turnoverKey ? turnoverByKey.get(s.turnoverKey) : undefined
    if (job?.state === 'manager_cancelled') { emit('unchanged', s, job, ['manager_cancelled_tombstone']); continue }
    if (outOfScope.has(s.listingId)) {
      // Visible, never silent; existing work on such a listing is a contradiction a person must see.
      if (job) emit('review', s, job, ['out_of_scope_listing', 'job_kept'])
      else emit('ignore', s, job, ['out_of_scope_listing'])
      continue
    }

    if (s.decision === 'candidate' && t) {
      const blockers = candidateBlockers(s, t)
      // Non-null only when every fact needed for a proposal exists. Without a next
      // arrival, only complete coverage permits the "no arrival booked" label.
      const next = t.nextArrival
      const proposed: Proposal | null = t.checkout.utc && s.providerUpdatedAt
        && (next ? !!next.arrival.utc : coverage.kind === 'complete') ? {
          dueOn: s.checkout.localDate, checkoutUtc: t.checkout.utc,
          nextArrivalUtc: next ? next.arrival.utc : null, nextArrivalTurnoverKey: next ? next.turnoverKey : null,
          nextArrivalLabel: next ? null : NO_ARRIVAL_LABEL,
          accessReviewBeforeDispatch: t.flags.includes('next_occupancy_is_owner_stay'),
          providerUpdatedAt: s.providerUpdatedAt,
        } : null
      if (!job) {
        if (!existing.complete) blockers.push('existing_work_unproven')
        if (unobserved.some(j => j.reservationKey === s.reservationKey)) blockers.push('possible_unit_move')
        if (manual.some(m => !closed(m) && sameProperty(m.propertyId, t.propertyId) && m.dueOn === s.checkout.localDate)) blockers.push('manual_visit_collision')
        if (blockers.length || !proposed) emit('review', s, job, blockers)
        else emit('create', s, job, notes(t), proposed)
        continue
      }
      if (job.state === 'provider_cancelled') { emit('review', s, job, ['active_after_provider_cancellation']); continue }
      const checkoutSame = !!proposed && job.dueOn === proposed.dueOn && sameInstant(job.checkoutUtc, proposed.checkoutUtc)
      const same = checkoutSame && sameProperty(job.propertyId, t.propertyId)
        && sameInstant(job.nextArrivalUtc, proposed.nextArrivalUtc) && job.nextArrivalTurnoverKey === proposed.nextArrivalTurnoverKey
      if (job.state !== 'unstarted') {
        if (same) emit('unchanged', s, job, [`${job.state}_evidence_preserved`])
        else emit('review', s, job, [...blockers, `${job.state}_evidence_preserved`, 'booking_differs_from_job'])
        continue
      }
      blockers.push(...staleness(s, job))
      if (!sameProperty(job.propertyId, t.propertyId)) blockers.push('apartment_mapping_changed')
      if (!checkoutSame && s.providerUpdatedAt && job.providerUpdatedAt
        && Date.parse(s.providerUpdatedAt) === Date.parse(job.providerUpdatedAt)) blockers.push('provider_version_conflict')
      if (job.nextArrivalTurnoverKey) {
        // Replacing a known next arrival needs explicit evidence about that booking.
        const previous = stayByKey.get(job.nextArrivalTurnoverKey)
        if (!previous) blockers.push('previous_next_arrival_not_observed')
        else if (previous.decision !== 'candidate' && previous.providerStatus !== 'cancelled') blockers.push('previous_next_arrival_uncertain')
      }
      if (blockers.length || !proposed) emit('review', s, job, blockers)
      else if (same) emit('unchanged', s, job, notes(t))
      else emit('update', s, job, notes(t), proposed)
      continue
    }

    if (!job) {
      // Confirmed non-bookings need no work; unresolved or ambiguous ones stay visible.
      const harmless = s.decision === 'excluded' && !s.reasons.includes('status_needs_review')
      emit(harmless ? 'ignore' : 'review', s, job, s.reasons)
      continue
    }
    if (job.state === 'provider_cancelled') { emit('unchanged', s, job, ['already_provider_cancelled']); continue }
    if (job.state !== 'unstarted') { emit('review', s, job, [...s.reasons, `${job.state}_evidence_preserved`]); continue }
    if (s.providerStatus !== 'cancelled') { emit('review', s, job, [...s.reasons, 'not_an_explicit_cancellation']); continue }

    const holds = [...runBlockers, ...staleness(s, job)]
    if (!sameProperty(s.propertyId, job.propertyId)) holds.push('cancelled_apartment_unconfirmed')
    if (s.reasons.includes('partially_mapped_reservation')) holds.push('partially_mapped_reservation')
    if (!s.providerUpdatedAt || !job.providerUpdatedAt) holds.push('provider_version_unknown')
    else if (Date.parse(s.providerUpdatedAt) === Date.parse(job.providerUpdatedAt)) holds.push('provider_version_conflict')
    if (coverage.kind === 'complete' && !covers(s.arrival.localDate, s.checkout.localDate)) holds.push('outside_covered_window')
    const today = localToday(s)
    if (!today) holds.push('time_zone_unknown')
    else if (s.arrival.localDate <= today) holds.push('guest_may_have_arrived')
    for (const o of stays) {
      if (o.reservationKey === s.reservationKey || !occupies(o)) continue
      if (o.arrival.localDate >= s.checkout.localDate || o.checkout.localDate <= s.arrival.localDate) continue
      if (sameProperty(o.propertyId, job.propertyId)) holds.push('possible_rebooking')
      else if (mayBeAt(o, job.propertyId, s.listingId)) holds.push('unresolved_stay_may_be_here')
    }
    if (unobserved.some(j => sameProperty(j.propertyId, job.propertyId))) holds.push('known_stay_not_observed')
    if (holds.length) emit('review', s, job, ['cancelled', ...holds])
    else emit('cancel', s, job, ['cancelled'])
  }

  // Jobs whose exact stay is missing. Absence is never a cancellation: the job is always kept.
  for (const job of synced) {
    if (stayByKey.has(job.turnoverKey)) continue
    if (closed(job)) emit('unchanged', job, job, [`${job.state}_kept`])
    else if (rejectedReservations.has(job.reservationKey)) emit('review', job, job, ['provider_row_rejected', 'job_kept'])
    else if (observedReservations.has(job.reservationKey)) emit('review', job, job, ['unit_allocation_changed_or_missing', 'job_kept'])
    else if (job.state !== 'submitted' && !runBlockers.length && covers(job.dueOn, job.dueOn)) emit('review', job, job, ['absent_from_covered_window', 'job_kept'])
    else emit('unchanged', job, job, ['not_observed', 'job_kept'])
  }

  const order = (a: ReconcileAction) => `${a.reservationKey}/${a.turnoverKey ?? ''}`
  actions.sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0))
  return { ok: true, mode: 'shadow', actions, rejected }
}
