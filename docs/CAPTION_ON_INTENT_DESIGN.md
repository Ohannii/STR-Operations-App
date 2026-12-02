# Option A: capture captions on the upload intent (design only)

**Status: document only, for lead review.** It contains no migration, and nothing here has been run. It implements the lead decisions of 2 Dec 2026 (issue #77) and refines the comparison in comment 7308764035. SQL below is a sketch, not a file to apply.

Read at `main` `ca58894`: migrations `20260718120000`, `20260721090000` and `20261022090000`, `photo-queue.ts`, and `photos/actions.ts`.

## 1. Goal and limits

- A capture caption is stored on its existing `photo_upload_intents` row while the photo is unattached. After attach, `photos.notes` is the only source.
- **Guarantee:** an edit the server has acknowledged survives loss of the phone.
- **Not guaranteed:** edits that are offline, unsent or rejected. They stay on the phone and must be labelled "not synced".
- Unchanged: preview, explicit Attach, submitted-pack immutability, the meaning of `photos`, and finalize. Option B stays parked.

## 2. Findings that change the earlier proposal

1. **The client ignores the attach answer.** `attachEvidencePhoto(sBatch)` looks only at the RPC *error*. On any success the phone deletes its queue record. A new return value such as "caption differed" would be invisible to installed builds, and they would still drop the text. Conflicts therefore need a **new RPC** for new builds, and an **error** for old ones.
2. **"Write onto a blank caption" is not safe on its own.** Someone may have blanked the caption deliberately. A late replay must be able to tell "never captioned" from "blanked by choice" (section 5).
3. **The capture queue is not filtered by sign-in.** `listQueuedForPack` selects by pack only, and the drain runs under whoever is signed in. On a shared phone, B's session can create the intent or attach for a photo A took, so `created_by` itself can be wrong. **This is a prerequisite client fix**: drain and display only records whose `userId` and `companyId` match the session. Without it, a correct server rule protects the wrong name.
4. **Table-level `SELECT`.** `authenticated` has `SELECT` on the whole intents table, so a new `note` column would be readable by every company member, including captions of discarded photos. Column grants are needed (section 3).

## 3. Schema (additive)

On `public.photo_upload_intents`:

| Column | Type | Meaning |
|---|---|---|
| `note` | `text` | canonical caption, ≤ 2000 characters; null = blank |
| `note_version` | `integer not null default 0` | 0 = never captioned here; +1 per accepted edit |
| `note_edit_id` | `uuid` | the last accepted device edit (idempotent retry) |
| `note_updated_at` | `timestamptz` | server time of that edit |
| `late_note_open` | `boolean not null default false` | recovery attached the photo with no caption, and nobody has edited it since |

No `note_updated_by` is needed: only `created_by` may write it. No backfill: existing rows stay at version 0 and keep today's behaviour.

**Privileges:** revoke table-level `SELECT` from `authenticated` and grant it on the existing columns only, not on the new ones. The app's two direct reads use `id`, `created_at`, `created_by`, `evidence_pack_id` and `state`, so they keep working; the preflight must confirm there are no other readers. RLS policies are unchanged. There is still no direct insert or update.

## 4. Who may do what

| Action | Photo's author (`intent.created_by`) | Another company member |
|---|---|---|
| Write or read the intent caption | yes | no |
| Attach (from the device) | yes | **refused** (`42501`); the device keeps its record |
| Recover (from Storage and the intent caption) | yes | yes: the deliberate way for a colleague to finish the pack |
| Edit the caption after attach | yes | yes, as today (audited, draft only) |
| Discard an unattached photo | yes | yes, as today (audited) |

- `photos.uploaded_by := intent.created_by` in both attach and recover. The caller never supplies it.
- `auth.uid()` is recorded only as the audit actor. A colleague can complete a photo without becoming, or pretending to be, its author.
- `create_prearrival_photo_intent` today returns an existing intent to any member. It should refuse a different user, so that nobody can re-upload bytes into someone else's slot.
- **Cost of refusing:** if B's phone holds A's queue records, they wait until A signs in, or someone uses Recover. That is visible and loses nothing.

## 5. RPCs

All are `security definer` with an empty `search_path` and schema-qualified names, revoked from `public` and `anon`, and granted to `authenticated`. All take locks in today's order: **pack, then intent, then photo**. Attach and recover keep the pack `FOR SHARE` lock; caption edits on photos and submit keep `FOR UPDATE`, so a late caption write can never interleave with submit.

### 5.1 `set_prearrival_intent_caption` (new)

`(p_photo_id uuid, p_note text, p_expected_version int, p_edit_id uuid) returns jsonb`

Checks: signed in; draft pre-arrival pack; company member; `auth.uid() = created_by`; length ≤ 2000. Then, under the intent lock:

| Condition | Result |
|---|---|
| intent `discarded` | `discarded`, no write |
| intent `completed` | `use_photo`, no write; the client switches to `set_prearrival_photo_caption` |
| `p_edit_id = note_edit_id` | `unchanged` with the current version (retry of a lost response) |
| `p_expected_version <> note_version` | `stale` with the current version, edit id and text (the caller is the author) |
| otherwise | write, version + 1, `saved` |

A delayed retry of an *older* own edit comes back `stale`. The client keeps one request in flight per photo. It treats `stale` as its own earlier save when the returned `note_edit_id` is one it sent itself; only then may it rebase.

### 5.2 `attach_prearrival_photo_v2` (new, for new builds)

Today's arguments plus `p_expected_version int, p_edit_id uuid`; returns `jsonb {photo, note}`.

| Case | Photo | Caption | `note` |
|---|---|---|---|
| First attach, version matches | inserted | `p_note` | `saved` |
| First attach, same edit id | inserted | `intent.note` | `saved` |
| First attach, version differs, same text | inserted | `intent.note` | `saved` |
| First attach, version differs, other text | inserted | `intent.note` | `conflict` |
| Replay, same text as `photos.notes` | unchanged | unchanged | `saved` |
| Replay, `late_note_open` and caption blank | unchanged | `p_note` written and audited | `saved` |
| Replay, anything else | unchanged | unchanged | `conflict` |

On `conflict` the client may release the image bytes but **must keep the text**, labelled "not in the report", until the author chooses. PR #80's decision panel already has that shape. `saved` is the only answer that clears a local caption.

### 5.3 `attach_prearrival_photo` (existing signature, old builds)

- Adds the author check, and sets `uploaded_by` from the intent.
- First attach with `note_version = 0`: `p_note`, exactly as today.
- First attach with `note_version > 0` and different text: **error**. The old client keeps its record and retries. This needs an old tab and a new tab on the same photo, so it should be rare. Recover or a reload resolves it.
- Replay: fills the caption only when `late_note_open` and the caption is blank. If the text differs from a non-blank caption: **error** rather than success, for the same reason. This can block that old build's pack until it reloads into the new build, which is better than losing text but must be tested.
- Replay with a blank `p_note`, or the same text: `already_completed`, as today.

### 5.4 `recover_prearrival_photo_intent` (redefined, same signature)

- Copies `intent.note` into `photos.notes` on insert.
- Sets `late_note_open = true` only when it inserted the photo and `note_version = 0`.
- Writes an audit event with the actor. Return values do not change, so PR #80's strict answer check still holds.

### 5.5 `set_prearrival_photo_caption` (redefined, same signature)

One addition: a `saved` result sets `late_note_open = false`. After someone edits (or blanks) the caption, no late replay can write it. Submit needs no change: the pack is no longer a draft, so every late write is refused.

`late_note_open` covers the one case it can prove. Reviewing a blank caption and leaving it blank writes nothing, so a late caption by the author may still fill it while the pack is a draft. That is audited and visible in the report before submit.

## 6. Audit and privacy

| Event | Recorded | Not recorded |
|---|---|---|
| `photo_intent_caption_update` | actor, photo, pack, versions, edit id, `is_blank` | caption text |
| `photo_attach` / `photo_recover` | actor, author, pack, caption version used | caption text |
| `photo_late_caption_applied` | actor, pack, edit id | caption text (it is now in `photos.notes`) |
| `photo_caption_conflict` | actor, pack, both versions and edit ids | **either text** |

The existing photo-caption audit, which does store before and after text, is unchanged. Autosave can create many rows: the client's debounce limits that, and an event per accepted edit is proposed first. The lead may prefer one event at hand-over.

Conflict rows must be written in a transaction that commits. An RPC that raises an error rolls its audit row back, so the old-build errors in 5.3 **leave no audit trail**; only server logs show them.

**Discarded photos:** the intent caption is frozen and unreadable through the API. A retention period and purge job need their own review.

### Optional, separate: conflict quarantine

Only if field use shows that rejected text is lost with the phone. It would be its own table, not the audit trail: author-only access through RPCs, one row per photo and edit, deleted on resolution, and at most 14 days' retention (proposed). It needs its own privacy review. Until then, rejected text is phone-only and the app must say so.

## 7. Client states

| State | Label idea | Clears local text? |
|---|---|---|
| only on this phone | "On this phone, not synced" | no |
| sending | "Saving…" | no |
| `saved`, photo unattached | "Caption saved. Photo not attached yet" | no: keep it until attach |
| `conflict` or `stale` | "Two captions: choose one" | no |
| attach `saved` | "Saved" | yes, that exact edit only |

If the intent does not exist yet (offline capture), the text waits locally and is sent with expected version 0 once the intent exists. The "attach all" caption is applied by the client before attach, so it needs its own edit id.

## 8. Races to prove

| Race | Expected |
|---|---|
| Autosave vs attach | Serialised by the intent lock. A later autosave gets `use_photo` |
| Autosave vs recover by a colleague | Recover copies the last accepted version. A later autosave gets `use_photo`, and the author's text goes through the photo compare-and-set |
| Autosave vs discard | Either order ends discarded; no resurrection |
| Two tabs | One saves, one is `stale`; nothing is overwritten |
| Lost response, then retry | Same edit id: `unchanged` |
| Recover with no caption, then late attach by the author | Filled once, audited |
| Recover, someone edits or blanks, then late attach | `conflict`; text kept on the phone |
| Late attach vs submit | Submit first: late attach refused, phone text kept, pack unchanged. Attach first: the submit manifest's baseline no longer matches, giving `caption_conflict` |
| B signed in on A's phone | B's session sends nothing of A's (prerequisite); the server refuses if it tries |
| Storage object missing | As today: `23514`, recapture or exclude. The intent caption is kept |

## 9. Rollout (each step needs its own approval)

1. **Prerequisite client PR:** the capture queue filtered by sign-in (finding 3). No migration.
2. **Small diagnostics PR**, separate, as the lead decided.
3. **Migration PR with tests, not applied.** A local disposable PostgreSQL suite covers every row in sections 4, 5 and 8, old-build calls, column privileges, and concurrent sessions for the lock order. Report the file and its SHA-256.
4. **Read-only preflight** (needs approval to run on production): function signatures match the repository; counts of pending intents in draft packs; photos in draft packs where `uploaded_by` differs from `created_by`. Counts only. Existing rows are not rewritten.
5. **Apply the migration** before the app. The current build must keep working, apart from the deliberate refusals in sections 4 and 5.3. If the prerequisite is not live on the phones yet, those refusals will appear as stuck uploads, so step 1 must come first.
6. **Deploy the app**, then pilot on one phone with the PR #80 Android checklist.

**Rollback:**
- App first: the old build works against the new functions.
- Functions next: restore the previous bodies in a new reviewed migration. If captions already sit on unattached intents, restoring the old `recover` would drop them. Keep the new recover, or let those packs finish first.
- Never drop the columns while any unattached intent has `note_version > 0`.

## 10. Decisions needed from the lead

1. Colleague attach: refuse and use Recover instead (proposed), or allow with the author unchanged?
2. Old builds on a caption conflict: an error that keeps the text but may block that pack until reload (proposed), or today's silent success?
3. Column grants on the intents table, as in section 3: agreed?
4. Audit: one event per accepted autosave (proposed), or one at hand-over?
5. Retention for captions on discarded intents.
6. Is the sign-in filter on the capture queue a separate PR before this work (proposed)?
