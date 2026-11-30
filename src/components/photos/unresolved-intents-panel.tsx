'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { AlertTriangle, Loader2, RotateCcw } from 'lucide-react'
import {
  discardPrearrivalPhotoIntentAction,
  recoverPrearrivalPhotoAction,
  saveDraftPhotoCaptionAction,
} from '@/app/properties/[id]/packs/actions'
import { usePackQueue } from '@/lib/photos/photo-queue'
import { filterTrueOrphans, ORPHAN_GRACE_MS } from '@/lib/photos/photo-queue-state'
import { clearNoteShadowIfIdentity } from '@/lib/photos/capture-note-shadow'
import {
  deviceCaptionsForPack,
  runRecoverAll,
  summarizeRecovery,
  unverifiedReasonText,
  type DeviceCaption,
  type RecoverOutcome,
} from '@/lib/photos/recovery-captions'

export type UnresolvedIntent = {
  id: string
  createdAt: string | null
  /** The photo's uploader (intent creator), when known. */
  createdBy?: string | null
}

/**
 * UNATTACHED-PHOTO RECOVERY (crash recovery, a last resort).
 *
 * TRUE-ORPHAN reconciliation. A pending server intent is only shown here
 * when this device can positively say nobody owns it:
 *   * the local queue is HYDRATED (an unhydrated, empty-by-default snapshot
 *     proves nothing and must not accuse anyone);
 *   * no live local queue record carries the same stable photo uuid (a live
 *     record means the worker owns it: it is staging, uploading, retrying or
 *     being cleaned up — normal life, not abandonment);
 *   * the intent is older than a short grace period (cross-device case).
 *
 * WHY THIS EXISTS (live incident, 21 Jul 2026): upload-early staging creates
 * intents at CAPTURE, so every actively-uploading photo is briefly a pending
 * intent. Showing every pending intent as abandoned produced 22 alarming
 * cards on a 46-second-old pack whose uploads were fine.
 *
 * CAPTIONS (field incident, 30 Nov 2026): recovery used to take nothing from
 * the device, so 45 typed captions were silently left behind. Recovery now
 * restores each photo's VERIFIED capture caption from this device (same
 * pack, photo, user, company, apartment and uploader) right after the photo
 * is attached, and never removes a caption it could not save or verify —
 * those stay on the device, are shown here, and block submission on the pack
 * report until the inspector decides.
 *
 * HONEST STATES: a pending intent does NOT mean the image is missing — in
 * the incident every image was in storage. Until recovery has been tried a
 * photo is "not attached yet"; only the server's missing-object answer makes
 * it "image missing".
 */
export function UnresolvedIntentsPanel({
  propertyId,
  packId,
  userId,
  companyId,
  intents,
}: {
  propertyId: string
  packId: string
  userId: string
  companyId: string
  intents: UnresolvedIntent[]
}) {
  const queue = usePackQueue(packId)

  // TIMER-DRIVEN timestamp: render stays pure (no Date.now() during render).
  // `now` is null until established, and while it is null — or before the
  // queue hydrates — NO orphan warning renders (accuse no one on missing
  // information). Timers re-establish it whenever inputs change and again at
  // the earliest moment a hidden-young intent crosses the grace threshold,
  // so a true orphan appears on time without any polling loop.
  const [now, setNow] = useState<number | null>(null)

  useEffect(() => {
    const t = setTimeout(() => setNow(Date.now()), 0)
    return () => clearTimeout(t)
  }, [intents, queue.hydrated, queue.records])

  useEffect(() => {
    if (now === null || !queue.hydrated) return
    const localIds = new Set(queue.records.map((r) => r.id))
    let nextCrossing: number | null = null
    for (const intent of intents) {
      if (localIds.has(intent.id) || !intent.createdAt) continue
      const crossesAt = new Date(intent.createdAt).getTime() + ORPHAN_GRACE_MS
      if (crossesAt > now && (nextCrossing === null || crossesAt < nextCrossing)) {
        nextCrossing = crossesAt
      }
    }
    if (nextCrossing === null) return
    const t = setTimeout(() => setNow(Date.now()), Math.max(250, nextCrossing - now + 50))
    return () => clearTimeout(t)
  }, [now, intents, queue.hydrated, queue.records])

  if (!queue.hydrated || now === null) return null

  // Reconciliation logic is PURE (filterTrueOrphans, unit-tested): requires
  // hydration, excludes worker-owned ids, applies the cross-device grace.
  const orphans = filterTrueOrphans(
    intents,
    new Set(queue.records.map((r) => r.id)),
    true,
    now,
  )

  return (
    <OrphanCards
      propertyId={propertyId}
      packId={packId}
      userId={userId}
      companyId={companyId}
      intents={orphans}
    />
  )
}

function photoStatusText(o: RecoverOutcome | undefined): { text: string; tone: 'muted' | 'ok' | 'bad' } {
  if (!o) return { text: 'Not attached yet — the image may already be uploaded', tone: 'muted' }
  if (o.status === 'attached') return { text: 'Attached to the pack', tone: 'ok' }
  if (o.status === 'missing') {
    return { text: 'Image missing — recapture it, or exclude it below with a reason', tone: 'bad' }
  }
  return { text: o.detail ?? 'Could not recover yet — try again', tone: 'bad' }
}

function OrphanCards({
  propertyId,
  packId,
  userId,
  companyId,
  intents,
}: {
  propertyId: string
  packId: string
  userId: string
  companyId: string
  intents: UnresolvedIntent[]
}) {
  const router = useRouter()
  const [outcomes, setOutcomes] = useState<Record<string, RecoverOutcome>>({})
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [captions, setCaptions] = useState<Map<string, DeviceCaption>>(new Map())
  const runningRef = useRef(false)

  const uploaderById = useCallback(() => {
    const m: Record<string, string | null | undefined> = {}
    for (const i of intents) m[i.id] = i.createdBy
    return m
  }, [intents])

  const readCaptions = useCallback(
    () => deviceCaptionsForPack({ packId, userId, companyId, propertyId }, uploaderById()),
    [packId, userId, companyId, propertyId, uploaderById],
  )

  // Device storage exists only in the browser: read it after mount.
  useEffect(() => {
    const t = setTimeout(() => setCaptions(readCaptions()), 0)
    return () => clearTimeout(t)
  }, [readCaptions])

  const recover = useCallback(
    (ids: string[]) => {
      // SINGLE FLIGHT: a second tap (or a second button) does nothing.
      if (runningRef.current || ids.length === 0) return
      runningRef.current = true
      setProgress({ done: 0, total: ids.length })
      void (async () => {
        try {
          const results = await runRecoverAll({
            ids,
            recover: (photoId) => recoverPrearrivalPhotoAction({ propertyId, photoId }),
            // Read at the moment of use: never a stale render snapshot.
            captionFor: (photoId) => readCaptions().get(photoId) ?? null,
            saveCaption: (photoId, note, expected) =>
              saveDraftPhotoCaptionAction({ photoId, note, expectedNotes: expected }),
            clearCaption: (cap) => clearNoteShadowIfIdentity(packId, cap.photoId, cap.editId),
            onProgress: (done, total, last) => {
              setProgress({ done, total })
              setOutcomes((prev) => ({ ...prev, [last.photoId]: last }))
            },
          })
          if (results.some((r) => r.status === 'attached')) router.refresh() // ONE refresh
        } finally {
          runningRef.current = false
          setProgress(null)
          setCaptions(readCaptions())
        }
      })()
    },
    [packId, propertyId, readCaptions, router],
  )

  // Attached photos leave `intents` after the refresh; their outcome is kept
  // for the summary line.
  const allOutcomes = Object.values(outcomes)
  if (intents.length === 0 && allOutcomes.length === 0) return null

  const summary = summarizeRecovery(allOutcomes)
  const running = progress !== null
  const ids = intents.map((i) => i.id)
  const retryIds = ids.filter((id) => !outcomes[id] || outcomes[id].retryable)
  const captionCount = ids.filter((id) => captions.has(id) && captions.get(id)!.text !== '').length

  return (
    <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-3">
      <div className="flex items-start gap-2">
        <AlertTriangle size={16} className="mt-0.5 shrink-0 text-amber-700" aria-hidden />
        <div className="min-w-0">
          {intents.length > 0 ? (
            <>
              <p className="text-sm font-semibold text-amber-900">
                {intents.length} photo{intents.length === 1 ? ' is' : 's are'} not attached to the
                pack yet
              </p>
              <p className="mt-0.5 text-xs text-amber-900 leading-relaxed">
                {intents.length === 1 ? 'It was' : 'They were'} started but never attached —
                usually because the app was closed or lost connection. If the image already
                reached our storage, recovering attaches it without going back to the apartment.
                Captions still saved on this phone are restored at the same time. This pack
                cannot be submitted until each photo is attached or excluded.
              </p>
              {captionCount > 0 ? (
                <p className="mt-1 text-xs font-medium text-amber-900">
                  {captionCount} caption{captionCount === 1 ? '' : 's'} for these photos{' '}
                  {captionCount === 1 ? 'is' : 'are'} still on this phone.
                </p>
              ) : null}
            </>
          ) : (
            <p className="text-sm font-semibold text-amber-900">Recovery finished</p>
          )}
          {allOutcomes.length > 0 ? (
            <p role="status" className="mt-1 text-xs text-amber-900">
              {summary.attached} attached
              {summary.captionsRestored > 0 ? ` · ${summary.captionsRestored} captions restored` : ''}
              {summary.captionsKept > 0
                ? ` · ${summary.captionsKept} captions kept on this phone (check them on the pack report)`
                : ''}
              {summary.missing > 0 ? ` · ${summary.missing} images missing` : ''}
              {summary.failed > 0 ? ` · ${summary.failed} could not be recovered yet` : ''}
            </p>
          ) : null}
        </div>
      </div>

      {intents.length > 0 ? (
        <div className="mt-3">
          <button
            type="button"
            disabled={running || retryIds.length === 0}
            onClick={() => recover(retryIds)}
            className="inline-flex min-h-11 w-full items-center justify-center gap-1.5 rounded-md border border-emerald-400 bg-emerald-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 focus-visible:ring-offset-2 sm:w-auto"
          >
            {running ? (
              <Loader2 size={15} className="animate-spin" aria-hidden />
            ) : (
              <RotateCcw size={15} aria-hidden />
            )}
            {progress
              ? `Recovering… ${progress.done} of ${progress.total}`
              : allOutcomes.length > 0
                ? `Try again for ${retryIds.length} photo${retryIds.length === 1 ? '' : 's'}`
                : `Recover all ${intents.length} photo${intents.length === 1 ? '' : 's'}`}
          </button>
          {running ? (
            <p className="mt-1 text-[11px] text-amber-900">
              Keep this page open. It is safe to tap again later if it stops.
            </p>
          ) : null}
        </div>
      ) : null}

      <ul className="mt-3 space-y-2">
        {intents.map((intent, i) => {
          const o = outcomes[intent.id]
          const st = photoStatusText(o)
          const cap = captions.get(intent.id)
          return (
            <li key={intent.id} className="rounded-md border border-amber-200 bg-white p-2.5 min-w-0">
              <p className="text-xs font-medium text-slate-800">
                Photo {i + 1}
                {intent.createdAt ? (
                  <span className="font-normal text-slate-500">
                    {' '}
                    · started {new Date(intent.createdAt).toLocaleString()}
                  </span>
                ) : null}
              </p>
              <p
                className={`mt-0.5 text-[11px] ${
                  st.tone === 'ok' ? 'text-emerald-700' : st.tone === 'bad' ? 'text-red-700' : 'text-slate-600'
                }`}
              >
                {st.text}
              </p>
              {cap && cap.text !== '' ? (
                <p className="mt-1 break-words text-[11px] text-slate-700">
                  <span className="font-medium">Caption on this phone:</span> {cap.text}
                  {!cap.verified ? (
                    <span className="text-amber-800">
                      {' '}
                      (not applied automatically — {unverifiedReasonText(cap.reason)})
                    </span>
                  ) : null}
                </p>
              ) : null}
              {o?.caption === 'kept_on_device' && o.detail ? (
                <p className="mt-0.5 text-[11px] text-amber-800">{o.detail}</p>
              ) : null}

              <button
                type="button"
                disabled={running}
                onClick={() => recover([intent.id])}
                className="mt-2 inline-flex min-h-10 w-full items-center justify-center gap-1.5 rounded-md border border-emerald-300 bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-900 transition hover:bg-emerald-100 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 focus-visible:ring-offset-2 sm:w-auto"
              >
                <RotateCcw size={13} aria-hidden />
                Recover this photo
              </button>

              <form
                action={discardPrearrivalPhotoIntentAction}
                onSubmit={(e) => {
                  const ok =
                    typeof window === 'undefined' ||
                    window.confirm(
                      'Exclude this photo from the pack? Do this only if recovery said the image ' +
                        'is missing, or you cannot recover it. Your name, the time and your ' +
                        'reason will be recorded.',
                    )
                  if (!ok) e.preventDefault()
                }}
                className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center"
              >
                <input type="hidden" name="property_id" value={propertyId} />
                <input type="hidden" name="photo_id" value={intent.id} />
                <label htmlFor={`reason-${intent.id}`} className="sr-only">
                  Reason for excluding this photo
                </label>
                <input
                  id={`reason-${intent.id}`}
                  name="reason"
                  required
                  maxLength={500}
                  placeholder="Reason (required) — e.g. image missing, cannot recapture"
                  className="w-full min-w-0 rounded-md border border-slate-300 px-2.5 py-1.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900 sm:flex-1"
                />
                <button
                  type="submit"
                  disabled={running}
                  className="inline-flex w-full items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-red-300 bg-white px-3 py-1.5 text-xs font-medium text-red-700 transition hover:bg-red-50 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-600 focus-visible:ring-offset-2 sm:w-auto"
                >
                  Exclude with reason
                </button>
              </form>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
