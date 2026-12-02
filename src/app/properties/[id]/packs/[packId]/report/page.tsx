import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { ArrowLeft, Camera, FileText } from 'lucide-react'
import { SharePdfButton } from '@/components/reports/share-pdf-button'
import {
  PackCaptionField,
  PackCaptionProvider,
  PackCaptionStatusChip,
  PackCaptionSubmit,
  SubmittedCaptionRecovery,
} from '@/components/photos/pack-caption-editor'
import { PackPhotoIssue } from '@/components/photos/pack-photo-issue'
import { loadPackPhotoIssues } from '@/lib/issues/load-pack-photo-issues'
import { getUserContext } from '@/lib/auth/get-user-context'
import {
  THUMB_TTL_SECONDS,
  signEvidencePaths,
} from '@/lib/photos/signed-urls'
import { createClient } from '@/lib/supabase/server'
import { formatDateSAST, formatDateTimeSAST } from '@/lib/ui/datetime'
import { packDateDisplay } from '@/lib/reports/pack-dates'

/**
 * GET /properties/[id]/packs/[packId]/report
 *
 * Pre-arrival Evidence Pack report — per-pack instance.
 *
 * Renders every photo where evidence_pack_id = packId. The pack
 * itself supplies the title, start/submitted timestamps, and
 * staff identities. This is the "shareable record per turnover"
 * the team will WhatsApp owners as proof the apartment was ready.
 *
 * Both draft and submitted packs render here — drafts show a
 * "Draft (in progress)" badge so a printed copy can't be mistaken
 * for a finalised pack.
 *
 * Layout follows the same hybrid we used for the Flag Evidence
 * Report (Red Rabbit header + Report & Run evidence sections);
 * print-friendly via window.print() and the @media print rules
 * in globals.css.
 */

type PackRow = {
  id: string
  property_id: string
  pack_type: string
  status: string
  title: string | null
  notes: string | null
  started_by: string
  started_at: string
  submitted_by: string | null
  submitted_at: string | null
}

type PrePhotoRow = {
  id: string
  storage_path: string
  thumbnail_path: string | null
  notes: string | null
  captured_at: string | null
  uploaded_at: string
  uploaded_by: string
  width: number | null
  height: number | null
}

type ProfileRow = {
  id: string
  full_name: string | null
  email: string | null
}

// Display in Africa/Johannesburg (SAST). DB + Vercel server are UTC,
// so an un-zoned format rendered times two hours behind local.
// Centralised in @/lib/ui/datetime.
function formatDateTime(iso: string | null | undefined): string {
  return formatDateTimeSAST(iso)
}

function formatDateOnly(iso: string | null | undefined): string {
  return formatDateSAST(iso)
}

export default async function PackReportPage({
  params,
}: {
  params: Promise<{ id: string; packId: string }>
}) {
  const ctx = await getUserContext()
  if (!ctx) redirect('/login')
  if (!ctx.company) redirect('/onboard')

  const { id: propertyId, packId } = await params

  const supabase = await createClient()

  const propertyPromise = supabase
    .from('properties')
    .select('id, name, address, unit_reference')
    .eq('id', propertyId)
    .is('deleted_at', null)
    .maybeSingle<{
      id: string
      name: string
      address: string | null
      unit_reference: string | null
    }>()

  const packPromise = supabase
    .from('evidence_packs')
    .select(
      `id, property_id, pack_type, status, title, notes,
       started_by, started_at, submitted_by, submitted_at`,
    )
    .eq('id', packId)
    .is('deleted_at', null)
    .maybeSingle<PackRow>()

  const photosPromise = supabase
    .from('photos')
    .select(
      `id, storage_path, thumbnail_path, notes, captured_at,
       uploaded_at, uploaded_by, width, height`,
    )
    .eq('evidence_pack_id', packId)
    .is('deleted_at', null)
    .order('captured_at', { ascending: true, nullsFirst: false })
    .order('uploaded_at', { ascending: true })
    .returns<PrePhotoRow[]>()

  // Uploader of every photo the server knows for this pack, including ones
  // never attached (upload intents). Device captions left on this phone are
  // shown or used only for the signed-in user's own uploads; a photo with no
  // known uploader is never matched (recovery-captions.ts).
  const intentsPromise = supabase
    .from('photo_upload_intents')
    .select('id, created_by')
    .eq('evidence_pack_id', packId)
    .returns<{ id: string; created_by: string | null }[]>()

  const [{ data: property }, { data: pack }, { data: photos }, { data: intentRows }] =
    await Promise.all([propertyPromise, packPromise, photosPromise, intentsPromise])

  if (!property || !pack) notFound()
  if (pack.property_id !== propertyId) notFound()

  const photoRows = photos ?? []

  // Thumbs only — masters served via the on-demand view route.
  const thumbPaths = photoRows
    .map((p) => p.thumbnail_path)
    .filter((p): p is string => Boolean(p))
  const thumbUrls =
    thumbPaths.length > 0
      ? await signEvidencePaths(thumbPaths, THUMB_TTL_SECONDS)
      : {}

  const profileIds = Array.from(
    new Set<string>([
      pack.started_by,
      pack.submitted_by ?? '',
      ...photoRows.map((p) => p.uploaded_by),
    ].filter(Boolean)),
  )
  let profiles: ProfileRow[] = []
  if (profileIds.length > 0) {
    const { data } = await supabase
      .from('profiles')
      .select('id, full_name, email')
      .in('id', profileIds)
      .returns<ProfileRow[]>()
    profiles = data ?? []
  }
  const nameById = new Map<string, string>()
  for (const p of profiles) {
    nameById.set(p.id, p.full_name?.trim() || p.email || 'User')
  }

  const subtitle = [property.unit_reference, property.address]
    .filter(Boolean)
    .join(' · ')

  const generatedAt = new Date()
  const reportId = `PA-${pack.id.slice(0, 8).toUpperCase()}`
  const isDraft = pack.status === 'draft'
  const startedByName = nameById.get(pack.started_by) ?? 'Unknown'
  const submittedByName = pack.submitted_by
    ? (nameById.get(pack.submitted_by) ?? 'Unknown')
    : null

  // Dated by SUBMISSION (South Africa time); the draft-creation default
  // title is replaced for display, a custom title is kept. See pack-dates.
  const dates = packDateDisplay({
    status: pack.status,
    title: pack.title,
    startedAt: pack.started_at,
    submittedAt: pack.submitted_at,
  })
  const shareTitle = dates.heading

  // Caption durability (P0, 22 Oct 2026): the editor seeds from these
  // server-confirmed captions and restores any unspent device drafts over
  // them. See PackCaptionProvider for the full contract.
  const serverNotes: Record<string, string | null> = Object.fromEntries(
    photoRows.map((p) => [p.id, p.notes]),
  )

  // Issues already reported from this draft pack's photos (read-only; an
  // empty result if the feature's table isn't there yet).
  const issuesByPhoto = isDraft
    ? await loadPackPhotoIssues(supabase, ctx.company.id, photoRows.map((p) => p.id))
    : {}

  const page = (
    <div className="min-h-screen bg-white text-slate-900 print:bg-white overflow-x-clip">
      <div className="print:hidden sticky top-0 z-10 bg-white/95 backdrop-blur border-b border-slate-200">
        <div className="max-w-4xl mx-auto px-6 py-3 flex items-center justify-between gap-3 flex-wrap">
          <Link
            href={`/properties/${property.id}`}
            className="inline-flex items-center gap-1.5 text-sm text-slate-600 hover:text-slate-900 transition"
          >
            <ArrowLeft size={14} aria-hidden />
            Back to apartment
          </Link>
          <div className="flex items-center gap-2 flex-wrap">
            {/* The report page has ONE submit control (the Save-captions-and-
                submit section at the bottom). The header shows the truthful
                caption sync state instead of a second, caption-blind Submit. */}
            {isDraft ? <PackCaptionStatusChip /> : null}
            {!isDraft ? (
              <SharePdfButton
                prepareUrl={`/properties/${property.id}/packs/${pack.id}/report/prepare`}
                shareTitle={shareTitle}
              />
            ) : null}
          </div>
        </div>
      </div>

      <article className="max-w-4xl mx-auto px-6 py-8 print:p-0 print:max-w-none">
        <header className="rounded-t-md bg-slate-900 text-white px-6 py-5 print:rounded-none print:bg-slate-900">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-6">
            <div className="min-w-0">
              <p className="text-[11px] uppercase tracking-wider text-white/60">
                {ctx.company.name}
              </p>
              <div className="flex flex-wrap items-center gap-2 mt-0.5">
                <h1 className="text-2xl font-semibold tracking-tight break-normal">
                  {dates.heading}
                </h1>
                {isDraft ? (
                  <span className="inline-flex shrink-0 items-center whitespace-nowrap px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider rounded bg-amber-400 text-slate-900">
                    Draft
                  </span>
                ) : null}
              </div>
              <p className="text-sm text-white/80 mt-1 truncate">
                {property.name}
                {subtitle ? <span className="text-white/60"> — {subtitle}</span> : null}
              </p>
              <p className="text-sm font-semibold text-white mt-2">
                {isDraft ? dates.draftCreatedLine ?? 'Draft' : dates.submittedLine}
              </p>
            </div>
            <div className="text-left text-xs text-white/80 shrink-0 sm:text-right">
              <p>
                <span className="text-white/60">Generated</span>{' '}
                {formatDateOnly(generatedAt.toISOString())}
              </p>
              <p className="mt-0.5">
                <span className="text-white/60">Report ID</span> {reportId}
              </p>
            </div>
          </div>
        </header>

        {isDraft ? (
          <div className="border border-t-0 border-amber-300 bg-amber-50 px-6 py-3 print:hidden">
            <p className="text-sm text-amber-900">
              <span className="font-semibold">This pack is still a draft.</span>{' '}
              Edit captions below, then tap{' '}
              <span className="font-semibold">Save captions and submit pack</span>{' '}
              at the bottom of this page. Submitted packs become an immutable
              record. Photos can&rsquo;t be removed from a pre-arrival pack one by
              one &mdash; if the wrong photos are in it, discard the draft from the
              property page and start a new pack.
            </p>
          </div>
        ) : null}

        <section className="border border-t-0 border-slate-200 print:border-slate-300">
          <div className="px-6 py-4 bg-slate-50 border-b border-slate-200 print:bg-slate-50">
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-700">
              Pack Summary
            </h2>
          </div>
          <table className="w-full table-fixed text-sm border-collapse">
            <tbody>
              <tr className="border-b border-slate-200">
                <th className="text-left text-xs font-semibold text-slate-600 uppercase tracking-wider break-normal px-6 py-3 w-2/5 sm:w-1/4 bg-white">
                  Apartment
                </th>
                <td className="px-6 py-3 bg-white">{property.name}</td>
              </tr>
              {subtitle ? (
                <tr className="border-b border-slate-200">
                  <th className="text-left text-xs font-semibold text-slate-600 uppercase tracking-wider break-normal px-6 py-3 bg-slate-50/60">
                    Address
                  </th>
                  <td className="px-6 py-3 bg-slate-50/60">{subtitle}</td>
                </tr>
              ) : null}
              <tr className="border-b border-slate-200">
                <th className="text-left text-xs font-semibold text-slate-600 uppercase tracking-wider break-normal px-6 py-3 bg-white">
                  Status
                </th>
                <td className="px-6 py-3 bg-white">
                  {isDraft ? (
                    <span className="inline-flex items-center px-2 py-0.5 text-xs font-bold uppercase tracking-wider rounded bg-amber-100 text-amber-900 border border-amber-300">
                      Draft (in progress)
                    </span>
                  ) : (
                    <span className="inline-flex items-center px-2 py-0.5 text-xs font-bold uppercase tracking-wider rounded bg-emerald-100 text-emerald-900 border border-emerald-300">
                      Submitted
                    </span>
                  )}
                </td>
              </tr>
              {!isDraft ? (
                <tr className="border-b border-slate-200">
                  <th className="text-left text-xs font-semibold text-slate-600 uppercase tracking-wider break-normal px-6 py-3 bg-slate-50/60">
                    Submitted
                  </th>
                  <td className="px-6 py-3 bg-slate-50/60 font-medium">
                    {dates.submittedAtText ?? 'Time not recorded'}
                    {submittedByName ? (
                      <span className="text-slate-500 font-normal"> — by {submittedByName}</span>
                    ) : null}
                  </td>
                </tr>
              ) : null}
              <tr className="border-b border-slate-200">
                <th className="text-left text-xs font-semibold text-slate-600 uppercase tracking-wider break-normal px-6 py-3 bg-white">
                  Draft created
                </th>
                <td className="px-6 py-3 bg-white text-slate-600">
                  {dates.draftCreatedText ?? '—'}
                  <span className="text-slate-500"> — by {startedByName}</span>
                </td>
              </tr>
              <tr>
                <th className="text-left text-xs font-semibold text-slate-600 uppercase tracking-wider break-normal px-6 py-3 bg-slate-50/60">
                  Photos in pack
                </th>
                <td className="px-6 py-3 bg-slate-50/60">
                  <span className="font-medium">{photoRows.length}</span>{' '}
                  photo{photoRows.length === 1 ? '' : 's'}
                </td>
              </tr>
              {pack.notes ? (
                <tr className="border-t border-slate-200">
                  <th className="text-left text-xs font-semibold text-slate-600 uppercase tracking-wider break-normal px-6 py-3 bg-white align-top">
                    Notes
                  </th>
                  <td className="px-6 py-3 bg-white whitespace-pre-wrap">
                    {pack.notes}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </section>

        <section className="mt-8">
          <div className="flex items-center justify-between border-b-2 border-slate-900 pb-2 mb-1">
            <h2 className="text-lg font-bold uppercase tracking-wider text-slate-900">
              Evidence
            </h2>
            <p className="text-xs text-slate-600">
              {photoRows.length} photo{photoRows.length === 1 ? '' : 's'}
            </p>
          </div>

          {photoRows.length === 0 ? (
            <div className="mt-6 border border-dashed border-slate-300 rounded-md p-8 text-center print:border-slate-400">
              <Camera size={20} className="mx-auto text-slate-400 mb-2" aria-hidden />
              <p className="text-sm text-slate-600">
                No photos in this pack yet.
              </p>
              <Link
                href={`/properties/${property.id}`}
                className="mt-3 inline-flex items-center gap-1.5 text-sm text-slate-700 hover:underline print:hidden"
              >
                <ArrowLeft size={14} aria-hidden />
                Back to apartment to capture
              </Link>
            </div>
          ) : (
            <ol className="mt-4 space-y-6">
              {photoRows.map((photo, idx) => {
                const thumbUrl = photo.thumbnail_path
                  ? thumbUrls[photo.thumbnail_path]
                  : undefined
                const uploader = nameById.get(photo.uploaded_by) ?? 'Unknown'
                const capturedDisplay = photo.captured_at ?? photo.uploaded_at
                return (
                  <li
                    key={photo.id}
                    className="border border-slate-200 rounded-md overflow-hidden print:rounded-none print:break-inside-avoid"
                  >
                    <div className="px-5 py-3 border-b border-slate-200 bg-slate-50 print:bg-slate-50">
                      <div className="flex items-baseline justify-between gap-3">
                        <p className="text-sm font-semibold text-slate-900">
                          Photo {idx + 1} of {photoRows.length}
                        </p>
                        <p className="text-xs text-slate-600">
                          {formatDateTime(capturedDisplay)}
                        </p>
                      </div>
                    </div>
                    <div className="bg-slate-50 print:bg-white">
                      {thumbUrl ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={thumbUrl}
                          alt={photo.notes ?? `Pre-arrival photo ${idx + 1}`}
                          loading="lazy"
                          className="block mx-auto max-h-[60vh] print:max-h-[80vh] w-auto"
                        />
                      ) : (
                        <div className="h-64 flex items-center justify-center text-sm text-slate-500">
                          Image unavailable
                        </div>
                      )}
                    </div>
                    <div className="px-5 py-3 text-sm">
                      {isDraft ? (
                        // Pack is still a draft — inline caption editor.
                        // Submitted packs render the caption as static text below.
                        // The print:hidden wrapper hides the editor controls when
                        // printing so saved PDFs show the rendered caption only.
                        <div className="print:hidden flex flex-col gap-2">
                          {/* P0 caption durability: no per-photo "Save caption"
                              button. Every keystroke is stored on the device
                              and autosaved; the one submit action at the
                              bottom saves ALL captions and finalises in a
                              single server transaction. */}
                          <PackCaptionField photoId={photo.id} />
                          <p className="text-xs text-slate-500">
                            Captured {formatDateTime(capturedDisplay)} ·
                            Uploaded by {uploader}
                          </p>
                          <PackPhotoIssue
                            propertyId={propertyId}
                            photoId={photo.id}
                            photoNumber={idx + 1}
                            thumbUrl={thumbUrl}
                            initialIssues={issuesByPhoto[photo.id] ?? []}
                          />
                        </div>
                      ) : null}
                      {/* Rendered caption — visible on both screen and
                          print for submitted packs; print-only for draft
                          packs (so the saved PDF shows the captions
                          without the editor UI). */}
                      <div className={isDraft ? 'hidden print:block' : ''}>
                        {photo.notes ? (
                          <p className="text-slate-800 leading-relaxed whitespace-pre-wrap">
                            {photo.notes}
                          </p>
                        ) : (
                          <p className="text-slate-400 italic">No caption.</p>
                        )}
                        <p className="text-xs text-slate-500 mt-2">
                          Captured {formatDateTime(capturedDisplay)} · Uploaded by {uploader}
                        </p>
                      </div>

                      {/* rev 6: NO per-photo removal control. The database
                          refuses soft-deleting a pre-arrival pack photo (the
                          pack guard), so the old form could only ever fail.
                          A wrong pack is discarded as a whole instead. */}
                    </div>
                  </li>
                )
              })}
            </ol>
          )}
        </section>

        {/* Bottom-of-page Submit affordance for draft packs.
            Reaches the user after they've scrolled through every
            photo and added captions, so it's the natural next
            action. Hidden in print (the submit button shouldn't
            appear in the PDF). */}
        {isDraft ? (
          <div className="mt-8 rounded-md border border-emerald-300 bg-emerald-50 p-5 print:hidden">
            <h3 className="text-sm font-semibold text-emerald-900">
              Ready to submit?
            </h3>
            <p className="text-sm text-emerald-800 mt-1 leading-relaxed">
              Submitting saves every caption on this page and finalises the
              pack in one step — there are no individual save buttons.
              Submitted packs move into the apartment&rsquo;s history and
              become an immutable record. After submit, a new pre-arrival pack
              can be started for the next turnover.
            </p>
            <div className="mt-3">
              <PackCaptionSubmit photoCount={photoRows.length} />
            </div>
          </div>
        ) : null}

        <footer className="mt-10 pt-4 border-t border-slate-300 text-xs text-slate-500 flex flex-wrap items-center justify-between gap-3 print:mt-12">
          <p className="inline-flex items-center gap-1.5">
            <FileText size={12} aria-hidden />
            Generated by STR Operations App
          </p>
          <p>
            {ctx.company.name} · {reportId} · {formatDateTime(generatedAt.toISOString())}
          </p>
        </footer>
      </article>
    </div>
  )

  // Drafts get the caption editor context (device-durable drafts + autosave +
  // the single save-and-submit action). Submitted packs render the immutable
  // record with NO editing machinery — only the read-only device-draft
  // recovery panel (rev 5), which compares this device's leftovers with the
  // final captions, clears only proven-identical drafts, and never calls the
  // server.
  // Current sign-in + per-photo server uploader: attached photos'
  // uploaded_by wins over the intent's created_by.
  const uploaderById: Record<string, string | null> = {
    ...Object.fromEntries((intentRows ?? []).map((r) => [r.id, r.created_by])),
    ...Object.fromEntries(photoRows.map((p) => [p.id, p.uploaded_by])),
  }
  const deviceScope = { userId: ctx.user.id, companyId: ctx.company.id, uploaderById }
  // Keyed by the sign-in: a different user or company REMOUNTS the device
  // caption UI, so no text held in React state survives a switch.
  const signInKey = `${ctx.user.id}:${ctx.company.id}`
  if (!isDraft) {
    return (
      <>
        <SubmittedCaptionRecovery
          key={signInKey}
          propertyId={property.id}
          packId={pack.id}
          serverNotes={serverNotes}
          deviceScope={deviceScope}
        />
        {page}
      </>
    )
  }
  return (
    <PackCaptionProvider
      key={signInKey}
      propertyId={property.id}
      packId={pack.id}
      serverNotes={serverNotes}
      deviceScope={deviceScope}
    >
      {page}
    </PackCaptionProvider>
  )
}
