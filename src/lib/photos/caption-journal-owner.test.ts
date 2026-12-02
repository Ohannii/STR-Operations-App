import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CAPTION_DEBOUNCE_MS, CaptionAutosave } from './caption-autosave'
import {
  applySubmittedRecovery,
  captionEditKey,
  discardDeviceCaptions,
  readOwnJournal,
  type JournalOwner,
} from './caption-drafts'
import { memoryKV, writeJournal, type MemoryKV } from './caption-journal-test-kv'

/**
 * SHARED PHONES — the REPORT-PAGE caption journal has an owner (2 Dec 2026,
 * lead re-review of PR #80). One browser, several sign-ins: a person may only
 * ever see, save, clear or discard the report captions they typed themselves.
 */

const A: JournalOwner = { userId: 'user-a', companyId: 'company-1' }
const B: JournalOwner = { userId: 'user-b', companyId: 'company-1' }
const A_ELSEWHERE: JournalOwner = { userId: 'user-a', companyId: 'company-2' }
const PACK = 'pack-1'

const draft = (text: string, savedText = '', editedAt = 5) => ({
  text,
  editedAt,
  savedText,
  savedEditedAt: 0,
})

const leave = (kv: MemoryKV, owner: JournalOwner | null, photoId: string, text: string, pack = PACK) =>
  writeJournal(kv, pack, { [photoId]: draft(text) }, {}, owner?.userId ?? 'legacy', owner)

const bytes = (kv: MemoryKV) => [...kv.map.entries()].sort()

function editor(kv: MemoryKV, owner: JournalOwner) {
  const saves: Array<{ photoId: string; note: string }> = []
  const controller = new CaptionAutosave({
    packId: PACK,
    owner,
    save: async (photoId, note) => {
      saves.push({ photoId, note })
      return { ok: true }
    },
    onChange: () => {},
    isOnline: () => true,
    kv,
  })
  return { controller, saves }
}

describe('submitted report: only the typist’s own records', () => {
  it('the next sign-in is shown nothing of the previous person’s text; the photo is only counted', () => {
    const kv = memoryKV()
    leave(kv, A, 'p1', 'typed by A')
    const { items, otherPhotoIds } = applySubmittedRecovery(PACK, { p1: 'final' }, B, kv)
    expect(items).toEqual([])
    expect([...otherPhotoIds]).toEqual(['p1'])
  })

  it('another person’s record is not cleared even when IDENTICAL to the submitted caption', () => {
    const kv = memoryKV()
    leave(kv, A, 'p1', 'final')
    const before = bytes(kv)
    applySubmittedRecovery(PACK, { p1: 'final' }, B, kv)
    expect(bytes(kv)).toEqual(before)
    applySubmittedRecovery(PACK, { p1: 'final' }, A, kv)
    expect(bytes(kv)).toEqual([]) // A's own proven-delivered copy
  })

  it('B’s discard removes only B’s copy, also when both typed the same text', () => {
    const kv = memoryKV()
    leave(kv, A, 'p1', 'same words')
    const aOnly = bytes(kv)
    leave(kv, B, 'p1', 'same words')
    const { items } = applySubmittedRecovery(PACK, { p1: 'final' }, B, kv)
    expect(items).toHaveLength(1)
    discardDeviceCaptions(items, kv)
    expect(bytes(kv)).toEqual(aOnly)
  })

  it('the original typist can still copy their text after B has been here', () => {
    const kv = memoryKV()
    leave(kv, A, 'p1', 'typed by A')
    discardDeviceCaptions(applySubmittedRecovery(PACK, { p1: 'final' }, B, kv).items, kv)
    const { items, otherPhotoIds } = applySubmittedRecovery(PACK, { p1: 'final' }, A, kv)
    expect(items.map((i) => i.local)).toEqual(['typed by A'])
    expect(otherPhotoIds.size).toBe(0)
  })

  it('the same user in another company is not a match', () => {
    const kv = memoryKV()
    leave(kv, A, 'p1', 'typed by A')
    expect(applySubmittedRecovery(PACK, { p1: 'final' }, A_ELSEWHERE, kv).items).toEqual([])
    expect(kv.map.size).toBe(1)
  })

  it('another person’s orphan backup is hidden and kept too', () => {
    const kv = memoryKV()
    const orphan = { photoId: 'gone', text: 'A orphan', removedAt: 1, reason: 'removed' as const }
    writeJournal(kv, PACK, {}, { o1: orphan }, 'x', A)
    expect(applySubmittedRecovery(PACK, { p1: 'final' }, B, kv).items).toEqual([])
    expect(kv.map.size).toBe(1)
    expect(applySubmittedRecovery(PACK, { p1: 'final' }, A, kv).items[0].local).toBe('A orphan')
  })

  it('another pack’s records are neither shown nor counted', () => {
    const kv = memoryKV()
    leave(kv, A, 'p1', 'other pack', 'pack-2')
    const r = applySubmittedRecovery(PACK, { p1: 'final' }, B, kv)
    expect(r.items).toEqual([])
    expect(r.otherPhotoIds.size).toBe(0)
  })
})

describe('records with no provable owner fail closed', () => {
  it('a pre-ownership record is nobody’s: hidden, counted and kept for every sign-in', () => {
    const kv = memoryKV()
    leave(kv, null, 'p1', 'typed before the update')
    const before = bytes(kv)
    for (const who of [A, B]) {
      const { items, otherPhotoIds } = applySubmittedRecovery(PACK, { p1: 'typed before the update' }, who, kv)
      expect(items).toEqual([])
      expect([...otherPhotoIds]).toEqual(['p1'])
    }
    expect(bytes(kv)).toEqual(before)
  })

  it('a malformed owner, or an empty viewer identity, never matches', () => {
    const kv = memoryKV()
    const key = captionEditKey(PACK, 'p1', 'e1')
    const base = { v: 2, photoId: 'p1', editId: 'e1', ...draft('x') }
    for (const owner of [null, 'user-a', {}, { userId: 'user-a' }, { userId: 1, companyId: 'company-1' }]) {
      kv.setItem(key, JSON.stringify({ ...base, owner }))
      const r = readOwnJournal(PACK, A, kv)
      expect(r.own).toEqual([])
      expect([...r.otherPhotoIds]).toEqual(['p1'])
    }
    kv.setItem(key, JSON.stringify({ ...base, owner: { userId: '', companyId: '' } }))
    expect(readOwnJournal(PACK, { userId: '', companyId: '' }, kv).own).toEqual([])
  })
})

describe('draft report editor: no cross-sign-in adoption or autosave', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })
  const settle = () => vi.advanceTimersByTimeAsync(CAPTION_DEBOUNCE_MS * 2)

  it('B opening the draft never shows or SAVES A’s unsynced text, and is not blocked by it', async () => {
    const kv = memoryKV()
    leave(kv, A, 'p1', 'typed by A')
    const before = bytes(kv)
    const b = editor(kv, B)
    b.controller.seed({ p1: null })
    await settle()
    expect(b.controller.textFor('p1')).toBe('')
    expect(b.controller.getOrphans()).toEqual({})
    expect(JSON.stringify(b.controller.snapshotAll())).not.toContain('typed by A')
    expect(b.saves).toEqual([])
    expect(b.controller.pageStatus().blocking).toBe(false)
    expect([...b.controller.otherSignInPhotoIds()]).toEqual(['p1'])
    expect(bytes(kv)).toEqual(before)
  })

  it('B typing, saving and discarding leaves A’s record alone; A gets it back as a CONFLICT', async () => {
    const kv = memoryKV()
    leave(kv, A, 'p1', 'typed by A')
    const before = bytes(kv)
    const b = editor(kv, B)
    b.controller.seed({ p1: null })
    b.controller.edit('p1', 'typed by B')
    await settle()
    b.controller.discardOrphans()
    b.controller.dispose()
    expect(b.saves).toEqual([{ photoId: 'p1', note: 'typed by B' }])
    expect(bytes(kv)).toEqual(before)

    const a = editor(kv, A)
    a.controller.seed({ p1: 'typed by B' })
    await settle()
    expect(a.controller.textFor('p1')).toBe('typed by A')
    expect(a.controller.statusFor('p1')).toBe('conflict') // never overwrites B
    expect(a.saves).toEqual([])
  })

  it('a photo added while B’s editor is open does not pull in A’s record for it', async () => {
    const kv = memoryKV()
    leave(kv, A, 'p2', 'typed by A')
    const before = bytes(kv)
    const b = editor(kv, B)
    b.controller.seed({ p1: null })
    b.controller.reconcileManifest({ p1: null, p2: null })
    await settle()
    expect(b.controller.textFor('p2')).toBe('')
    expect(b.saves).toEqual([])
    expect(bytes(kv)).toEqual(before)
  })

  it('what the editor writes is stamped, so the same person’s refresh still restores and saves it', async () => {
    const kv = memoryKV()
    const first = editor(kv, A)
    first.controller.seed({ p1: null })
    first.controller.edit('p1', 'typed by A')
    first.controller.dispose() // page killed before autosave
    expect(readOwnJournal(PACK, A, kv).own).toHaveLength(1)
    const again = editor(kv, A)
    again.controller.seed({ p1: null })
    await settle()
    expect(again.saves).toEqual([{ photoId: 'p1', note: 'typed by A' }])
    expect(kv.map.size).toBe(0)
  })

  it('an orphan the editor writes is stamped as well', () => {
    const kv = memoryKV()
    const a = editor(kv, A)
    a.controller.seed({ p1: null })
    a.controller.edit('p1', 'for a removed photo')
    a.controller.reconcileManifest({})
    const { own, otherPhotoIds } = readOwnJournal(PACK, A, kv)
    expect(own.map((r) => r.edit.orphan?.reason)).toEqual(['removed'])
    expect(otherPhotoIds.size).toBe(0)
  })
})

describe('wiring', () => {
  const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

  it('app code reads the journal only through the owner filter', () => {
    for (const f of ['src/lib/photos/caption-autosave.ts', 'src/components/photos/pack-caption-editor.tsx']) {
      expect(read(f)).not.toMatch(/\b(readJournal|loadPersistedStore|hasUnsyncedCaptionDrafts)\b/)
    }
  })

  it('a different sign-in remounts both report caption components', () => {
    const page = read('src/app/properties/[id]/packs/[packId]/report/page.tsx')
    expect(page).toContain('const signInKey = `${ctx.user.id}:${ctx.company.id}`')
    expect(page).toMatch(/<PackCaptionProvider\s+key=\{signInKey\}/)
    expect(page).toMatch(/<SubmittedCaptionRecovery\s+key=\{signInKey\}/)
  })
})
