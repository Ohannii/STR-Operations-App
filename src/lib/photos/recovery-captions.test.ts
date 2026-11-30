import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { memoryKV, type MemoryKV } from './caption-journal-test-kv'
import {
  clearNoteShadowIfIdentity,
  readNoteShadows,
  shadowKey,
  writeNoteShadow,
} from './capture-note-shadow'
import { canonicalCaption } from './caption-canonical'
import { discardDeviceCaptions } from './caption-drafts'
import {
  applySubmittedCaptureRecovery,
  classifyRecoverError,
  deviceCaptionsForPack,
  runRecoverAll,
  summarizeRecovery,
  unresolvedDeviceCaptions,
  type CaptionSaveResult,
  type RecoverCallResult,
  type RecoveryScope,
} from './recovery-captions'

/**
 * Regression tests for the 30 Nov 2026 incident: a 45-photo pack rescued
 * through per-photo recovery, which took nothing from the device, so every
 * capture caption was dropped. Ids, users and captions here are synthetic.
 */

const PACK = 'pack-1'
const SCOPE: RecoveryScope = { packId: PACK, userId: 'u-1', companyId: 'c-1', propertyId: 'p-1' }

function ids(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `photo-${String(i + 1).padStart(2, '0')}`)
}

/** The server as the RPCs see it: intents + photos.notes. */
class FakeServer {
  readonly photos = new Map<string, { state: 'pending' | 'completed'; bytes: boolean; notes: string | null }>()
  recoverCalls = 0
  saveCalls = 0
  inFlight = 0
  maxInFlight = 0
  /** photoIds whose recover call fails (retryable) on the NEXT attempt only. */
  failOnce = new Set<string>()
  /** photoIds whose caption save fails (retryable) on the NEXT attempt only. */
  saveFailOnce = new Set<string>()
  /** recover never answers (the page was killed / socket hung). */
  hang = new Set<string>()

  constructor(photoIds: string[], missing: string[] = []) {
    for (const id of photoIds) this.photos.set(id, { state: 'pending', bytes: !missing.includes(id), notes: null })
  }

  recover = async (photoId: string): Promise<RecoverCallResult> => {
    this.recoverCalls += 1
    this.inFlight += 1
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight)
    try {
      await new Promise((r) => setTimeout(r, 1))
      if (this.hang.has(photoId)) await new Promise(() => undefined)
      if (this.failOnce.delete(photoId)) {
        return { ok: false, kind: 'failed', error: 'Could not recover this photo right now. Try again.', retryable: true }
      }
      const p = this.photos.get(photoId)
      if (!p) return { ok: false, kind: 'failed', error: 'no intent', retryable: false }
      if (!p.bytes) return { ok: false, kind: 'missing', error: 'missing', retryable: false }
      if (p.state === 'completed') return { ok: true, outcome: 'already_completed' }
      p.state = 'completed'
      return { ok: true, outcome: 'recovered' }
    } finally {
      this.inFlight -= 1
    }
  }

  saveCaption = async (photoId: string, note: string, expected: string): Promise<CaptionSaveResult> => {
    this.saveCalls += 1
    if (this.saveFailOnce.delete(photoId)) return { ok: false, error: 'network', retryable: true }
    const p = this.photos.get(photoId)
    if (!p || p.state !== 'completed') return { ok: false, error: 'no photo', retryable: false }
    if (canonicalCaption(p.notes) !== expected) {
      return { ok: false, code: 'stale', error: 'stale', retryable: false, serverNotes: p.notes }
    }
    p.notes = note === '' ? null : note
    return { ok: true }
  }
}

let editSeq = 0
function shadow(
  kv: MemoryKV,
  photoId: string,
  note: string | null,
  over: Partial<{ userId: string; companyId: string; propertyId: string }> = {},
) {
  editSeq += 1
  writeNoteShadow(
    PACK,
    {
      photoId,
      note,
      v: 1_000 + editSeq,
      editId: `edit-${editSeq}`,
      userId: over.userId ?? SCOPE.userId,
      companyId: over.companyId ?? SCOPE.companyId,
      propertyId: over.propertyId ?? SCOPE.propertyId,
    },
    kv,
  )
}

function deps(server: FakeServer, kv: MemoryKV, list: string[], extra: Partial<Parameters<typeof runRecoverAll>[0]> = {}) {
  const progress: number[] = []
  return {
    progress,
    d: {
      ids: list,
      recover: server.recover,
      captionFor: (id: string) => deviceCaptionsForPack(SCOPE, {}, kv).get(id) ?? null,
      saveCaption: server.saveCaption,
      clearCaption: (c: { photoId: string; editId: string }) => clearNoteShadowIfIdentity(PACK, c.photoId, c.editId, kv),
      onProgress: (done: number) => progress.push(done),
      ...extra,
    },
  }
}

describe('Recover all — 45-photo pack (the incident)', () => {
  it('attaches all 45 and restores all 45 verified device captions, bounded concurrency, full progress', async () => {
    const list = ids(45)
    const server = new FakeServer(list)
    const kv = memoryKV()
    for (const id of list) shadow(kv, id, `Caption for ${id}`)

    const { d, progress } = deps(server, kv, list)
    const out = await runRecoverAll(d)
    const s = summarizeRecovery(out)

    expect(s).toMatchObject({ attached: 45, missing: 0, failed: 0, captionsRestored: 45, captionsKept: 0 })
    expect(s.retryIds).toEqual([])
    for (const id of list) expect(server.photos.get(id)!.notes).toBe(`Caption for ${id}`)
    expect(readNoteShadows(PACK, kv)).toEqual([]) // cleared only after the server confirmed
    expect(server.maxInFlight).toBeLessThanOrEqual(3)
    expect(progress).toHaveLength(45)
    expect(progress.at(-1)).toBe(45)
    expect(out.map((o) => o.photoId)).toEqual(list) // input order
  })
})

describe('device caption shadows present / absent / lost queue records', () => {
  it('absent shadows: photos are still attached, nothing is invented', async () => {
    const list = ids(5)
    const server = new FakeServer(list)
    const kv = memoryKV()
    const out = await runRecoverAll(deps(server, kv, list).d)
    expect(out.every((o) => o.status === 'attached' && o.caption === 'none')).toBe(true)
    expect(server.saveCalls).toBe(0)
    for (const id of list) expect(server.photos.get(id)!.notes).toBeNull()
  })

  it('lost local queue records: the localStorage shadow alone is enough (no IndexedDB involved)', async () => {
    // The orphan panel only lists photos with NO queue record on this device,
    // so recovery must never depend on one.
    const list = ids(3)
    const server = new FakeServer(list)
    const kv = memoryKV()
    shadow(kv, list[0], 'Stain on left pillow')
    shadow(kv, list[2], 'Balcony door scratched')
    const out = await runRecoverAll(deps(server, kv, list).d)
    expect(out.map((o) => o.caption)).toEqual(['restored', 'none', 'restored'])
    expect(server.photos.get(list[0])!.notes).toBe('Stain on left pillow')
    expect(server.photos.get(list[1])!.notes).toBeNull()
  })

  it('unverified shadows are never applied and never removed', async () => {
    const list = ids(4)
    const server = new FakeServer(list)
    const kv = memoryKV()
    shadow(kv, list[0], 'other user', { userId: 'u-2' })
    shadow(kv, list[1], 'other company', { companyId: 'c-2' })
    shadow(kv, list[2], 'other apartment', { propertyId: 'p-2' })
    shadow(kv, list[3], 'right person')
    const uploaders = { [list[3]]: 'u-9' } // uploaded by someone else
    const out = await runRecoverAll(
      deps(server, kv, list, {
        captionFor: (id) => deviceCaptionsForPack(SCOPE, uploaders, kv).get(id) ?? null,
      }).d,
    )
    expect(out.map((o) => o.caption)).toEqual(['kept_on_device', 'kept_on_device', 'kept_on_device', 'kept_on_device'])
    expect(server.saveCalls).toBe(0)
    expect(readNoteShadows(PACK, kv)).toHaveLength(4)
    const reasons = [...deviceCaptionsForPack(SCOPE, uploaders, kv).values()].map((c) => c.reason).sort()
    expect(reasons).toEqual(['not_uploader', 'other_company', 'other_property', 'other_user'])
  })

  it('a shadow whose key names a different photo is never trusted', () => {
    const kv = memoryKV()
    shadow(kv, 'photo-01', 'real')
    // corrupt: key for photo-02 holding photo-01's record
    kv.setItem(shadowKey(PACK, 'photo-02'), kv.getItem(shadowKey(PACK, 'photo-01'))!.replace('edit-', 'zedit-'))
    const caps = deviceCaptionsForPack(SCOPE, {}, kv)
    expect([...caps.keys()]).toEqual(['photo-01'])
    expect(caps.get('photo-01')!.text).toBe('real')
  })
})

describe('partial failure in Recover all', () => {
  it('isolates each photo: failures, missing images and caption-save failures are reported, nothing else stops', async () => {
    const list = ids(10)
    const server = new FakeServer(list, [list[3]]) // photo 4 genuinely missing
    const kv = memoryKV()
    for (const id of list) shadow(kv, id, `C ${id}`)
    server.failOnce.add(list[1])
    server.saveFailOnce.add(list[6])

    const out = await runRecoverAll(deps(server, kv, list).d)
    const byId = Object.fromEntries(out.map((o) => [o.photoId, o]))
    expect(byId[list[1]]).toMatchObject({ status: 'failed', caption: 'not_attempted', retryable: true })
    expect(byId[list[3]]).toMatchObject({ status: 'missing', caption: 'not_attempted', retryable: false })
    expect(byId[list[6]]).toMatchObject({ status: 'attached', caption: 'kept_on_device', retryable: true })
    const s = summarizeRecovery(out)
    expect(s).toMatchObject({ attached: 8, missing: 1, failed: 1, captionsRestored: 7, captionsKept: 1 })
    expect(s.retryIds.sort()).toEqual([list[1], list[6]].sort())
    // Every caption not confirmed by the server is still on the device.
    const left = readNoteShadows(PACK, kv).map((x) => x.photoId).sort()
    expect(left).toEqual([list[1], list[3], list[6]].sort())

    // Retry exactly the retryable ones: completes, nothing duplicated.
    const again = await runRecoverAll(deps(server, kv, s.retryIds).d)
    expect(again.every((o) => o.status === 'attached' && o.caption === 'restored')).toBe(true)
    expect(server.photos.get(list[1])!.notes).toBe(`C ${list[1]}`)
    expect(server.photos.get(list[6])!.notes).toBe(`C ${list[6]}`)
    expect(readNoteShadows(PACK, kv).map((x) => x.photoId)).toEqual([list[3]]) // missing image: caption kept
  })

  it('a hung server call becomes a retryable failure (bounded), not a stuck run', async () => {
    const list = ids(3)
    const server = new FakeServer(list)
    const kv = memoryKV()
    shadow(kv, list[1], 'kept')
    server.hang.add(list[1])
    const out = await runRecoverAll(deps(server, kv, list, { callTimeoutMs: 20 }).d)
    expect(out[1]).toMatchObject({ status: 'failed', retryable: true })
    expect(out[0].status).toBe('attached')
    expect(readNoteShadows(PACK, kv)).toHaveLength(1)
  })
})

describe('duplicate recovery attempts are idempotent', () => {
  it('duplicate ids in one run are processed once', async () => {
    const list = ids(3)
    const server = new FakeServer(list)
    const kv = memoryKV()
    shadow(kv, list[0], 'one')
    const out = await runRecoverAll(deps(server, kv, [list[0], list[0], list[1], list[2], list[1]]).d)
    expect(out.map((o) => o.photoId)).toEqual(list)
    expect(server.recoverCalls).toBe(3)
    expect(server.saveCalls).toBe(1)
  })

  it('a second full run is safe: already_completed, no caption rewritten', async () => {
    const list = ids(6)
    const server = new FakeServer(list)
    const kv = memoryKV()
    for (const id of list) shadow(kv, id, `first ${id}`)
    await runRecoverAll(deps(server, kv, list).d)
    const savesAfterFirst = server.saveCalls
    const second = await runRecoverAll(deps(server, kv, list).d)
    expect(second.every((o) => o.status === 'attached' && o.caption === 'none')).toBe(true)
    expect(server.saveCalls).toBe(savesAfterFirst)
    for (const id of list) expect(server.photos.get(id)!.notes).toBe(`first ${id}`)
  })

  it('never overwrites a caption the server already holds (compare-and-set against blank)', async () => {
    const list = ids(2)
    const server = new FakeServer(list)
    server.photos.get(list[0])!.state = 'completed'
    server.photos.get(list[0])!.notes = 'Typed on the report'
    server.photos.get(list[1])!.state = 'completed'
    server.photos.get(list[1])!.notes = 'Same text'
    const kv = memoryKV()
    shadow(kv, list[0], 'Older capture caption')
    shadow(kv, list[1], 'Same text')
    const out = await runRecoverAll(deps(server, kv, list).d)
    expect(out[0]).toMatchObject({ caption: 'kept_on_device', retryable: false })
    expect(server.photos.get(list[0])!.notes).toBe('Typed on the report')
    expect(out[1].caption).toBe('restored') // identical: proven, device copy may go
    expect(readNoteShadows(PACK, kv).map((s) => s.photoId)).toEqual([list[0]])
  })
})

describe('interrupted Android session and reload', () => {
  it('a run killed part-way is finished by a fresh run on reload, from device storage + server only', async () => {
    const list = ids(45)
    const server = new FakeServer(list)
    const kv = memoryKV() // localStorage survives the kill
    for (const id of list) shadow(kv, id, `cap ${id}`)

    // Session 1: the app is killed after ~20 photos — simulated by every
    // later call hanging (no answer ever arrives) under a short deadline.
    const later = new Set(list.slice(20))
    for (const id of later) server.hang.add(id)
    const first = await runRecoverAll(deps(server, kv, list, { callTimeoutMs: 15 }).d)
    expect(first.filter((o) => o.status === 'attached')).toHaveLength(20)
    expect(readNoteShadows(PACK, kv)).toHaveLength(25)

    // Reload: no in-memory state survives. The page lists the still-pending
    // intents (server truth) and reads captions from the device again.
    server.hang.clear()
    const stillPending = list.filter((id) => server.photos.get(id)!.state === 'pending')
    expect(stillPending).toHaveLength(25)
    const second = await runRecoverAll(deps(server, kv, stillPending).d)
    expect(summarizeRecovery(second)).toMatchObject({ attached: 25, captionsRestored: 25, failed: 0 })
    for (const id of list) expect(server.photos.get(id)!.notes).toBe(`cap ${id}`)
    expect(readNoteShadows(PACK, kv)).toEqual([])
  })

  it('recovery whose answer was lost: the next run sees already_completed and still restores the caption', async () => {
    const list = ids(1)
    const server = new FakeServer(list)
    const kv = memoryKV()
    shadow(kv, list[0], 'kept until confirmed')
    server.photos.get(list[0])!.state = 'completed' // RPC ran, response lost
    const out = await runRecoverAll(deps(server, kv, list).d)
    expect(out[0]).toMatchObject({ status: 'attached', caption: 'restored' })
    expect(server.photos.get(list[0])!.notes).toBe('kept until confirmed')
  })
})

describe('submit guard', () => {
  it('blocks on any device caption that differs from the editor; equal text is resolved', () => {
    const kv = memoryKV()
    shadow(kv, 'a', 'Device text')
    shadow(kv, 'b', 'Same')
    shadow(kv, 'c', 'Not in pack')
    shadow(kv, 'd', 'Other user', { userId: 'u-2' })
    const caps = deviceCaptionsForPack(SCOPE, {}, kv)
    const editor: Record<string, string> = { a: '', b: 'Same ', d: '' }
    const out = unresolvedDeviceCaptions(caps, ['a', 'b', 'd'], (id) => editor[id] ?? '')
    expect(out.map((o) => o.photoId)).toEqual(['a', 'd'])
    expect(out.find((o) => o.photoId === 'd')!.verified).toBe(false)
    // After "use the caption from this phone", the editor holds the same text.
    editor.a = 'Device text'
    expect(unresolvedDeviceCaptions(caps, ['a', 'b'], (id) => editor[id] ?? '')).toEqual([])
  })
})

describe('submitted pack: device capture captions', () => {
  it('clears only proven-identical copies; shows the rest; explicit discard removes exactly what was shown', () => {
    const kv = memoryKV()
    shadow(kv, 'a', 'Delivered')
    shadow(kv, 'b', 'Lost caption')
    shadow(kv, 'gone', 'Photo not in pack')
    const items = applySubmittedCaptureRecovery(PACK, { a: 'Delivered', b: null }, kv)
    expect(items.map((i) => [i.photoId, i.kind, i.local, i.server])).toEqual([
      ['b', 'differs', 'Lost caption', ''],
      ['gone', 'not_in_pack', 'Photo not in pack', null],
    ])
    expect(readNoteShadows(PACK, kv).map((s) => s.photoId).sort()).toEqual(['b', 'gone'])
    // Opening the report again changes nothing.
    expect(applySubmittedCaptureRecovery(PACK, { a: 'Delivered', b: null }, kv)).toHaveLength(2)
    discardDeviceCaptions(items, kv)
    expect(readNoteShadows(PACK, kv)).toEqual([])
  })
})

describe('recover RPC error classification', () => {
  it('only the missing-object answer means "image missing"', () => {
    expect(
      classifyRecoverError({
        code: '23514',
        message: 'the original image for this photo is not in storage — it must be recaptured',
      }),
    ).toMatchObject({ kind: 'missing', retryable: false })
    expect(classifyRecoverError({ code: '22023', message: 'photo intent x was discarded' })).toMatchObject({
      kind: 'failed',
      retryable: false,
    })
    expect(classifyRecoverError({ code: '22023', message: 'pack x is not a draft' })).toMatchObject({
      kind: 'failed',
      retryable: false,
    })
    expect(classifyRecoverError({ code: '08006', message: 'connection failure' })).toMatchObject({
      kind: 'failed',
      retryable: true,
    })
    expect(classifyRecoverError({ code: '23514', message: 'pack scope mismatch' })).toMatchObject({
      kind: 'failed',
    })
  })
})

describe('source contracts (wiring)', () => {
  const root = join(__dirname, '..', '..')
  // Windows checkouts use CRLF (core.autocrlf=true): compare on LF.
  const read = (p: string) => readFileSync(join(root, p), 'utf8').replace(/\r\n/g, '\n')

  it('the recovery panel no longer claims photos were never stored, and offers Recover all', () => {
    const panel = read('components/photos/unresolved-intents-panel.tsx')
    expect(panel).not.toMatch(/never stored/i)
    expect(panel).not.toMatch(/never finished saving/i)
    expect(panel).not.toMatch(/It was NOT saved and cannot be recovered/)
    expect(panel).toContain('Recover all')
    expect(panel).toContain('runRecoverAll')
    expect(panel).toContain('saveDraftPhotoCaptionAction')
    expect(panel).toContain('clearNoteShadowIfIdentity')
    expect(panel).toMatch(/Image missing/)
  })

  it('the recover action returns a result (no per-photo redirect) and classifies errors', () => {
    const actions = read('app/properties/[id]/packs/actions.ts')
    const start = actions.indexOf('export async function recoverPrearrivalPhotoAction')
    expect(start).toBeGreaterThan(-1)
    const body = actions.slice(start, actions.indexOf('\n}\n', start))
    expect(body).not.toContain('redirect(')
    expect(body).toContain('classifyRecoverError')
    expect(actions).not.toContain('recoverPrearrivalPhotoIntentAction')
  })

  it('the draft report submit is blocked by unresolved device captions', () => {
    const editor = read('components/photos/pack-caption-editor.tsx')
    expect(editor).toMatch(/const blocked = page\.blocking \|\| queueBlocked \|\| deviceBlocked \|\| submitting/)
    // The submit handler itself re-checks at tap time (not only the button).
    const submitStart = editor.indexOf('const submit = useCallback(')
    const submitHead = editor.slice(submitStart, editor.indexOf('submittingRef.current = true', submitStart))
    expect(submitHead).toContain('unresolvedDeviceCaptions(deviceCaps')
    expect(submitHead).toContain('setSubmitError(DEVICE_CAPTIONS_BLOCK_MESSAGE)')
    expect(editor).toContain('applySubmittedCaptureRecovery(packId, serverNotes)')
    const report = read('app/properties/[id]/packs/[packId]/report/page.tsx')
    expect(report).toContain('deviceScope={{')
  })

  it('the property page passes the viewer scope and each intent uploader to the panel', () => {
    const page = read('app/properties/[id]/page.tsx')
    expect(page).toContain("select('id, created_at, created_by')")
    expect(page).toContain('createdBy: r.created_by')
    expect(page).toMatch(/<UnresolvedIntentsPanel[\s\S]*?userId=\{ctx\.user\.id\}[\s\S]*?companyId=\{ctx\.company\.id\}/)
  })
})
