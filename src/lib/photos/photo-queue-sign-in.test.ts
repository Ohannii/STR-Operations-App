import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/**
 * SIGN-IN ISOLATION of the device capture queue (7 Dec 2026; lead decision 6
 * on PR #82, gap S6 on PR #80).
 *
 * Runs the REAL queue (refresh, drain, release, retry, discard, caption
 * write, enqueue) against an in-memory IndexedDB double. One browser holds
 * records of several sign-ins; only the sign-in the page is bound to may see
 * or act on its own records. Everything else stays byte-for-byte unchanged.
 */

type Rec = Record<string, unknown> & { id: string; packId: string }
const store = new Map<string, Rec>()

vi.mock('@/app/properties/[id]/photos/actions', () => ({
  requestPhotoUploadSlot: vi.fn(async (input: { photoId?: string | null }) => ({
    ok: true,
    photoId: input.photoId ?? 'unknown',
    masterPath: `m/${input.photoId}.jpg`,
    thumbPath: `t/${input.photoId}.jpg`,
    masterUpload: null,
    thumbUpload: null,
    retentionClass: 'routine_pre_arrival',
    companyId: 'co1',
    evidencePackId: 'pack-a',
  })),
  attachEvidencePhoto: vi.fn(async (input: { photoId: string }) => ({
    ok: true,
    photoId: input.photoId,
  })),
  discardStagedPhotoIntent: vi.fn(async () => ({ ok: true })),
  attachEvidencePhotosBatch: vi.fn(async (inputs: Array<{ photoId: string }>) => ({
    ok: true,
    results: inputs.map((i) => ({ photoId: i.photoId, ok: true })),
  })),
}))

vi.mock('@/lib/photos/photo-queue-db', () => {
  class PhotoQueueUnavailableError extends Error {}
  const copy = (r: Rec | undefined) => (r ? { ...r } : null)
  return {
    PhotoQueueUnavailableError,
    requestPersistentStorage: async () => true,
    putQueuedPhoto: async (r: Rec) => {
      store.set(r.id, { ...r })
    },
    getQueuedPhoto: async (id: string) => copy(store.get(id)),
    listQueuedForPack: async (packId: string) =>
      [...store.values()].filter((r) => r.packId === packId).map((r) => ({ ...r })),
    listQueuedIdsForPack: async (packId: string) =>
      [...store.values()]
        .filter((r) => r.packId === packId)
        .map((r) => r.id)
        .sort(),
    patchQueuedPhoto: async (id: string, patch: Record<string, unknown>) => {
      const cur = store.get(id)
      if (!cur) return null
      const next = { ...cur, ...patch }
      store.set(id, next)
      return { ...next }
    },
    deleteQueuedPhoto: async (id: string) => {
      store.delete(id)
    },
    claimQueuedPhoto: async (id: string, decide: (cur: Rec) => Record<string, unknown> | null) => {
      const cur = store.get(id)
      if (!cur) return null
      const patch = decide({ ...cur })
      if (!patch) return null
      const next = { ...cur, ...patch }
      store.set(id, next)
      return { ...next }
    },
  }
})

import {
  bindQueueOwner,
  drainQueue,
  enqueuePhoto,
  photoQueue,
  refreshQueue,
  releaseQueued,
  requestDiscard,
  retryFailed,
  setQueueSessionProbe,
  SIGN_IN_UNCONFIRMED,
  updateQueuedNote,
} from '@/lib/photos/photo-queue'
import {
  attachEvidencePhotosBatch,
  discardStagedPhotoIntent,
} from '@/app/properties/[id]/photos/actions'

const A = { userId: 'user-a', companyId: 'co1' }
const B = { userId: 'user-b', companyId: 'co1' }
const A_OTHER_CO = { userId: 'user-a', companyId: 'co2' }

function seed(
  id: string,
  owner: { userId?: unknown; companyId?: unknown },
  over: Record<string, unknown> = {},
) {
  const now = new Date().toISOString()
  store.set(id, {
    id,
    ...owner,
    propertyId: 'prop1',
    packId: 'pack-a',
    capturedAt: now,
    note: `caption of ${id}`,
    width: 10,
    height: 10,
    sizeBytes: 100,
    state: 'queued',
    bytesStaged: true,
    masterPath: `m/${id}.jpg`,
    thumbPath: `t/${id}.jpg`,
    retentionClass: 'routine_pre_arrival',
    lastError: null,
    attempts: 0,
    lastAttemptAt: null,
    leaseUntil: null,
    createdAt: now,
    updatedAt: now,
    ...over,
  })
}

/** Records of everyone but `ownerUserId`/company, frozen for comparison. */
function snapshotOthers(keep: (r: Rec) => boolean) {
  return JSON.stringify([...store.values()].filter(keep).sort((x, y) => x.id.localeCompare(y.id)))
}

const notB = (r: Rec) => !(r.userId === B.userId && r.companyId === B.companyId)

let unbinds: Array<() => void> = []
function bind(packId: string, owner: { userId: string; companyId: string } | null) {
  const u = bindQueueOwner(packId, owner)
  unbinds.push(u)
  return u
}

beforeEach(() => {
  store.clear()
  vi.mocked(attachEvidencePhotosBatch).mockClear()
  vi.mocked(discardStagedPhotoIntent).mockClear()
  setQueueSessionProbe(null)
})
afterEach(() => {
  for (const u of unbinds) u()
  unbinds = []
  setQueueSessionProbe(null)
})

describe('display: only the bound sign-in sees its own records', () => {
  it('another user, another company and a missing owner are counted, never shown', async () => {
    seed('a1', A)
    seed('b1', B)
    seed('x-co', A_OTHER_CO)
    seed('x-none', {})
    seed('x-bad', { userId: 42, companyId: 'co1' })
    bind('pack-a', B)
    await refreshQueue('pack-a')
    const s = photoQueue.snapshot('pack-a')
    expect(s.records.map((r) => r.id)).toEqual(['b1'])
    expect([...s.otherSignInIds].sort()).toEqual(['a1', 'x-bad', 'x-co', 'x-none'])
    expect(s.storageError).toBeNull()
    expect(s.summary.total).toBe(1) // others never block B's submission
  })

  it('no bound sign-in: nothing shown, and a blocking error instead', async () => {
    seed('a1', A)
    await refreshQueue('pack-a')
    const s = photoQueue.snapshot('pack-a')
    expect(s.records).toEqual([])
    expect(s.storageError).toBe(SIGN_IN_UNCONFIRMED)
    expect(s.hydrated).toBe(false)
  })

  it('two bindings that disagree make the owner unknown (fail closed)', async () => {
    seed('a1', A)
    bind('pack-a', A)
    bind('pack-a', B)
    await refreshQueue('pack-a')
    expect(photoQueue.snapshot('pack-a').storageError).toBe(SIGN_IN_UNCONFIRMED)
  })

  it('sign-in switch on the same phone: A then B on the same pack see only their own', async () => {
    seed('a1', A)
    seed('b1', B)
    const unbindA = bind('pack-a', A)
    await refreshQueue('pack-a')
    expect(photoQueue.snapshot('pack-a').records.map((r) => r.id)).toEqual(['a1'])
    unbindA()
    bind('pack-a', B)
    await refreshQueue('pack-a')
    expect(photoQueue.snapshot('pack-a').records.map((r) => r.id)).toEqual(['b1'])
  })
})

describe('drain: uploads and attaches only the bound sign-in records', () => {
  it('B drains B only; A, other-company and missing-owner records stay unchanged', async () => {
    seed('a1', A)
    seed('x-co', A_OTHER_CO)
    seed('x-none', {})
    seed('b1', B)
    const before = snapshotOthers(notB)
    bind('pack-a', B)
    await drainQueue('pack-a')
    const attached = vi
      .mocked(attachEvidencePhotosBatch)
      .mock.calls.flatMap((c) => (c[0] as Array<{ photoId: string }>).map((i) => i.photoId))
    expect(attached).toEqual(['b1'])
    expect(store.has('b1')).toBe(false) // B's photo attached and cleared
    expect(snapshotOthers(notB)).toBe(before) // everyone else: byte-for-byte
  })

  it('different pack: A records of another pack are never touched by B', async () => {
    seed('a-other-pack', A, { packId: 'pack-z' })
    const before = JSON.stringify(store.get('a-other-pack'))
    bind('pack-z', B)
    await drainQueue('pack-z')
    expect(vi.mocked(attachEvidencePhotosBatch)).not.toHaveBeenCalled()
    expect(JSON.stringify(store.get('a-other-pack'))).toBe(before)
  })

  it('no bound sign-in: the drain does no work at all', async () => {
    seed('a1', A)
    const before = JSON.stringify(store.get('a1'))
    await drainQueue('pack-a')
    expect(vi.mocked(attachEvidencePhotosBatch)).not.toHaveBeenCalled()
    expect(JSON.stringify(store.get('a1'))).toBe(before)
  })

  it('identity change mid-drain: the drain stops before the next record', async () => {
    seed('a1', A, { discardRequested: true, discardReason: 'r' })
    seed('a2', A, { discardRequested: true, discardReason: 'r', createdAt: '2099-01-01' })
    const unbindA = bind('pack-a', A)
    vi.mocked(discardStagedPhotoIntent).mockImplementationOnce(async () => {
      // Someone else signs in on this phone while the first call is in flight.
      unbindA()
      bind('pack-a', B)
      return { ok: true }
    })
    await drainQueue('pack-a')
    expect(vi.mocked(discardStagedPhotoIntent)).toHaveBeenCalledTimes(1)
    expect(store.size).toBe(1) // one of A's two records was never acted on
  })

  it('browser session now belongs to someone else: no work, fail-closed state', async () => {
    seed('a1', A)
    const before = JSON.stringify(store.get('a1'))
    bind('pack-a', A)
    setQueueSessionProbe(async () => B.userId)
    await drainQueue('pack-a')
    expect(vi.mocked(attachEvidencePhotosBatch)).not.toHaveBeenCalled()
    expect(JSON.stringify(store.get('a1'))).toBe(before)
    const s = photoQueue.snapshot('pack-a')
    expect(s.records).toEqual([])
    expect(s.storageError).toMatch(/no longer signed in/)
  })

  it('a session check that throws also fails closed', async () => {
    seed('a1', A)
    bind('pack-a', A)
    setQueueSessionProbe(async () => {
      throw new Error('storage unavailable')
    })
    await drainQueue('pack-a')
    expect(vi.mocked(attachEvidencePhotosBatch)).not.toHaveBeenCalled()
    expect(store.has('a1')).toBe(true)
  })

  it('matching session: drains normally', async () => {
    seed('a1', A)
    bind('pack-a', A)
    setQueueSessionProbe(async () => A.userId)
    await drainQueue('pack-a')
    expect(store.has('a1')).toBe(false)
  })
})

describe('user B cannot release, retry, discard or rewrite user A records', () => {
  it('release: only B saved_local photos are released; A stays saved_local and is not reported', async () => {
    seed('a1', A, { state: 'saved_local' })
    seed('b1', B, { state: 'saved_local' })
    bind('pack-a', B)
    const res = await releaseQueued('pack-a')
    expect(res.failedIds).toEqual([])
    expect(store.get('a1')?.state).toBe('saved_local')
    expect(store.get('a1')?.note).toBe('caption of a1')
  })

  it('release handoff naming an A photo: refused and reported, A untouched', async () => {
    seed('a1', A, { state: 'saved_local' })
    const before = JSON.stringify(store.get('a1'))
    bind('pack-a', B)
    const res = await releaseQueued('pack-a', { a1: 'B typed this' })
    expect(res.failedIds).toEqual(['a1'])
    expect(JSON.stringify(store.get('a1'))).toBe(before)
  })

  it('release with no bound sign-in releases nothing', async () => {
    seed('a1', A, { state: 'saved_local' })
    const res = await releaseQueued('pack-a', { a1: null })
    expect(res.failedIds).toEqual(['a1'])
    expect(store.get('a1')?.state).toBe('saved_local')
  })

  it('retry: A failed records are not reset by B', async () => {
    seed('a1', A, { state: 'failed', attempts: 9, lastError: 'boom' })
    bind('pack-a', B)
    await retryFailed('pack-a')
    expect(store.get('a1')?.state).toBe('failed')
    expect(store.get('a1')?.attempts).toBe(9)
  })

  it('discard: B cannot mark, cancel or delete A photo', async () => {
    seed('a1', A)
    const before = JSON.stringify(store.get('a1'))
    bind('pack-a', B)
    await requestDiscard('pack-a', 'a1', 'B removed it')
    await drainQueue('pack-a')
    expect(vi.mocked(discardStagedPhotoIntent)).not.toHaveBeenCalled()
    expect(JSON.stringify(store.get('a1'))).toBe(before)
  })

  it('caption: B cannot write a caption into A record', async () => {
    seed('a1', A, { state: 'saved_local' })
    bind('pack-a', B)
    expect(await updateQueuedNote('pack-a', 'a1', 'B text', Date.now(), 'e-b')).toBe(false)
    expect(store.get('a1')?.note).toBe('caption of a1')
  })

  it('missing-owner records survive every action untouched', async () => {
    seed('x-none', {}, { state: 'failed', attempts: 9 })
    const before = JSON.stringify(store.get('x-none'))
    bind('pack-a', B)
    await retryFailed('pack-a')
    await requestDiscard('pack-a', 'x-none', 'r')
    await releaseQueued('pack-a')
    await drainQueue('pack-a')
    expect(JSON.stringify(store.get('x-none'))).toBe(before)
  })
})

describe('capture: a photo is only saved under the bound sign-in', () => {
  const photo = {
    id: 'new1',
    master: new Blob(['m']),
    thumb: new Blob(['t']),
    width: 1,
    height: 1,
    sizeBytes: 1,
    capturedAt: new Date().toISOString(),
    note: null,
    release: false,
  }

  it('scope of another sign-in is refused and nothing is stored', async () => {
    bind('pack-a', B)
    await expect(
      enqueuePhoto({ ...A, propertyId: 'prop1', packId: 'pack-a' }, photo),
    ).rejects.toThrow(/could not confirm who is signed in/)
    expect(store.has('new1')).toBe(false)
  })

  it('no bound sign-in: refused', async () => {
    await expect(
      enqueuePhoto({ ...A, propertyId: 'prop1', packId: 'pack-a' }, photo),
    ).rejects.toThrow()
    expect(store.has('new1')).toBe(false)
  })

  it('matching sign-in: stored', async () => {
    bind('pack-a', A)
    await enqueuePhoto({ ...A, propertyId: 'prop1', packId: 'pack-a' }, photo)
    expect(store.get('new1')?.userId).toBe('user-a')
  })
})
