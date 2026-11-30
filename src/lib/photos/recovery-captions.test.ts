import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { memoryKV, type MemoryKV } from './caption-journal-test-kv'
import { clearNoteShadowIfIdentity, readNoteShadows, shadowKey, writeNoteShadow } from './capture-note-shadow'
import { canonicalCaption } from './caption-canonical'
import { discardDeviceCaptions } from './caption-drafts'
import {
  acknowledgeDeviceCaption,
  classifyRecoverError,
  freshSubmitCheck,
  isDeviceCaptionAcknowledged,
  lookupFromScan,
  parseRecoverRpcData,
  queuedCaptionOf,
  readDeviceCaptions,
  runRecoverAll,
  submittedDeviceCaptionItems,
  summarizeRecovery,
  unresolvedDeviceCaptions,
  type CaptionSaveResult,
  type DeviceScan,
  type QueuedCaption,
  type RecoverAllDeps,
  type RecoverCallResult,
  type RecoveryScope,
} from './recovery-captions'

/**
 * Regression tests for the 30 Nov 2026 incident (a 45-photo pack rescued
 * through per-photo recovery, which took nothing from the device) and for
 * the lead's review of PR #80: both device caption sources, shared-phone
 * privacy, a fresh submit guard, strict RPC results and timeout semantics.
 * Ids, users and captions here are synthetic.
 */

const PACK = 'pack-1'
const A: RecoveryScope = { packId: PACK, userId: 'u-a', companyId: 'c-1', propertyId: 'p-1' }
const B: RecoveryScope = { packId: PACK, userId: 'u-b', companyId: 'c-1', propertyId: 'p-1' }

function ids(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `photo-${String(i + 1).padStart(2, '0')}`)
}

/** Server uploader map: every listed photo uploaded by `user`. */
function uploadedBy(list: readonly string[], user: string): Record<string, string> {
  return Object.fromEntries(list.map((id) => [id, user]))
}

/** The server as the RPCs see it: intents + photos.notes. */
class FakeServer {
  readonly photos = new Map<string, { state: 'pending' | 'completed'; bytes: boolean; notes: string | null }>()
  recoverCalls = 0
  saveCalls = 0
  inFlight = 0
  maxInFlight = 0
  failOnce = new Set<string>()
  saveFailOnce = new Set<string>()
  /** recover never answers. */
  hang = new Set<string>()
  /** recover answers only after `ms`, but still completes on the server. */
  slowRecover = new Map<string, number>()
  /** caption save answers only after `ms`, but still applies on the server. */
  slowSave = new Map<string, number>()

  constructor(photoIds: string[], missing: string[] = []) {
    for (const id of photoIds) this.photos.set(id, { state: 'pending', bytes: !missing.includes(id), notes: null })
  }

  recover = async (photoId: string): Promise<RecoverCallResult> => {
    this.recoverCalls += 1
    this.inFlight += 1
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight)
    try {
      await new Promise((r) => setTimeout(r, this.slowRecover.get(photoId) ?? 1))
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
    const delay = this.slowSave.get(photoId)
    if (delay) await new Promise((r) => setTimeout(r, delay))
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

/** One phone: localStorage (shadows) + the photo-queue IndexedDB store. */
class Phone {
  kv: MemoryKV = memoryKV()
  queue: QueuedCaption[] = []
  queueBroken = false
  queueReads = 0
  private seq = 0

  shadow(photoId: string, note: string | null, who: RecoveryScope = A, pack = PACK, v?: number): string {
    this.seq += 1
    const editId = `edit-${who.userId}-${this.seq}`
    writeNoteShadow(
      pack,
      {
        photoId,
        note,
        v: v ?? 1_000 + this.seq,
        editId,
        userId: who.userId,
        companyId: who.companyId,
        propertyId: who.propertyId,
      },
      this.kv,
    )
    return editId
  }

  queued(photoId: string, note: string | null, who: RecoveryScope = A, over: Partial<QueuedCaption> = {}) {
    this.seq += 1
    this.queue.push(
      queuedCaptionOf({
        id: photoId,
        packId: over.packId ?? PACK,
        userId: who.userId,
        companyId: who.companyId,
        propertyId: who.propertyId,
        note,
        noteEditedAt: over.noteEditedAt ?? 1_000 + this.seq,
        noteEditId: over.noteEditId ?? `qedit-${this.seq}`,
        discardRequested: over.discardRequested,
      }),
    )
  }

  /** A deep snapshot of the queue, to prove nothing mutated it. */
  queueSnapshot(): string {
    return JSON.stringify(this.queue)
  }

  read = async (packId: string): Promise<readonly QueuedCaption[]> => {
    this.queueReads += 1
    if (this.queueBroken) throw new Error('IndexedDB unavailable')
    // Return copies: the reader must never be able to change the store.
    return this.queue.filter((q) => q.packId === packId).map((q) => ({ ...q }))
  }

  scan(scope: RecoveryScope, uploaders: Record<string, string | null>, onlyPhotoId?: string): Promise<DeviceScan> {
    return readDeviceCaptions(scope, uploaders, { readQueue: this.read, storage: this.kv, onlyPhotoId })
  }
}

function deps(
  server: FakeServer,
  phone: Phone,
  list: string[],
  scope: RecoveryScope = A,
  uploaders: Record<string, string | null> = uploadedBy(list, A.userId),
  extra: Partial<RecoverAllDeps> = {},
) {
  const progress: number[] = []
  const d: RecoverAllDeps = {
    ids: list,
    recover: server.recover,
    captionFor: async (id) => lookupFromScan(await phone.scan(scope, uploaders, id), id),
    saveCaption: server.saveCaption,
    clearShadow: (photoId, editId) => clearNoteShadowIfIdentity(PACK, photoId, editId, phone.kv),
    onProgress: (done) => progress.push(done),
    ...extra,
  }
  return { d, progress }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// ----------------------------------------------------------------------------

describe('Recover all — 45-photo pack (the incident)', () => {
  it('attaches all 45 and restores all 45 owner captions, bounded concurrency, full progress', async () => {
    const list = ids(45)
    const server = new FakeServer(list)
    const phone = new Phone()
    for (const id of list) phone.shadow(id, `Caption for ${id}`)

    const { d, progress } = deps(server, phone, list)
    const out = await runRecoverAll(d)
    const s = summarizeRecovery(out)

    expect(s).toMatchObject({ attached: 45, missing: 0, failed: 0, unconfirmed: 0, captionsRestored: 45 })
    expect(s.retryIds).toEqual([])
    for (const id of list) expect(server.photos.get(id)!.notes).toBe(`Caption for ${id}`)
    expect(readNoteShadows(PACK, phone.kv)).toEqual([]) // cleared only after the server confirmed
    expect(server.maxInFlight).toBeLessThanOrEqual(3)
    expect(progress).toHaveLength(45)
    expect(out.map((o) => o.photoId)).toEqual(list) // input order
  })
})

describe('BLOCKER 1 — both device sources (photo queue + capture shadow), read-only', () => {
  it('queue-only captions (shadow already cleared after IndexedDB proof) are found and restored', async () => {
    const list = ids(45)
    const server = new FakeServer(list)
    const phone = new Phone()
    for (const id of list) phone.queued(id, `Durable ${id}`)
    const before = phone.queueSnapshot()

    const out = await runRecoverAll(deps(server, phone, list).d)
    expect(summarizeRecovery(out)).toMatchObject({ attached: 45, captionsRestored: 45 })
    for (const id of list) expect(server.photos.get(id)!.notes).toBe(`Durable ${id}`)
    expect(phone.queueSnapshot()).toBe(before) // the queue is never written, drained or deleted
  })

  it('both sources agreeing: restored once; only the shadow copy is cleared; the queue record is untouched', async () => {
    const list = ids(2)
    const server = new FakeServer(list)
    const phone = new Phone()
    phone.queued(list[0], 'Same text')
    phone.shadow(list[0], 'Same text ')
    const before = phone.queueSnapshot()
    const out = await runRecoverAll(deps(server, phone, list).d)
    expect(out[0]).toMatchObject({ status: 'attached', caption: 'restored' })
    expect(server.saveCalls).toBe(1)
    expect(readNoteShadows(PACK, phone.kv)).toEqual([])
    expect(phone.queueSnapshot()).toBe(before)
  })

  it.each([
    ['newer shadow, older queue', 2_000, 1_000],
    ['stale shadow, newer queue', 1_000, 2_000],
    ['same version, different edits', 1_500, 1_500],
  ])('disagreeing sources fail closed (%s): nothing applied, nothing removed, both kept', async (_l, sv, qv) => {
    const list = ids(1)
    const server = new FakeServer(list)
    const phone = new Phone()
    phone.shadow(list[0], 'Shadow text', A, PACK, sv)
    phone.queued(list[0], 'Queue text', A, { noteEditedAt: qv })
    const before = phone.queueSnapshot()

    const out = await runRecoverAll(deps(server, phone, list).d)
    expect(out[0]).toMatchObject({ status: 'attached', caption: 'kept_on_device', retryable: false })
    expect(server.saveCalls).toBe(0)
    expect(server.photos.get(list[0])!.notes).toBeNull()
    expect(readNoteShadows(PACK, phone.kv)).toHaveLength(1)
    expect(phone.queueSnapshot()).toBe(before)

    const scan = await phone.scan(A, uploadedBy(list, A.userId))
    const cap = scan.captions.get(list[0])!
    expect(cap.state).toBe('conflict')
    expect(cap.candidates.map((c) => c.text).sort()).toEqual(['Queue text', 'Shadow text'])
    expect(cap.shadowEditId).toBeNull() // a disagreeing shadow is never clearable
  })

  it('reports "not found on this phone/browser" honestly, never invents a caption', async () => {
    const list = ids(3)
    const server = new FakeServer(list)
    const phone = new Phone()
    const out = await runRecoverAll(deps(server, phone, list).d)
    expect(out.every((o) => o.status === 'attached' && o.caption === 'not_found')).toBe(true)
    expect(summarizeRecovery(out).captionsNotFound).toBe(3)
    expect(server.saveCalls).toBe(0)
  })

  it('an unreadable photo queue is "unchecked" (retryable), never "not found"', async () => {
    const list = ids(1)
    const server = new FakeServer(list)
    const phone = new Phone()
    phone.queueBroken = true
    const out = await runRecoverAll(deps(server, phone, list).d)
    expect(out[0]).toMatchObject({ status: 'attached', caption: 'unchecked', retryable: true })
    // Retry once the store answers: the caption is found then.
    phone.queueBroken = false
    phone.queued(list[0], 'Found later')
    const again = await runRecoverAll(deps(server, phone, list).d)
    expect(again[0]).toMatchObject({ caption: 'restored' })
  })

  it('ignores queue records of another pack and records the inspector asked to discard', async () => {
    const phone = new Phone()
    phone.queued('x', 'Other pack', A, { packId: 'pack-2' })
    phone.queued('y', 'Discarded', A, { discardRequested: true })
    const scan = await phone.scan(A, { x: A.userId, y: A.userId })
    expect(scan.captions.size).toBe(0)
    expect(scan.otherSignIn.size).toBe(0)
  })

  it('a shadow whose key names a different photo is never trusted', async () => {
    const phone = new Phone()
    phone.shadow('photo-01', 'real')
    phone.kv.setItem(
      shadowKey(PACK, 'photo-02'),
      phone.kv.getItem(shadowKey(PACK, 'photo-01'))!.replace('edit-', 'zedit-'),
    )
    const scan = await phone.scan(A, { 'photo-01': A.userId, 'photo-02': A.userId })
    expect([...scan.captions.keys()]).toEqual(['photo-01'])
  })

  it('the IndexedDB caption reader is read-only and never reads image bytes (source contract)', () => {
    const src = readSrc('lib/photos/photo-queue-db.ts')
    const start = src.indexOf('export async function listQueuedCaptionsForPack')
    expect(start).toBeGreaterThan(-1)
    const body = src.slice(start, src.indexOf('\n}\n', start))
    expect(body).toContain("'readonly'")
    expect(body).toContain('queuedCaptionOf(rec)')
    for (const forbidden of ['readwrite', '.put(', '.delete(', 'arrayBuffer', 'FileReader', 'claimQueuedPhoto']) {
      expect(body).not.toContain(forbidden)
    }
  })
})

describe('BLOCKER 2 — shared phones: only the signed-in uploader’s own captions', () => {
  it('user B on the same phone and pack: A’s caption is never shown, used, cleared or blocking', async () => {
    const list = ids(3)
    const server = new FakeServer(list)
    const phone = new Phone()
    phone.shadow(list[0], 'A private caption', A)
    phone.queued(list[1], 'A queue caption', A)
    const uploaders = uploadedBy(list, B.userId) // server says B uploaded them
    const kvBefore = [...phone.kv.map.entries()]
    const qBefore = phone.queueSnapshot()

    const scan = await phone.scan(B, uploaders)
    expect(scan.captions.size).toBe(0)
    expect([...scan.otherSignIn].sort()).toEqual([list[0], list[1]])
    expect(JSON.stringify([...scan.captions.values()])).not.toContain('A private caption')

    const out = await runRecoverAll(deps(server, phone, list, B, uploaders).d)
    expect(out.map((o) => o.caption)).toEqual(['other_sign_in', 'other_sign_in', 'not_found'])
    expect(out.map((o) => o.detail ?? '').join(' ')).not.toContain('A private caption')
    expect(server.saveCalls).toBe(0)
    expect([...phone.kv.map.entries()]).toEqual(kvBefore) // nothing of A's removed
    expect(phone.queueSnapshot()).toBe(qBefore)

    // B's submit is not blocked by A's records.
    const check = await freshSubmitCheck(() => phone.scan(B, uploaders), list, () => '', () => false)
    expect(check.ok).toBe(true)
  })

  it('same text vs different text: B’s editor holding A’s exact text still never clears A’s copy', async () => {
    const phone = new Phone()
    phone.shadow('p', 'Identical words', A)
    const items = submittedDeviceCaptionItems(B, await phone.scan(B, { p: B.userId }), { p: 'Identical words' }, phone.kv)
    expect(items).toEqual([])
    expect(readNoteShadows(PACK, phone.kv)).toHaveLength(1) // not "proven delivered" for B
  })

  it('user B cannot see or delete user A’s data on a submitted report; A can still copy it', async () => {
    const phone = new Phone()
    phone.shadow('p1', 'A lost caption', A)
    phone.queued('p2', 'A queue caption', A)
    const notes = { p1: null, p2: null }
    const itemsB = submittedDeviceCaptionItems(B, await phone.scan(B, { p1: A.userId, p2: A.userId }), notes, phone.kv)
    expect(itemsB).toEqual([])
    discardDeviceCaptions(itemsB, phone.kv)
    expect(readNoteShadows(PACK, phone.kv)).toHaveLength(1)

    const itemsA = submittedDeviceCaptionItems(A, await phone.scan(A, { p1: A.userId, p2: A.userId }), notes, phone.kv)
    expect(itemsA.map((i) => [i.photoId, i.local, i.copyOnly])).toEqual([
      ['p1', 'A lost caption', false],
      ['p2', 'A queue caption', true],
    ])
  })

  it.each([
    ['another company', { ...A, companyId: 'c-2' }],
    ['another apartment', { ...A, propertyId: 'p-2' }],
  ])('a record written under %s is not the viewer’s', async (_l, writer) => {
    const phone = new Phone()
    phone.shadow('p', 'scoped text', writer)
    phone.queued('q', 'scoped text', writer)
    const scan = await phone.scan(A, { p: A.userId, q: A.userId })
    expect(scan.captions.size).toBe(0)
    expect(scan.otherSignIn.size).toBe(2)
  })

  it('a different pack on the same phone never leaks into this pack', async () => {
    const phone = new Phone()
    phone.shadow('p', 'other pack shadow', A, 'pack-2')
    phone.queued('p', 'other pack queue', A, { packId: 'pack-2' })
    const scan = await phone.scan(A, { p: A.userId })
    expect(scan.captions.size).toBe(0)
    expect(scan.otherSignIn.size).toBe(0)
  })

  it('previous uploader: the viewer’s own record for a photo someone else uploaded is not used', async () => {
    const phone = new Phone()
    phone.shadow('p', 'mine but not my photo', A)
    const scan = await phone.scan(A, { p: 'u-c' })
    expect(scan.captions.size).toBe(0)
    expect([...scan.otherSignIn]).toEqual(['p'])
  })

  it('an unknown uploader is never a match (fail closed)', async () => {
    const phone = new Phone()
    phone.shadow('p', 'text', A)
    phone.queued('q', 'text', A)
    const scan = await phone.scan(A, { p: null })
    expect(scan.captions.size).toBe(0)
  })

  it('stale vs newer edits: an owner decision covers exactly the copies decided about', async () => {
    const phone = new Phone()
    phone.shadow('p', 'first device text', A)
    const up = { p: A.userId }
    let scan = await phone.scan(A, up)
    const editor = () => 'report text'
    expect(unresolvedDeviceCaptions(scan.captions, ['p'], editor)).toHaveLength(1)

    acknowledgeDeviceCaption(A, scan.captions.get('p')!, phone.kv)
    const acked = (c: Parameters<typeof isDeviceCaptionAcknowledged>[1]) =>
      isDeviceCaptionAcknowledged(A, c, phone.kv)
    expect(unresolvedDeviceCaptions(scan.captions, ['p'], editor, acked)).toEqual([])
    // B's identical-looking decision never applies to A, and vice versa.
    expect(isDeviceCaptionAcknowledged(B, scan.captions.get('p')!, phone.kv)).toBe(false)

    // A NEWER edit arrives (e.g. from the capture screen in another tab).
    phone.shadow('p', 'newer device text', A)
    scan = await phone.scan(A, up)
    expect(unresolvedDeviceCaptions(scan.captions, ['p'], editor, acked)).toHaveLength(1)
  })
})

describe('fresh submit guard (cross-tab)', () => {
  it('re-reads device storage at the tap: a caption written after render blocks', async () => {
    const phone = new Phone()
    const up = { a: A.userId, b: A.userId }
    const renderScan = await phone.scan(A, up)
    expect(unresolvedDeviceCaptions(renderScan.captions, ['a', 'b'], () => '')).toEqual([]) // stale view: fine

    // Another tab (same localStorage / IndexedDB) writes after the render.
    phone.shadow('a', 'typed in another tab', A)
    phone.queued('b', 'durable in another tab', A)

    const check = await freshSubmitCheck(() => phone.scan(A, up), ['a', 'b'], () => '', () => false)
    expect(check.ok).toBe(false)
    if (!check.ok && check.reason === 'unresolved') {
      expect(check.unresolved.map((u) => u.photoId)).toEqual(['a', 'b'])
    } else {
      throw new Error('expected unresolved')
    }
  })

  it('equal text resolves; a disagreement blocks until the owner decides', async () => {
    const phone = new Phone()
    phone.shadow('a', 'Same', A)
    phone.shadow('c', 'shadow c', A)
    phone.queued('c', 'queue c', A)
    const up = { a: A.userId, c: A.userId }
    const editor: Record<string, string> = { a: 'Same ', c: 'queue c' }
    const ack = (c: Parameters<typeof isDeviceCaptionAcknowledged>[1]) => isDeviceCaptionAcknowledged(A, c, phone.kv)
    let check = await freshSubmitCheck(() => phone.scan(A, up), ['a', 'c'], (id) => editor[id], ack)
    expect(check.ok).toBe(false) // c: two copies disagree, even though one equals the editor
    const scan = await phone.scan(A, up)
    acknowledgeDeviceCaption(A, scan.captions.get('c')!, phone.kv)
    check = await freshSubmitCheck(() => phone.scan(A, up), ['a', 'c'], (id) => editor[id], ack)
    expect(check.ok).toBe(true)
    expect(readNoteShadows(PACK, phone.kv)).toHaveLength(2) // deciding deleted nothing
  })

  it('fails closed when the photo queue cannot be read', async () => {
    const phone = new Phone()
    phone.queueBroken = true
    const check = await freshSubmitCheck(() => phone.scan(A, {}), ['a'], () => '', () => false)
    expect(check).toMatchObject({ ok: false, reason: 'unreadable' })
  })
})

describe('partial failure, retries and idempotence', () => {
  it('isolates each photo: failures, missing images and caption-save failures; retry completes', async () => {
    const list = ids(10)
    const server = new FakeServer(list, [list[3]])
    const phone = new Phone()
    for (const id of list) phone.shadow(id, `C ${id}`)
    server.failOnce.add(list[1])
    server.saveFailOnce.add(list[6])

    const out = await runRecoverAll(deps(server, phone, list).d)
    const byId = Object.fromEntries(out.map((o) => [o.photoId, o]))
    expect(byId[list[1]]).toMatchObject({ status: 'failed', caption: 'not_attempted', retryable: true })
    expect(byId[list[3]]).toMatchObject({ status: 'missing', caption: 'not_attempted', retryable: false })
    expect(byId[list[6]]).toMatchObject({ status: 'attached', caption: 'kept_on_device', retryable: true })
    const s = summarizeRecovery(out)
    expect(s).toMatchObject({ attached: 8, missing: 1, failed: 1, captionsRestored: 7, captionsKept: 1 })
    expect(s.retryIds.sort()).toEqual([list[1], list[6]].sort())

    const again = await runRecoverAll(deps(server, phone, s.retryIds).d)
    expect(again.every((o) => o.status === 'attached' && o.caption === 'restored')).toBe(true)
    expect(readNoteShadows(PACK, phone.kv).map((x) => x.photoId)).toEqual([list[3]])
  })

  it('duplicate ids in one run are processed once', async () => {
    const list = ids(3)
    const server = new FakeServer(list)
    const phone = new Phone()
    phone.shadow(list[0], 'one')
    const out = await runRecoverAll(deps(server, phone, [list[0], list[0], list[1], list[2], list[1]]).d)
    expect(out.map((o) => o.photoId)).toEqual(list)
    expect(server.recoverCalls).toBe(3)
    expect(server.saveCalls).toBe(1)
  })

  it('a second full run is safe: already_completed, nothing rewritten (queue copies compare equal)', async () => {
    const list = ids(6)
    const server = new FakeServer(list)
    const phone = new Phone()
    for (const id of list) phone.queued(id, `first ${id}`)
    await runRecoverAll(deps(server, phone, list).d)
    const saves = server.saveCalls
    const second = await runRecoverAll(deps(server, phone, list).d)
    // The queue copy is still there (read-only); its save is refused as stale
    // with identical server text — proven, nothing written.
    expect(second.every((o) => o.status === 'attached' && o.caption === 'restored')).toBe(true)
    expect(server.saveCalls).toBe(saves + 6)
    for (const id of list) expect(server.photos.get(id)!.notes).toBe(`first ${id}`)
  })

  it('never overwrites a caption the server already holds (compare-and-set against blank)', async () => {
    const list = ids(1)
    const server = new FakeServer(list)
    server.photos.get(list[0])!.state = 'completed'
    server.photos.get(list[0])!.notes = 'Typed on the report'
    const phone = new Phone()
    phone.shadow(list[0], 'Older capture caption')
    const out = await runRecoverAll(deps(server, phone, list).d)
    expect(out[0]).toMatchObject({ caption: 'kept_on_device', retryable: false })
    expect(server.photos.get(list[0])!.notes).toBe('Typed on the report')
    expect(readNoteShadows(PACK, phone.kv)).toHaveLength(1)
  })
})

describe('interrupted Android session and reload', () => {
  it('a run killed part-way is finished by a fresh run on reload, from device storage + server only', async () => {
    const list = ids(45)
    const server = new FakeServer(list)
    const phone = new Phone()
    for (const id of list.slice(0, 30)) phone.shadow(id, `cap ${id}`)
    for (const id of list.slice(30)) phone.queued(id, `cap ${id}`)

    for (const id of list.slice(20)) server.hang.add(id)
    const first = await runRecoverAll(deps(server, phone, list, A, uploadedBy(list, A.userId), { callTimeoutMs: 15 }).d)
    expect(first.filter((o) => o.status === 'attached')).toHaveLength(20)
    expect(first.filter((o) => o.status === 'unconfirmed')).toHaveLength(25)

    server.hang.clear()
    const stillPending = list.filter((id) => server.photos.get(id)!.state === 'pending')
    expect(stillPending).toHaveLength(25)
    const second = await runRecoverAll(deps(server, phone, stillPending).d)
    expect(summarizeRecovery(second)).toMatchObject({ attached: 25, captionsRestored: 25, failed: 0 })
    for (const id of list) expect(server.photos.get(id)!.notes).toBe(`cap ${id}`)
  })

  it('recovery whose answer was lost: the next run sees already_completed and still restores the caption', async () => {
    const list = ids(1)
    const server = new FakeServer(list)
    const phone = new Phone()
    phone.shadow(list[0], 'kept until confirmed')
    server.photos.get(list[0])!.state = 'completed'
    const out = await runRecoverAll(deps(server, phone, list).d)
    expect(out[0]).toMatchObject({ status: 'attached', caption: 'restored' })
  })
})

describe('TIMEOUTS are a UI deadline, not a cancellation', () => {
  it('a late recovery completes on the server; the photo is "unconfirmed", and a retry settles it idempotently', async () => {
    const list = ids(1)
    const server = new FakeServer(list)
    const phone = new Phone()
    phone.shadow(list[0], 'late one')
    server.slowRecover.set(list[0], 40)
    const out = await runRecoverAll(deps(server, phone, list, A, uploadedBy(list, A.userId), { callTimeoutMs: 10 }).d)
    expect(out[0]).toMatchObject({ status: 'unconfirmed', caption: 'not_attempted', retryable: true })
    expect(out[0].detail).toMatch(/Try again to check/)
    await sleep(60) // the abandoned request still lands
    expect(server.photos.get(list[0])!.state).toBe('completed')
    expect(readNoteShadows(PACK, phone.kv)).toHaveLength(1) // nothing cleared for an unanswered call

    server.slowRecover.clear()
    const again = await runRecoverAll(deps(server, phone, list).d)
    expect(again[0]).toMatchObject({ status: 'attached', caption: 'restored' })
    expect(server.photos.get(list[0])!.notes).toBe('late one')
  })

  it('a late caption save can never overwrite a newer caption, and never clears a newer device edit', async () => {
    const list = ids(1)
    const server = new FakeServer(list)
    const phone = new Phone()
    phone.shadow(list[0], 'capture text')
    server.slowSave.set(list[0], 30)
    const out = await runRecoverAll(deps(server, phone, list, A, uploadedBy(list, A.userId), { callTimeoutMs: 10 }).d)
    expect(out[0]).toMatchObject({ status: 'attached', caption: 'kept_on_device', retryable: true })
    expect(out[0].detail).toMatch(/may or may not have been saved/)

    // Meanwhile the inspector types a NEWER caption on the report (server) —
    // before the abandoned save lands — and a newer capture edit on the phone.
    server.photos.get(list[0])!.notes = 'newer report text'
    const newer = phone.shadow(list[0], 'newer capture text')
    await sleep(50) // the late save lands: compare-and-set against blank refuses it
    expect(server.photos.get(list[0])!.notes).toBe('newer report text')
    expect(readNoteShadows(PACK, phone.kv).map((s) => s.editId)).toEqual([newer])
  })

  it('concurrency bounds the calls a run waits on (abandoned requests may still be running)', async () => {
    const list = ids(6)
    const server = new FakeServer(list)
    const phone = new Phone()
    for (const id of list) server.slowRecover.set(id, 30)
    await runRecoverAll(deps(server, phone, list, A, uploadedBy(list, A.userId), { callTimeoutMs: 5 }).d)
    // Documented, not hidden: after timeouts more than 3 requests overlap.
    expect(server.maxInFlight).toBeGreaterThan(3)
    await sleep(50)
  })
})

describe('recover RPC results', () => {
  it('only the two documented answers are success; anything else is unconfirmed and retryable', () => {
    expect(parseRecoverRpcData('recovered')).toEqual({ ok: true, outcome: 'recovered' })
    expect(parseRecoverRpcData('already_completed')).toEqual({ ok: true, outcome: 'already_completed' })
    for (const odd of [null, undefined, '', 'ok', 'RECOVERED', 1, { result: 'recovered' }, ['recovered']]) {
      expect(parseRecoverRpcData(odd)).toMatchObject({ ok: false, kind: 'unconfirmed', retryable: true })
    }
  })

  it('an unrecognised answer never restores a caption and is offered for retry', async () => {
    const list = ids(1)
    const server = new FakeServer(list)
    const phone = new Phone()
    phone.shadow(list[0], 'text')
    const out = await runRecoverAll(
      deps(server, phone, list, A, uploadedBy(list, A.userId), {
        recover: async () => parseRecoverRpcData({ weird: true }),
      }).d,
    )
    expect(out[0]).toMatchObject({ status: 'unconfirmed', caption: 'not_attempted', retryable: true })
    expect(server.saveCalls).toBe(0)
    expect(summarizeRecovery(out)).toMatchObject({ unconfirmed: 1, retryIds: list })
  })

  it('only the missing-object error means "image missing"', () => {
    expect(
      classifyRecoverError({ code: '23514', message: 'the original image for this photo is not in storage' }),
    ).toMatchObject({ kind: 'missing', retryable: false })
    expect(classifyRecoverError({ code: '22023', message: 'photo intent x was discarded' })).toMatchObject({
      kind: 'failed',
      retryable: false,
    })
    expect(classifyRecoverError({ code: '08006', message: 'connection failure' })).toMatchObject({
      kind: 'failed',
      retryable: true,
    })
    expect(classifyRecoverError({ code: '23514', message: 'pack scope mismatch' })).toMatchObject({ kind: 'failed' })
  })
})

describe('submitted pack (immutable): copy-only recovery for the owner', () => {
  it('clears only a proven-identical shadow; shows the rest; discard removes exactly the discardable copies', async () => {
    const phone = new Phone()
    phone.shadow('a', 'Delivered', A)
    phone.queued('a', 'Delivered', A)
    phone.shadow('b', 'Lost caption', A)
    phone.shadow('gone', 'Photo not in pack', A)
    const up = { a: A.userId, b: A.userId, gone: A.userId }
    const before = phone.queueSnapshot()
    const items = submittedDeviceCaptionItems(A, await phone.scan(A, up), { a: 'Delivered', b: null }, phone.kv)
    expect(items.map((i) => [i.photoId, i.kind, i.local, i.server, i.copyOnly])).toEqual([
      ['b', 'differs', 'Lost caption', '', false],
      ['gone', 'not_in_pack', 'Photo not in pack', null, false],
    ])
    expect(readNoteShadows(PACK, phone.kv).map((s) => s.photoId).sort()).toEqual(['b', 'gone'])
    expect(phone.queueSnapshot()).toBe(before) // queue never touched on a submitted pack
    discardDeviceCaptions(items, phone.kv)
    expect(readNoteShadows(PACK, phone.kv)).toEqual([])
  })

  it('a disagreement is shown as both copies, never resolved silently', async () => {
    const phone = new Phone()
    phone.shadow('c', 'shadow c', A)
    phone.queued('c', 'queue c', A)
    const items = submittedDeviceCaptionItems(A, await phone.scan(A, { c: A.userId }), { c: 'queue c' }, phone.kv)
    expect(items.map((i) => [i.local, i.copyOnly]).sort()).toEqual([
      ['queue c', true],
      ['shadow c', false],
    ])
  })
})

// ----------------------------------------------------------------------------

const root = join(__dirname, '..', '..')
// Windows checkouts use CRLF (core.autocrlf=true): compare on LF.
function readSrc(p: string): string {
  return readFileSync(join(root, p), 'utf8').replace(/\r\n/g, '\n')
}

describe('source contracts (wiring)', () => {
  it('the recovery panel reads both sources, never claims "never stored", and offers Recover all', () => {
    const panel = readSrc('components/photos/unresolved-intents-panel.tsx')
    expect(panel).not.toMatch(/never stored/i)
    expect(panel).not.toMatch(/never finished saving/i)
    expect(panel).toContain('Recover all')
    expect(panel).toContain('runRecoverAll')
    expect(panel).toContain('readQueue: listQueuedCaptionsForPack')
    expect(panel).toContain('clearNoteShadowIfIdentity')
    expect(panel).toContain('No caption for this photo was found in this browser on this phone.')
    expect(panel).toMatch(/Image missing/)
    // Another sign-in's content is never rendered: no unverified reasons/text.
    expect(panel).not.toContain('unverifiedReasonText')
    expect(panel).not.toContain('.verified')
  })

  it('the recover action accepts only known RPC answers and returns a result (no redirect)', () => {
    const actions = readSrc('app/properties/[id]/packs/actions.ts')
    const start = actions.indexOf('export async function recoverPrearrivalPhotoAction')
    expect(start).toBeGreaterThan(-1)
    const body = actions.slice(start, actions.indexOf('\n}\n', start))
    expect(body).not.toContain('redirect(')
    expect(body).toContain('classifyRecoverError')
    expect(body).toContain('return parseRecoverRpcData(data)')
    expect(body).not.toMatch(/'already_completed' \? 'already_completed' : 'recovered'/)
  })

  it('the draft submit re-reads device storage at the tap and fails closed', () => {
    const editor = readSrc('components/photos/pack-caption-editor.tsx')
    expect(editor).toMatch(/const blocked = page\.blocking \|\| queueBlocked \|\| deviceBlocked \|\| submitting/)
    const submitStart = editor.indexOf('const submit = useCallback(')
    const submitHead = editor.slice(submitStart, editor.indexOf('runSaveAndSubmit(', submitStart))
    expect(submitHead).toContain('await freshSubmitCheck(')
    expect(submitHead).toContain('readScan,')
    expect(submitHead).toContain('DEVICE_UNREADABLE_MESSAGE')
    expect(submitHead).toContain('DEVICE_CAPTIONS_BLOCK_MESSAGE')
    // Cross-tab writes refresh the guard.
    expect(editor).toContain("window.addEventListener('storage', run)")
    // No unverified text is rendered anywhere in the editor.
    expect(editor).not.toContain('unverifiedReasonText')
  })

  it('the submitted report evaluates device captions with the current sign-in and per-photo uploaders', () => {
    const editor = readSrc('components/photos/pack-caption-editor.tsx')
    expect(editor).toContain('submittedDeviceCaptionItems(scope, scan, serverNotes)')
    expect(editor).toContain('discardDeviceCaptions(discardable)')
    const report = readSrc('app/properties/[id]/packs/[packId]/report/page.tsx')
    expect(report).toMatch(/<SubmittedCaptionRecovery[\s\S]*?deviceScope=\{deviceScope\}/)
    expect(report).toContain(".from('photo_upload_intents')")
    expect(report).toContain('const deviceScope = { userId: ctx.user.id, companyId: ctx.company.id, uploaderById }')
  })

  it('the property page passes the viewer scope and each intent uploader to the panel', () => {
    const page = readSrc('app/properties/[id]/page.tsx')
    expect(page).toContain("select('id, created_at, created_by')")
    expect(page).toContain('createdBy: r.created_by')
    expect(page).toMatch(/<UnresolvedIntentsPanel[\s\S]*?userId=\{ctx\.user\.id\}[\s\S]*?companyId=\{ctx\.company\.id\}/)
  })
})
