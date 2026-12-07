/**
 * RECOVERY KEEPS CAPTIONS (field incident, 30 Nov 2026; rev 2 after the
 * lead's review of PR #80).
 *
 * A pack's photos were all rescued through the per-photo "recover" button
 * (recover_prearrival_photo_intent). That server path completes an intent
 * from Storage alone: it takes nothing from the device, so every caption the
 * inspector had typed on the capture screen was left behind and the pack was
 * submitted with blank captions.
 *
 * This module is the PURE core (effects injected, so every rule is
 * behaviour-tested) of:
 *
 *   1. DEVICE CAPTIONS FROM BOTH SOURCES. A capture caption can live in two
 *      places on the phone: the photo-queue IndexedDB record
 *      (`QueuedPhotoRecord.note`, the durable home) and the localStorage
 *      capture SHADOW (`pack-capture-note:v2:`), which the queue clears once
 *      the IndexedDB copy is proven. Both are read, READ-ONLY: nothing here
 *      writes, drains, deletes or changes the state of a queue record.
 *
 *   2. OWNERSHIP BEFORE CONTENT (shared phones). A record is usable only when
 *      it belongs to this pack and photo AND its user, company and apartment
 *      equal the signed-in user's AND the server's known uploader of that
 *      photo is that same user. Anything else is never shown, used, cleared,
 *      offered for discard or allowed to block a submission: the viewer only
 *      learns, generically, that another sign-in left information here.
 *      An unknown uploader is not a match (fail closed).
 *
 *   3. DISAGREEMENT FAILS CLOSED. When the two sources hold different text
 *      for the same photo, neither is applied automatically and neither is
 *      removed; the owner sees both and chooses.
 *
 *   4. RECOVER ALL. One action for every unattached photo with bounded
 *      concurrency, a per-call UI deadline, per-photo outcomes and idempotent
 *      retries. A caption is saved compare-and-set against the blank caption
 *      recovery creates, so no run — early, late or repeated — can overwrite
 *      a caption the server already holds.
 *
 *   5. SUBMIT GUARD. On a draft report, any verified device caption that
 *      differs from the report caption (or any unresolved disagreement)
 *      blocks submission until the owner explicitly decides. The check is
 *      re-read from device storage at the submit tap. It is browser-side
 *      evidence only and proves nothing on the server.
 *
 * Text is never discarded to resolve doubt.
 */

import { canonicalCaption, captionTooLong } from './caption-canonical'
import {
  readNoteShadow,
  readNoteShadows,
  shadowKey,
  type NoteShadow,
  type ShadowStorage,
} from './capture-note-shadow'
import { defaultKV, removeIfUnchanged, type KV, type SubmittedRecoveryItem } from './caption-drafts'

// ----------------------------------------------------------------
// 1. Device captions: sources, ownership and merge.
// ----------------------------------------------------------------

/** Who is looking: the signed-in user, their company, the apartment, the pack. */
export type RecoveryScope = {
  packId: string
  userId: string
  companyId: string
  propertyId: string
}

/** photoId -> the server's uploader for that photo (photos.uploaded_by or
 *  the upload intent's created_by). Missing / null = unknown = no match. */
export type UploaderMap = Readonly<Record<string, string | null | undefined>>

/**
 * The caption-relevant fields of one photo-queue record. A projection, so no
 * image Blob is carried around (see queuedCaptionOf).
 */
export type QueuedCaption = {
  id: string
  packId: string
  userId: string
  companyId: string
  propertyId: string
  note: string | null
  noteEditedAt: number
  noteEditId: string | null
  discardRequested: boolean
}

/** Project a full queue record onto its caption fields (drops the Blobs). */
export function queuedCaptionOf(rec: {
  id: string
  packId: string
  userId: string
  companyId: string
  propertyId: string
  note: string | null
  noteEditedAt?: number | null
  noteEditId?: string | null
  discardRequested?: boolean
}): QueuedCaption {
  return {
    id: rec.id,
    packId: rec.packId,
    userId: rec.userId,
    companyId: rec.companyId,
    propertyId: rec.propertyId,
    note: rec.note ?? null,
    noteEditedAt: rec.noteEditedAt ?? 0,
    noteEditId: rec.noteEditId ?? null,
    discardRequested: rec.discardRequested === true,
  }
}

export type CaptionOrigin = 'shadow' | 'queue'

/** One verified copy of a caption on this device. */
export type CaptionCandidate = {
  origin: CaptionOrigin
  /** Canonical text ('' = deliberately blank). */
  text: string
  editId: string | null
  v: number
}

/**
 * The signed-in user's OWN caption for one photo on this device (verified).
 *   - 'agreed': every verified copy holds the same text (`text`);
 *   - 'conflict': the copies disagree. `text` is unused (''); nothing is
 *     applied or removed until the owner chooses one of `candidates`.
 */
export type DeviceCaption = {
  photoId: string
  state: 'agreed' | 'conflict'
  text: string
  candidates: CaptionCandidate[]
  /** The shadow edit that may be cleared (agreed state only), else null. */
  shadowEditId: string | null
  /** Stable identity of exactly these copies (for an owner's decision). */
  identity: string
}

export type DeviceScan = {
  /** Verified captions, by photo. The ONLY content ever exposed. */
  captions: Map<string, DeviceCaption>
  /** Photos for which this device holds records that are NOT verified as the
   *  viewer's own. Ids only — never their content. */
  otherSignIn: Set<string>
  /** False when the photo-queue store could not be read: absence of a
   *  caption is then NOT proven. */
  queueReadable: boolean
}

type SourceOwner = { userId: string; companyId: string; propertyId: string }

/** Ownership rule (shared phones): same user, company, apartment, and the
 *  server's known uploader of the photo is that same signed-in user. */
export function ownedByViewer(
  src: SourceOwner,
  scope: RecoveryScope,
  uploaderId: string | null | undefined,
): boolean {
  return (
    src.userId === scope.userId &&
    src.companyId === scope.companyId &&
    src.propertyId === scope.propertyId &&
    typeof uploaderId === 'string' &&
    uploaderId.length > 0 &&
    uploaderId === scope.userId
  )
}

function identityOf(cands: readonly CaptionCandidate[]): string {
  return cands
    .map((c) => `${c.origin}:${c.editId ?? '-'}:${c.v}`)
    .sort()
    .join('|')
}

/**
 * PURE merge of both sources for a pack. `shadows` must already be
 * key-validated (readShadowsForPack). Queue records of other packs, records
 * the inspector asked to discard, and anything not owned by the viewer are
 * never exposed.
 */
export function scanDeviceCaptions(
  scope: RecoveryScope,
  uploaderById: UploaderMap,
  shadows: readonly NoteShadow[],
  queued: readonly QueuedCaption[],
  queueReadable = true,
): DeviceScan {
  const byPhoto = new Map<string, CaptionCandidate[]>()
  const otherSignIn = new Set<string>()
  const add = (photoId: string, c: CaptionCandidate) => {
    const list = byPhoto.get(photoId) ?? []
    list.push(c)
    byPhoto.set(photoId, list)
  }
  for (const s of shadows) {
    if (!ownedByViewer(s, scope, uploaderById[s.photoId])) {
      otherSignIn.add(s.photoId)
      continue
    }
    add(s.photoId, { origin: 'shadow', text: canonicalCaption(s.note), editId: s.editId, v: s.v })
  }
  for (const q of queued) {
    if (q.packId !== scope.packId || q.discardRequested) continue
    if (!ownedByViewer(q, scope, uploaderById[q.id])) {
      otherSignIn.add(q.id)
      continue
    }
    add(q.id, { origin: 'queue', text: canonicalCaption(q.note), editId: q.noteEditId, v: q.noteEditedAt })
  }
  const captions = new Map<string, DeviceCaption>()
  for (const [photoId, cands] of byPhoto) {
    const texts = new Set(cands.map((c) => c.text))
    const shadow = cands.find((c) => c.origin === 'shadow')
    const agreed = texts.size === 1
    captions.set(photoId, {
      photoId,
      state: agreed ? 'agreed' : 'conflict',
      text: agreed ? cands[0].text : '',
      candidates: cands,
      shadowEditId: agreed && shadow ? shadow.editId : null,
      identity: identityOf(cands),
    })
    // The viewer's own caption exists for this photo: a foreign record for
    // the same photo is simply not exposed.
    otherSignIn.delete(photoId)
  }
  return { captions, otherSignIn, queueReadable }
}

/** Shadows of a pack whose storage key names the same photo as the record. */
export function readShadowsForPack(packId: string, storage?: ShadowStorage | null): NoteShadow[] {
  // `undefined` selects the module's default device storage.
  return readNoteShadows(packId, storage).filter(
    (s) => readNoteShadow(packId, s.photoId, storage)?.editId === s.editId,
  )
}

/** Read-only queue reader, injected (IndexedDB in the browser). */
export type QueueCaptionReader = (packId: string) => Promise<readonly QueuedCaption[]>

/**
 * Read both sources and merge them. Never throws: an unreadable queue gives
 * `queueReadable: false` (absence then proves nothing). `onlyPhotoId`
 * restricts the result to one photo.
 */
export async function readDeviceCaptions(
  scope: RecoveryScope,
  uploaderById: UploaderMap,
  opts: { readQueue: QueueCaptionReader; storage?: ShadowStorage | null; onlyPhotoId?: string },
): Promise<DeviceScan> {
  let shadows: NoteShadow[] = []
  try {
    shadows = readShadowsForPack(scope.packId, opts.storage)
  } catch {
    shadows = []
  }
  let queued: readonly QueuedCaption[] = []
  let queueReadable = true
  try {
    queued = await opts.readQueue(scope.packId)
  } catch {
    queueReadable = false
  }
  if (opts.onlyPhotoId) {
    shadows = shadows.filter((s) => s.photoId === opts.onlyPhotoId)
    queued = queued.filter((q) => q.id === opts.onlyPhotoId)
  }
  return scanDeviceCaptions(scope, uploaderById, shadows, queued, queueReadable)
}

// ----------------------------------------------------------------
// Owner decisions (recorded on this device, never on the server).
// ----------------------------------------------------------------

const ACK_PREFIX = 'pack-device-caption-ack:v1:'

function ackKey(packId: string, photoId: string): string {
  return `${ACK_PREFIX}${packId}:${photoId}`
}

/**
 * Record that the OWNER decided about exactly these device copies (kept the
 * report caption, or chose one side of a disagreement). It removes nothing:
 * queue records are never touched, and a disagreeing shadow is kept. A newer
 * edit on either source changes the identity, so the decision no longer
 * applies and the guard asks again.
 */
export function acknowledgeDeviceCaption(
  scope: RecoveryScope,
  cap: DeviceCaption,
  kv: KV | null = defaultKV(),
): boolean {
  if (!kv) return false
  try {
    kv.setItem(
      ackKey(scope.packId, cap.photoId),
      JSON.stringify({ userId: scope.userId, companyId: scope.companyId, identity: cap.identity }),
    )
    return true
  } catch {
    return false
  }
}

export function isDeviceCaptionAcknowledged(
  scope: RecoveryScope,
  cap: DeviceCaption,
  kv: KV | null = defaultKV(),
): boolean {
  if (!kv) return false
  try {
    const raw = kv.getItem(ackKey(scope.packId, cap.photoId))
    if (!raw) return false
    const a = JSON.parse(raw) as { userId?: unknown; companyId?: unknown; identity?: unknown }
    return a.userId === scope.userId && a.companyId === scope.companyId && a.identity === cap.identity
  } catch {
    return false
  }
}

// ----------------------------------------------------------------
// 2. Recover all.
// ----------------------------------------------------------------

/** What the recover server action answers for one photo. */
export type RecoverCallResult =
  | { ok: true; outcome: 'recovered' | 'already_completed' }
  | { ok: false; kind: 'missing' | 'failed' | 'unconfirmed'; error: string; retryable: boolean }

/**
 * Map the RPC's successful payload. ONLY the two documented answers count as
 * success; anything else is an unconfirmed, retryable outcome — never an
 * invented 'recovered'.
 */
export function parseRecoverRpcData(data: unknown): RecoverCallResult {
  if (data === 'recovered' || data === 'already_completed') return { ok: true, outcome: data }
  return {
    ok: false,
    kind: 'unconfirmed',
    retryable: true,
    error:
      'The server gave an answer this app does not recognise. The photo may or may not be attached — tap Try again to check.',
  }
}

/** What the caption save answers (saveDraftPhotoCaptionAction's shape). */
export type CaptionSaveResult =
  | { ok: true }
  | { ok: false; code?: 'stale'; error: string; retryable?: boolean; serverNotes?: string | null }

/** What happened to a photo's device caption during recovery. */
export type CaptionOutcome =
  /** The owner's device caption is deliberately blank: nothing to restore. */
  | 'none'
  /** No caption for this photo was found in this browser on this phone. */
  | 'not_found'
  /** Verified caption saved on the server; its shadow copy removed. */
  | 'restored'
  /** The owner's caption was NOT applied (disagreement, too long, save not
   *  confirmed, or the server already had a different caption). Kept. */
  | 'kept_on_device'
  /** Only another sign-in's information is here: not shown, not used. */
  | 'other_sign_in'
  /** The device store could not be read: captions were not checked. */
  | 'unchecked'
  /** The photo itself was not recovered. */
  | 'not_attempted'

export type PhotoStatus =
  /** Image was in storage and is now attached to the pack. */
  | 'attached'
  /** Image is genuinely missing from storage: recapture or exclude. */
  | 'missing'
  /** Could not complete (network, server error): safe to retry. */
  | 'failed'
  /** No answer in time, or an unrecognised answer: the outcome is UNKNOWN
   *  and must be checked again (a retry does exactly that, idempotently). */
  | 'unconfirmed'

export type RecoverOutcome = {
  photoId: string
  status: PhotoStatus
  caption: CaptionOutcome
  /** Short, inspector-safe explanation for anything not fully done. */
  detail: string | null
  /** True when trying again may succeed or settle an unknown outcome. */
  retryable: boolean
}

/** What a caption lookup for one photo found. */
export type DeviceLookup = {
  caption: DeviceCaption | null
  otherSignIn: boolean
  readable: boolean
}

export function lookupFromScan(scan: DeviceScan, photoId: string): DeviceLookup {
  return {
    caption: scan.captions.get(photoId) ?? null,
    otherSignIn: scan.otherSignIn.has(photoId),
    readable: scan.queueReadable,
  }
}

export type RecoverAllDeps = {
  ids: readonly string[]
  recover: (photoId: string) => Promise<RecoverCallResult>
  /** Fresh device lookup for a photo, read at the moment it is needed. */
  captionFor: (photoId: string) => DeviceLookup | Promise<DeviceLookup>
  /** Compare-and-set caption save: `expected` is the caption the server is
   *  believed to hold ('' right after a recovery). */
  saveCaption: (photoId: string, note: string, expected: string) => Promise<CaptionSaveResult>
  /** Remove exactly this shadow identity from the device (never a queue
   *  record). */
  clearShadow: (photoId: string, editId: string) => void
  onProgress?: (done: number, total: number, last: RecoverOutcome) => void
  concurrency?: number
  /** Per-call UI deadline (ms). See TIMEOUTS below. */
  callTimeoutMs?: number
}

/**
 * TIMEOUTS ARE A UI DEADLINE, NOT A CANCELLATION. A server action cannot be
 * aborted from the browser: when a call misses its deadline this run stops
 * WAITING for it and reports the photo as 'unconfirmed', but the request may
 * still complete on the server later. Consequences, all by design:
 *   - "at most RECOVER_CONCURRENCY calls" bounds the calls this run is
 *     waiting on, NOT the requests still running on the server after
 *     timeouts — that is not a hard guarantee;
 *   - a late recovery is harmless: the next run gets 'already_completed';
 *   - a late caption save is harmless: it was sent compare-and-set against
 *     blank, so it can never overwrite a caption written in the meantime;
 *   - nothing is cleared on the device for a call that did not answer in
 *     time (a late answer is ignored), so a late success can never erase a
 *     newer device caption.
 */
export const RECOVER_CONCURRENCY = 3
export const RECOVER_CALL_TIMEOUT_MS = 30_000

class CallTimeout extends Error {}

async function deadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new CallTimeout('timed out')), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

const UNCONFIRMED_RECOVER =
  'No answer from the server in time. The photo may still be attaching — tap Try again to check.'
const UNCONFIRMED_SAVE =
  'No answer in time: the caption may or may not have been saved. It is kept on this phone — tap Try again to check.'

/**
 * Restore one recovered photo's device caption. Never throws. Saves only the
 * owner's agreed, non-blank, within-limit caption, compare-and-set against
 * blank; removes only the shadow copy, only after the server confirmed
 * exactly that text.
 */
async function restoreCaption(
  deps: RecoverAllDeps,
  photoId: string,
  timeoutMs: number,
): Promise<{ caption: CaptionOutcome; detail: string | null; retryable: boolean }> {
  let found: DeviceLookup
  try {
    found = await deps.captionFor(photoId)
  } catch {
    found = { caption: null, otherSignIn: false, readable: false }
  }
  const cap = found.caption
  if (!cap) {
    if (!found.readable) {
      return {
        caption: 'unchecked',
        detail: "Captions could not be checked: this phone's photo storage did not answer. Try again.",
        retryable: true,
      }
    }
    if (found.otherSignIn) {
      return {
        caption: 'other_sign_in',
        detail:
          'This phone holds information for this photo saved under another sign-in. It was not used. ' +
          'Ask the person who took the photo.',
        retryable: false,
      }
    }
    return { caption: 'not_found', detail: null, retryable: false }
  }
  if (cap.state === 'conflict') {
    return {
      caption: 'kept_on_device',
      detail:
        'Two different captions for this photo are saved on this phone. Neither was applied — choose one on the pack report.',
      retryable: false,
    }
  }
  if (cap.text === '') return { caption: 'none', detail: null, retryable: false }
  if (captionTooLong(cap.text)) {
    return {
      caption: 'kept_on_device',
      detail: 'Caption kept on this phone: it is longer than 2,000 characters.',
      retryable: false,
    }
  }
  let res: CaptionSaveResult
  try {
    res = await deadline(deps.saveCaption(photoId, cap.text, ''), timeoutMs)
  } catch (err) {
    return {
      caption: 'kept_on_device',
      detail:
        err instanceof CallTimeout ? UNCONFIRMED_SAVE : 'Caption kept on this phone: it could not be saved yet. Try again.',
      retryable: true,
    }
  }
  const clear = () => {
    if (cap.shadowEditId) deps.clearShadow(photoId, cap.shadowEditId)
  }
  if (res.ok) {
    clear()
    return { caption: 'restored', detail: null, retryable: false }
  }
  if (res.code === 'stale') {
    // The server already holds a caption; ours was refused (no write). If it
    // is the SAME text, nothing is at risk.
    if (typeof res.serverNotes !== 'undefined' && canonicalCaption(res.serverNotes) === cap.text) {
      clear()
      return { caption: 'restored', detail: null, retryable: false }
    }
    return {
      caption: 'kept_on_device',
      detail: 'Caption kept on this phone: the photo already has a different caption. Choose one on the pack report.',
      retryable: false,
    }
  }
  return {
    caption: 'kept_on_device',
    detail: 'Caption kept on this phone: it could not be saved yet. Try again.',
    retryable: res.retryable !== false,
  }
}

async function recoverOne(deps: RecoverAllDeps, photoId: string, timeoutMs: number): Promise<RecoverOutcome> {
  let call: RecoverCallResult
  try {
    call = await deadline(deps.recover(photoId), timeoutMs)
  } catch (err) {
    if (err instanceof CallTimeout) {
      return { photoId, status: 'unconfirmed', caption: 'not_attempted', detail: UNCONFIRMED_RECOVER, retryable: true }
    }
    return {
      photoId,
      status: 'failed',
      caption: 'not_attempted',
      detail: 'Could not reach the server. Try again.',
      retryable: true,
    }
  }
  if (!call.ok) {
    return {
      photoId,
      status: call.kind,
      caption: 'not_attempted',
      detail: call.error,
      retryable: call.kind !== 'missing' && call.retryable,
    }
  }
  const cap = await restoreCaption(deps, photoId, timeoutMs)
  return { photoId, status: 'attached', caption: cap.caption, detail: cap.detail, retryable: cap.retryable }
}

/**
 * Recover every listed photo. Bounded concurrency (see TIMEOUTS); results
 * in input order; duplicates in `ids` are processed once. Never throws:
 * every photo gets an outcome. Safe to run again at any time.
 */
export async function runRecoverAll(deps: RecoverAllDeps): Promise<RecoverOutcome[]> {
  const ids = [...new Set(deps.ids)]
  const limit = Math.max(1, Math.min(deps.concurrency ?? RECOVER_CONCURRENCY, ids.length || 1))
  const timeoutMs = deps.callTimeoutMs ?? RECOVER_CALL_TIMEOUT_MS
  const results = new Array<RecoverOutcome>(ids.length)
  let next = 0
  let done = 0
  const workers = Array.from({ length: limit }, async () => {
    for (;;) {
      const i = next
      if (i >= ids.length) return
      next += 1
      let outcome: RecoverOutcome
      try {
        outcome = await recoverOne(deps, ids[i], timeoutMs)
      } catch {
        outcome = {
          photoId: ids[i],
          status: 'failed',
          caption: 'not_attempted',
          detail: 'Unexpected error. Try again.',
          retryable: true,
        }
      }
      results[i] = outcome
      done += 1
      try {
        deps.onProgress?.(done, ids.length, outcome)
      } catch {
        // a UI callback can never stop recovery
      }
    }
  })
  await Promise.all(workers)
  return results
}

export type RecoverSummary = {
  attached: number
  missing: number
  failed: number
  unconfirmed: number
  captionsRestored: number
  captionsKept: number
  captionsNotFound: number
  /** Ids worth retrying (failed / unconfirmed photos, or attached photos
   *  whose caption step can be retried). */
  retryIds: string[]
}

export function summarizeRecovery(outcomes: readonly RecoverOutcome[]): RecoverSummary {
  const s: RecoverSummary = {
    attached: 0,
    missing: 0,
    failed: 0,
    unconfirmed: 0,
    captionsRestored: 0,
    captionsKept: 0,
    captionsNotFound: 0,
    retryIds: [],
  }
  for (const o of outcomes) {
    if (o.status === 'attached') s.attached += 1
    else if (o.status === 'missing') s.missing += 1
    else if (o.status === 'unconfirmed') s.unconfirmed += 1
    else s.failed += 1
    if (o.caption === 'restored') s.captionsRestored += 1
    if (o.caption === 'kept_on_device') s.captionsKept += 1
    if (o.caption === 'not_found') s.captionsNotFound += 1
    if (o.retryable) s.retryIds.push(o.photoId)
  }
  return s
}

// ----------------------------------------------------------------
// Server error classification for the recover RPC.
// ----------------------------------------------------------------

/**
 * Map a recover_prearrival_photo_intent error to the inspector's truth:
 *   - 23514 "... not in storage — it must be recaptured" => image MISSING;
 *   - 22023 "... was discarded" / "pack ... is not a draft" => final;
 *   - 42501 / P0002 / 23505 => final;
 *   - anything else => retryable failure.
 */
export function classifyRecoverError(err: { code?: string | null; message?: string | null }): {
  kind: 'missing' | 'failed'
  retryable: boolean
  error: string
} {
  const code = err.code ?? ''
  const message = err.message ?? ''
  if (code === '23514' && /not in storage/i.test(message)) {
    return {
      kind: 'missing',
      retryable: false,
      error: 'The image is not in storage. Recapture it, or exclude it with a reason.',
    }
  }
  if (code === '22023' && /discarded/i.test(message)) {
    return { kind: 'failed', retryable: false, error: 'This photo was removed earlier and cannot be recovered.' }
  }
  if (code === '22023' && /not a draft/i.test(message)) {
    return { kind: 'failed', retryable: false, error: 'This pack is already submitted.' }
  }
  if (code === '42501') {
    return { kind: 'failed', retryable: false, error: 'You do not have access to this pack.' }
  }
  if (code === 'P0002') {
    return { kind: 'failed', retryable: false, error: 'This photo has no upload record.' }
  }
  if (code === '23505') {
    return { kind: 'failed', retryable: false, error: 'This photo already exists with different data. Ask a manager.' }
  }
  return { kind: 'failed', retryable: true, error: 'Could not recover this photo right now. Try again.' }
}

// ----------------------------------------------------------------
// 3. Submit guard.
// ----------------------------------------------------------------

export type UnresolvedDeviceCaption = DeviceCaption & {
  /** The caption the editor currently holds for the photo. */
  current: string
}

/**
 * The owner's device captions that still need a decision before a draft pack
 * may be submitted, for photos IN the pack: an agreed caption whose text
 * differs from the editor's, or any disagreement — unless the owner already
 * decided about exactly these copies. Only verified captions exist in a scan,
 * so another sign-in's records can never block.
 */
export function unresolvedDeviceCaptions(
  captions: ReadonlyMap<string, DeviceCaption>,
  photoIdsInPack: readonly string[],
  currentTextFor: (photoId: string) => string,
  isAcknowledged: (cap: DeviceCaption) => boolean = () => false,
): UnresolvedDeviceCaption[] {
  const out: UnresolvedDeviceCaption[] = []
  for (const photoId of photoIdsInPack) {
    const cap = captions.get(photoId)
    if (!cap) continue
    const current = canonicalCaption(currentTextFor(photoId))
    if (cap.state === 'agreed' && cap.text === current) continue
    if (isAcknowledged(cap)) continue
    out.push({ ...cap, current })
  }
  return out
}

export type SubmitDeviceCheck =
  | { ok: true; scan: DeviceScan }
  | { ok: false; reason: 'unresolved'; scan: DeviceScan; unresolved: UnresolvedDeviceCaption[] }
  | { ok: false; reason: 'unreadable'; scan: DeviceScan }

/**
 * FRESH CHECK AT THE SUBMIT TAP: re-read device storage (another tab may have
 * written since the page rendered) and decide. Fails closed when the photo
 * queue cannot be read. Browser evidence only — it proves nothing on the
 * server.
 */
export async function freshSubmitCheck(
  read: () => Promise<DeviceScan>,
  photoIdsInPack: readonly string[],
  currentTextFor: (photoId: string) => string,
  isAcknowledged: (cap: DeviceCaption) => boolean,
): Promise<SubmitDeviceCheck> {
  const scan = await read()
  if (!scan.queueReadable) return { ok: false, reason: 'unreadable', scan }
  const unresolved = unresolvedDeviceCaptions(scan.captions, photoIdsInPack, currentTextFor, isAcknowledged)
  if (unresolved.length > 0) return { ok: false, reason: 'unresolved', scan, unresolved }
  return { ok: true, scan }
}

// ----------------------------------------------------------------
// 4. Submitted pack (immutable): copy-only recovery.
// ----------------------------------------------------------------

/**
 * SUBMITTED pack. The owner's device captions are compared with the FINAL
 * captions. An agreed caption identical to the submitted one is proven
 * delivered: its shadow copy (only) is cleared, compare-and-remove of the
 * exact bytes read. Everything else is returned for copying. Shadow copies
 * can be explicitly discarded; photo-queue copies are `copyOnly` (this panel
 * never touches the queue). Never touches the server. Another sign-in's
 * records are not returned at all.
 */
export function submittedDeviceCaptionItems(
  scope: RecoveryScope,
  scan: DeviceScan,
  serverNotes: Record<string, string | null>,
  kv: KV | null = defaultKV(),
): SubmittedRecoveryItem[] {
  const items: SubmittedRecoveryItem[] = []
  const shadowSource = (photoId: string, editId: string | null): { key: string; raw: string } | null => {
    if (!kv || !editId) return null
    const key = shadowKey(scope.packId, photoId)
    try {
      const raw = kv.getItem(key)
      if (raw === null) return null
      const parsed = JSON.parse(raw) as { editId?: unknown }
      return parsed.editId === editId ? { key, raw } : null
    } catch {
      return null
    }
  }
  for (const cap of scan.captions.values()) {
    const inPack = cap.photoId in serverNotes
    const submitted = inPack ? canonicalCaption(serverNotes[cap.photoId]) : null
    const kind = inPack ? 'differs' : 'not_in_pack'
    if (cap.state === 'agreed') {
      const src = shadowSource(cap.photoId, cap.shadowEditId)
      if (inPack && submitted === cap.text) {
        if (src) removeIfUnchanged(kv, src.key, src.raw)
        continue
      }
      const hasQueueCopy = cap.candidates.some((c) => c.origin === 'queue')
      items.push({
        id: `capture:${cap.photoId}:${cap.identity}`,
        photoId: cap.photoId,
        local: cap.text,
        server: submitted,
        kind,
        sources: src ? [src] : [],
        copyOnly: hasQueueCopy || !src,
      })
      continue
    }
    for (const c of cap.candidates) {
      const src = c.origin === 'shadow' ? shadowSource(cap.photoId, c.editId) : null
      items.push({
        id: `capture:${cap.photoId}:${c.origin}:${c.editId ?? c.v}`,
        photoId: cap.photoId,
        local: c.text,
        server: submitted,
        kind,
        sources: src ? [src] : [],
        copyOnly: !src,
      })
    }
  }
  return items
}
