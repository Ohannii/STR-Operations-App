/**
 * RECOVERY KEEPS CAPTIONS (field incident, 30 Nov 2026).
 *
 * A pack's photos were all rescued through the per-photo "recover" button
 * (recover_prearrival_photo_intent). That server path completes an intent
 * from Storage alone: it takes nothing from the device, so every caption the
 * inspector had typed on the capture screen — still held on the phone as a
 * capture caption SHADOW (capture-note-shadow.ts) — was silently left behind
 * and the pack was submitted with blank captions.
 *
 * This module is the PURE core (effects injected, so every rule is
 * behaviour-tested) of three fixes:
 *
 *   1. VERIFIED DEVICE CAPTIONS. A capture shadow is applied to a recovered
 *      photo ONLY when its full scope is proven: same pack (the storage key),
 *      same photo (the key), and the shadow's own user, company and property
 *      equal the signed-in user's — and, when known, the photo's uploader.
 *      Anything else is UNVERIFIED: never applied automatically, never
 *      removed, always shown.
 *
 *   2. RECOVER ALL. One action for every unattached photo, with bounded
 *      concurrency, a per-call deadline, per-photo outcomes (one failure
 *      never stops the rest) and idempotent retries: the recover RPC answers
 *      'already_completed' for a photo already rescued, and a caption is
 *      saved with a compare-and-set against the blank caption recovery
 *      creates — so a second run can never overwrite anything.
 *
 *   3. SUBMIT GUARD. On a draft report, any capture caption still on this
 *      device whose text differs from what the caption editor holds for an
 *      attached photo is UNRESOLVED and blocks submission until the inspector
 *      explicitly uses it or explicitly removes it from the device.
 *
 * Text is never discarded to resolve doubt: a shadow is removed only after
 * the server confirmed exactly its text, or on an explicit inspector choice.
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
// 1. Device captions and their verification.
// ----------------------------------------------------------------

/** Who is looking: the signed-in user, their company and the apartment. */
export type RecoveryScope = {
  packId: string
  userId: string
  companyId: string
  propertyId: string
}

export type UnverifiedReason = 'other_user' | 'other_company' | 'other_property' | 'not_uploader'

export type DeviceCaption = {
  photoId: string
  /** Canonical caption text ('' = deliberately blank). */
  text: string
  /** The exact shadow identity (only that identity may ever be cleared). */
  editId: string
  v: number
  verified: boolean
  reason: UnverifiedReason | null
}

/**
 * Classify ONE shadow against the viewer's scope. `uploaderId` (the photo's
 * uploaded_by / the intent's created_by) is checked when known.
 */
export function verifyShadow(
  shadow: NoteShadow,
  scope: Omit<RecoveryScope, 'packId'>,
  uploaderId?: string | null,
): DeviceCaption {
  let reason: UnverifiedReason | null = null
  if (shadow.companyId !== scope.companyId) reason = 'other_company'
  else if (shadow.propertyId !== scope.propertyId) reason = 'other_property'
  else if (shadow.userId !== scope.userId) reason = 'other_user'
  else if (uploaderId && shadow.userId !== uploaderId) reason = 'not_uploader'
  return {
    photoId: shadow.photoId,
    text: canonicalCaption(shadow.note),
    editId: shadow.editId,
    v: shadow.v,
    verified: reason === null,
    reason,
  }
}

/**
 * Every capture caption this device still holds for the pack, keyed by
 * photo. The storage key proves the pack; a shadow whose recorded photo id
 * disagrees with its key is never trusted (it is skipped).
 */
export function deviceCaptionsForPack(
  scope: RecoveryScope,
  uploaderById: Readonly<Record<string, string | null | undefined>> = {},
  storage?: ShadowStorage | null,
): Map<string, DeviceCaption> {
  const out = new Map<string, DeviceCaption>()
  for (const s of readNoteShadowsWithKeys(scope.packId, storage)) {
    out.set(s.photoId, verifyShadow(s, scope, uploaderById[s.photoId]))
  }
  return out
}

/** readNoteShadows, keeping only shadows whose key names the same photo. */
function readNoteShadowsWithKeys(packId: string, storage?: ShadowStorage | null): NoteShadow[] {
  // `undefined` selects the module's default device storage.
  return readNoteShadows(packId, storage).filter(
    (s) => readNoteShadow(packId, s.photoId, storage)?.editId === s.editId,
  )
}

export function unverifiedReasonText(reason: UnverifiedReason | null): string {
  switch (reason) {
    case 'other_user':
      return 'saved on this device by a different sign-in'
    case 'other_company':
      return 'saved on this device under a different company'
    case 'other_property':
      return 'saved on this device for a different apartment'
    case 'not_uploader':
      return 'the photo was uploaded by a different person'
    default:
      return ''
  }
}

// ----------------------------------------------------------------
// 2. Recover all.
// ----------------------------------------------------------------

/** What the recover server action answers for one photo. */
export type RecoverCallResult =
  | { ok: true; outcome: 'recovered' | 'already_completed' }
  | { ok: false; kind: 'missing' | 'failed'; error: string; retryable: boolean }

/** What the caption save answers (saveDraftPhotoCaptionAction's shape). */
export type CaptionSaveResult =
  | { ok: true }
  | { ok: false; code?: 'stale'; error: string; retryable?: boolean; serverNotes?: string | null }

/** What happened to a photo's device caption during recovery. */
export type CaptionOutcome =
  /** No caption for this photo on this device (or a deliberate blank). */
  | 'none'
  /** Verified device caption saved on the server; device copy removed. */
  | 'restored'
  /** Device caption NOT applied (unverified, too long, save failed, or the
   *  server already had a different caption). Still on the device. */
  | 'kept_on_device'
  /** Not attempted: the photo itself was not recovered. */
  | 'not_attempted'

export type PhotoStatus =
  /** Image was in storage and is now attached to the pack. */
  | 'attached'
  /** Image is genuinely missing from storage: recapture or exclude. */
  | 'missing'
  /** Could not complete (network, timeout, server error): safe to retry. */
  | 'failed'

export type RecoverOutcome = {
  photoId: string
  status: PhotoStatus
  caption: CaptionOutcome
  /** Short, inspector-safe explanation for anything not fully done. */
  detail: string | null
  /** True when trying again may succeed. */
  retryable: boolean
}

export type RecoverAllDeps = {
  ids: readonly string[]
  recover: (photoId: string) => Promise<RecoverCallResult>
  /** Current device caption for a photo (read at the moment it is needed). */
  captionFor: (photoId: string) => DeviceCaption | null
  /** Compare-and-set caption save: `expected` is the caption the server is
   *  believed to hold ('' right after a recovery). */
  saveCaption: (photoId: string, note: string, expected: string) => Promise<CaptionSaveResult>
  /** Remove exactly this shadow identity from the device. */
  clearCaption: (caption: DeviceCaption) => void
  onProgress?: (done: number, total: number, last: RecoverOutcome) => void
  concurrency?: number
  /** Per-call deadline (ms). A call that does not answer in time is a
   *  retryable failure; a late success is picked up by the next run as
   *  'already_completed'. */
  callTimeoutMs?: number
}

export const RECOVER_CONCURRENCY = 3
export const RECOVER_CALL_TIMEOUT_MS = 30_000

class CallTimeout extends Error {}

async function bounded<T>(work: Promise<T>, ms: number): Promise<T> {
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

/**
 * Restore one recovered photo's device caption. Never throws. Saves only a
 * VERIFIED, non-blank, within-limit caption, compare-and-set against the
 * blank server caption; removes the device copy only after the server
 * confirmed exactly that text.
 */
async function restoreCaption(
  deps: RecoverAllDeps,
  photoId: string,
  timeoutMs: number,
): Promise<{ caption: CaptionOutcome; detail: string | null; retryable: boolean }> {
  const cap = deps.captionFor(photoId)
  if (!cap) return { caption: 'none', detail: null, retryable: false }
  if (!cap.verified) {
    return {
      caption: 'kept_on_device',
      detail: `Caption kept on this device, not applied: ${unverifiedReasonText(cap.reason)}.`,
      retryable: false,
    }
  }
  if (cap.text === '') {
    // A deliberate blank: the recovered photo is already blank. Nothing to
    // restore and no text at risk; leave the device record for the guard
    // (it compares equal and so does not block).
    return { caption: 'none', detail: null, retryable: false }
  }
  if (captionTooLong(cap.text)) {
    return {
      caption: 'kept_on_device',
      detail: 'Caption kept on this device: it is longer than 2,000 characters.',
      retryable: false,
    }
  }
  let res: CaptionSaveResult
  try {
    res = await bounded(deps.saveCaption(photoId, cap.text, ''), timeoutMs)
  } catch {
    return {
      caption: 'kept_on_device',
      detail: 'Caption kept on this device: it could not be saved yet. Try again.',
      retryable: true,
    }
  }
  if (res.ok) {
    deps.clearCaption(cap)
    return { caption: 'restored', detail: null, retryable: false }
  }
  if (res.code === 'stale') {
    // The server already holds a caption. Ours was saved against blank and
    // refused (no write). If it is the SAME text, nothing is at risk.
    if (typeof res.serverNotes !== 'undefined' && canonicalCaption(res.serverNotes) === cap.text) {
      deps.clearCaption(cap)
      return { caption: 'restored', detail: null, retryable: false }
    }
    return {
      caption: 'kept_on_device',
      detail: 'Caption kept on this device: the photo already has a different caption. Choose one on the pack report.',
      retryable: false,
    }
  }
  return {
    caption: 'kept_on_device',
    detail: 'Caption kept on this device: it could not be saved yet. Try again.',
    retryable: res.retryable !== false,
  }
}

async function recoverOne(deps: RecoverAllDeps, photoId: string, timeoutMs: number): Promise<RecoverOutcome> {
  let call: RecoverCallResult
  try {
    call = await bounded(deps.recover(photoId), timeoutMs)
  } catch (err) {
    return {
      photoId,
      status: 'failed',
      caption: 'not_attempted',
      detail:
        err instanceof CallTimeout
          ? 'No answer from the server in time. Try again.'
          : 'Could not reach the server. Try again.',
      retryable: true,
    }
  }
  if (!call.ok) {
    return {
      photoId,
      status: call.kind === 'missing' ? 'missing' : 'failed',
      caption: 'not_attempted',
      detail: call.error,
      retryable: call.kind === 'failed' && call.retryable,
    }
  }
  const cap = await restoreCaption(deps, photoId, timeoutMs)
  return {
    photoId,
    status: 'attached',
    caption: cap.caption,
    detail: cap.detail,
    retryable: cap.retryable,
  }
}

/**
 * Recover every listed photo. Bounded concurrency; results in input order;
 * duplicates in `ids` are processed once. Never throws: every photo gets an
 * outcome. Safe to run again at any time.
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
  captionsRestored: number
  captionsKept: number
  /** Ids worth retrying (failed photos, or attached photos whose caption
   *  save can be retried). */
  retryIds: string[]
}

export function summarizeRecovery(outcomes: readonly RecoverOutcome[]): RecoverSummary {
  const s: RecoverSummary = {
    attached: 0,
    missing: 0,
    failed: 0,
    captionsRestored: 0,
    captionsKept: 0,
    retryIds: [],
  }
  for (const o of outcomes) {
    if (o.status === 'attached') s.attached += 1
    else if (o.status === 'missing') s.missing += 1
    else s.failed += 1
    if (o.caption === 'restored') s.captionsRestored += 1
    if (o.caption === 'kept_on_device') s.captionsKept += 1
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
 *   - 22023 "... was discarded" / "pack ... is not a draft" => final, not
 *     retryable;
 *   - 42501 / P0002 / 23505 => final, not retryable;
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
 * Device capture captions that still need a decision before a draft pack may
 * be submitted: for each photo IN the pack, a device caption whose canonical
 * text differs from the caption the editor holds. Equal text is resolved (the
 * editor / server already carries it). Photos not in the pack are ignored
 * here (their queue record, if any, is the photo queue's business).
 */
export function unresolvedDeviceCaptions(
  captions: ReadonlyMap<string, DeviceCaption>,
  photoIdsInPack: readonly string[],
  currentTextFor: (photoId: string) => string,
): UnresolvedDeviceCaption[] {
  const out: UnresolvedDeviceCaption[] = []
  for (const photoId of photoIdsInPack) {
    const cap = captions.get(photoId)
    if (!cap) continue
    const current = canonicalCaption(currentTextFor(photoId))
    if (cap.text === current) continue
    out.push({ ...cap, current })
  }
  return out
}

/**
 * SUBMITTED pack (immutable). Capture captions still on this device are
 * compared with the FINAL captions: one identical to the submitted caption is
 * proven delivered and is the only kind cleared (compare-and-remove of the
 * exact bytes read); every other one is returned in the submitted-recovery
 * item shape, so the existing read-only panel shows it for copying and its
 * explicit "Discard from this device" removes exactly what was shown. Never
 * touches the server.
 */
export function applySubmittedCaptureRecovery(
  packId: string,
  serverNotes: Record<string, string | null>,
  kv: KV | null = defaultKV(),
): SubmittedRecoveryItem[] {
  if (!kv) return []
  const items: SubmittedRecoveryItem[] = []
  for (const s of readNoteShadowsWithKeys(packId, kv)) {
    const key = shadowKey(packId, s.photoId)
    let raw: string | null = null
    try {
      raw = kv.getItem(key)
    } catch {
      raw = null
    }
    if (raw === null) continue
    const text = canonicalCaption(s.note)
    const inPack = s.photoId in serverNotes
    const submitted = inPack ? canonicalCaption(serverNotes[s.photoId]) : null
    if (inPack && submitted === text) {
      removeIfUnchanged(kv, key, raw)
      continue
    }
    items.push({
      id: `capture:${s.editId}`,
      photoId: s.photoId,
      local: text,
      server: submitted,
      kind: inPack ? 'differs' : 'not_in_pack',
      sources: [{ key, raw }],
    })
  }
  return items
}
