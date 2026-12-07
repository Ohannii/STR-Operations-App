# Android acceptance: caption recovery safety net (PR #80)

Status: **not run yet.** Passing unit tests or a Vercel preview is not Android acceptance.

## 1. Rules

- **Never use the live database.** `str-ops-staging` is production. That includes the test apartments Test 1 and Test 2, which need Anni's separate approval.
- **Treat the Vercel preview as live.** Nobody has proven that it uses a different database.
- **Synthetic data only.** No guest names, real apartments or staff captions in photos, text, screenshots or results.
- **Never use the inspector's original phone.** Do not clear its site data, reinstall anything on it or sign out of it.
- **No Asana.** Leave every Asana variable unset. Do not report an issue from a photo.
- Use a spare phone or a separate test browser profile.

## 2. Environment (lead decision 7 Dec: local only)

The app and a disposable Supabase (Postgres, Auth, Storage) run on one computer. A spare phone connects **by USB** through `adb reverse`. Nothing is exposed to the internet.

### 2.1 Hard boundaries

- **Run `supabase` commands only inside the dedicated test worktree** (`C:\Users\annem\Projects\STR-wt\fix-photo-recovery-captions`). **Never** run them in the owner's main folder (`C:\Users\annem\Projects\STR-Operations-App`): its Supabase CLI is **linked to the production project** (`supabase/.temp/project-ref`).
  - Before every session, `cd` into the test worktree and confirm `Test-Path supabase\.temp` prints `False`. If it prints `True`, stop.
- **Allowed commands, and only these:** `supabase start`, `supabase status` and `supabase stop` (with or without `--no-backup`).
  - **`supabase db reset` is not allowed.**
  - **Never:** `link`, `db push`, `db reset`, `migration repair`, `--linked`, `--db-url` or `--project-ref`.
  - Claude Code's permission rules deny every `supabase` command. The owner runs them, or approves a narrow exception.
- **No `.env` or `.env.local` in the test checkout.** Values are set in the shell for that session only.
- **No Asana, Hostaway or Vercel variables** in that shell. Before starting, check with `Get-ChildItem env: | Where-Object Name -Match 'ASANA|HOSTAWAY|SUPABASE|VERCEL'`, which shows names only. Any match from a profile or a previous session must be removed for that shell.
- **No public tunnel and no plain LAN address.** `http://192.168.x.x:3000` is not a secure context, so the camera fails. A tunnel needs a separate security review.

### 2.2 Steps

1. **Prepare (once):**
   - Docker Desktop must be running.
   - Install Android platform tools, which provide `adb`. It is not installed on this computer today.
   - On each spare phone, enable Developer options → USB debugging.
2. **Start a fresh local stack** in the test worktree (after the `Test-Path` check above):
   - Run `pnpm.cmd exec supabase stop --no-backup`. This discards any earlier local test data. On the very first run there is nothing to stop.
   - Then run `pnpm.cmd exec supabase start`.
   - It prints the local API URL (`http://127.0.0.1:54321`) and local-only anon and service keys. These are generic local keys, not production keys; still, do not paste them anywhere public.
3. **Prove migrations replay:** a fresh `supabase start` builds the empty local database from every file in `supabase/migrations/`. If it reports a failing migration, **stop and report the file name**. Do not edit an applied migration. For a clean database later, repeat step 2; never use `db reset`.
4. **Synthetic data:**
   - Create one company and one property, both named `TEST …`.
   - Create two users, inspector A and inspector B, through the app's normal sign-up on the local stack. Local emails go to the local mail viewer at `http://127.0.0.1:54324`.
5. **Run the app** in the same shell:
   - Set `$env:NEXT_PUBLIC_SUPABASE_URL='http://localhost:54321'` and the local anon key printed in step 2. Set the server key only if the app needs one locally.
   - Then run `pnpm.cmd build` and `pnpm.cmd start`.
6. **Connect the phone:**
   - Run `adb devices`; the phone should be listed as `device`.
   - Run `adb reverse tcp:3000 tcp:3000` and `adb reverse tcp:54321 tcp:54321`.
   - In Chrome on the phone, open `http://localhost:3000`.
7. **Preflight (record it on the result sheet before any test):**
   - In `chrome://inspect` → the tab → Network, sign in and open a pack. **Every** request goes to `localhost:3000` or `localhost:54321`. Any `*.supabase.co`, `asana.com`, `hostaway.com` or `vercel.app` request means **stop**.
   - The camera opens on the capture screen. That proves the secure context.
   - In the console, `location.origin` is `http://localhost:3000`.
8. **Finish:**
   - In the test worktree, run `pnpm.cmd exec supabase stop --no-backup`. This discards the synthetic data.
   - Run `adb reverse --remove-all`.
   - Clear the test phone's site data for `localhost`. Do this on the spare phone only.

Unplugging the cable cuts the phone off from the computer: the app and the database become unreachable. That is a deliberate network loss. For T3 and T4, unplug during the wait, then reconnect and rerun the two `adb reverse` commands before returning to the app.

Create one synthetic company, one property, and two users: inspector A and inspector B.

## 3. Devices

Run everything on one low-end TECNO and one Samsung. Record for each: model, Android version, Chrome version, free storage, and whether the app was opened in Chrome or as an installed app.

## 4. Tests

Captions follow the pattern `TEST photo 01` to `TEST photo 45`, so any loss or swap is visible.

| # | Steps | Pass when |
|---|---|---|
| T1 | Capture 45 photos with captions, attach all, open the report, submit | 45 photos, 45 correct captions, pack submitted |
| T2 | Capture 45 with captions and do **not** attach. Open the property page and tap **Recover all** | Progress is shown; each photo is attached once; each caption is restored, or honestly reported as not found |
| T3 | Capture 45, do not attach. Take a 20+ minute phone call, return | Photos and captions are still there, or the app says truthfully what is missing. Nothing is silently blank |
| T4 | As T3, but switch apps and lock the screen for 20+ minutes | As T3. Note whether Chrome reloaded the page |
| T5 | Start **Recover all**, then cut the network part-way. Reconnect and tap it again. Repeat with the page closed part-way | No duplicates; unknown results say unconfirmed; the retry finishes; a newer caption is never replaced |
| T6 | Delete one uploaded image from **local** Storage, then Recover all | That photo is reported missing (recapture or exclude); the others recover |
| T7 | Type different captions for one photo on the phone and on a second device's report | The conflict is shown with both texts; submit is blocked until a choice is made |
| T8 | Type a caption in a second tab just before tapping submit in the first | The submit check sees it and asks |
| T9 | Capture on `http://localhost:3000`, then open `http://127.0.0.1:3000` (a different browser origin, same phone) | The second origin says no caption was found in **this browser**. It does not claim the caption is gone. The first origin still has it |
| T10 | **Submitted pack:** after submitting, open the report with leftover phone text | The text can be copied; the submitted captions do not change |

### Same phone, different sign-in

| # | Steps | Pass when |
|---|---|---|
| S1 | A types **report** captions offline and closes the page. Sign out, B signs in, opens the same **draft** report online | B sees none of A's text. Nothing of A's is saved to the server. B sees only a generic notice and can still submit |
| S2 | As S1, with the pack submitted before B opens it | B sees only the generic notice: no text, no discard button for A's text |
| S3 | B types and submits different text. A signs back in | A can copy their own text. The submitted pack is unchanged |
| S4 | B types a caption on the same photo in a draft; A returns | A sees a conflict with both texts; nothing is overwritten |
| S5 | A leaves **capture-screen** captions unattached; B opens the property page and the report | No A text on the recovery panel or the report |
| S6 | As S5, but B opens the **capture screen** of the same pack | **Known gap, expected to fail:** the capture queue is listed per pack, not per sign-in. Record what B sees and who becomes the uploader |

### Upgrade

| # | Steps | Pass when |
|---|---|---|
| U1 | On the current production code (`ca58894`), type report captions offline and close. Switch to this build, same origin | The old records are kept but not shown, and the generic notice appears (see section 6) |

## 5. Measurements

Run on each phone with the 45-photo pack **unattached** (largest queue). Report the median and the slowest of 5 runs. No pass limit has been agreed; the lead decides.

| Measure | How |
|---|---|
| Queue caption read | Snippet below |
| Tap **Submit** → request sent | `chrome://inspect` → Performance |
| Recover all, 45 photos | Stopwatch, on a stated network |
| Errors | Any "photo storage could not be read" message (the app's read limit is 8 s) |

Read-only snippet for the `chrome://inspect` console. Open the app first, and replace `PACK_ID`. It mirrors the app's cursor and prints only a count and a time, never caption text:

```js
(async () => {
  const dbs = await indexedDB.databases()
  if (!dbs.some((d) => d.name === 'dropinn-evidence')) return 'no queue in this browser'
  const db = await new Promise((ok, no) => {
    const r = indexedDB.open('dropinn-evidence')
    r.onsuccess = () => ok(r.result)
    r.onerror = () => no(r.error)
  })
  const t0 = performance.now()
  let n = 0
  await new Promise((ok, no) => {
    const tx = db.transaction('queued_photos', 'readonly')
    const c = tx.objectStore('queued_photos').index('by_pack').openCursor(IDBKeyRange.only('PACK_ID'))
    c.onsuccess = () => {
      if (!c.result) return
      void c.result.value.note
      n += 1
      c.result.continue()
    }
    tx.oncomplete = ok
    tx.onabort = () => no(tx.error)
  })
  db.close()
  return { records: n, ms: Math.round(performance.now() - t0) }
})()
```

The cursor still materialises each whole record, including its Blob handles. Do not describe the read as free.

## 6. Before any release

Report captions typed on an **older** version carry no owner. This build keeps them on the phone but shows them to nobody, because it cannot prove whose they are. They do not block submitting.

The new build never assigns those records to whoever is signed in now. So the release needs proof, **before** the upgrade, that no such unsynced text is still waiting. A staff reminder on its own is not proof.

### 6.1 Why a database check covers most of the risk

Report captions are typed only on the **report page** of a **draft** pack, and only for photos already **attached** to it. Submitting a pack saves its captions to the server first. So unsynced report text can only be waiting for:

- (a) **draft packs that have attached photos**. The check below lists these.
- (b) photos in packs that were later **submitted** while an older edit stayed on a phone, or **discarded** (soft-deleted) drafts. The database cannot see these; the inspector steps in 6.3 cover them.

### 6.2 Read-only database check (Claude desktop, immediately before release)

Run it on the live project in **read-only** mode, as close to the deploy as practical, and once more right after the deploy. It returns IDs and counts only: no names, no caption text.

```sql
-- READ ONLY. Draft pre-arrival packs that have attached photos.
select
  ep.id                      as pack_id,
  ep.property_id,
  ep.created_at::date        as pack_started,
  count(p.id)                as attached_photos,
  count(p.id) filter (where coalesce(btrim(p.notes), '') = '') as attached_without_server_caption,
  max(p.created_at)          as last_attached_at,
  count(distinct p.uploaded_by) as uploaders
from public.evidence_packs ep
join public.photos p
  on p.evidence_pack_id = ep.id
 and p.deleted_at is null
where ep.status = 'draft'
  and ep.deleted_at is null
  and ep.pack_type = 'pre_arrival'
group by ep.id, ep.property_id, ep.created_at
order by last_attached_at desc;
```

- **Pass:** zero rows. No open draft report exists, so no unsynced report caption can be waiting for one. Record the time of the check and the number of rows.
- **Rows returned:** the release waits. For each pack:
  - The manager asks the uploader to do step 6.3 for that pack and confirm.
  - Then rerun the check. A pack may stay a draft once its inspector has confirmed "Captions saved" on their own phone and browser; record that confirmation against the pack ID.
- **The post-deploy rerun:** any pack whose `last_attached_at` is later than the pre-deploy check was touched in the gap. Its inspector does 6.3 again.
- Packs with only **unattached** uploads (photo upload intents, as on 7 Dec) have no report page yet, so they hold no report captions. Capture captions are protected separately by the queue, and this check does not cover them.

### 6.3 Inspector steps (for what the database cannot see)

Each inspector, on **their own phone and the same browser they usually use** (Chrome or the installed app), before the update:

1. Open every pre-arrival pack they still have as a draft and go to its report page **while online**.
2. Wait for **Captions saved**. If the page shows a conflict, an orphan or "not saved", tap **Copy my captions (backup)** and send the text to the manager.
3. Open the report of any pack they submitted in the last two weeks. If it shows leftover text from this phone, copy it to the manager.
4. Tell the manager: done, the phone model, and the pack(s) checked. No caption text in chats or GitHub.
5. Do not clear browser data, sign out, uninstall the app or use private browsing.

**Escalate before release** if an inspector's phone is offline, lost, broken or unavailable, or if the inspector cannot sign in. The manager decides whether to wait. The 30 Nov inspector's phone keeps its data untouched; do not use it for this or for testing.

### 6.4 Release record

Release goes ahead only when:

- the check in 6.2 shows zero rows, or every row has a recorded inspector confirmation;
- every active inspector has confirmed 6.3, or has been explicitly escalated and accepted by the owner;
- the owner approves the release.

Keep the record (check time, row count, pack IDs, confirmations by role) out of GitHub if it contains names.

## 7. Result sheet

| Test | TECNO | Samsung | Notes (no personal data) |
|---|---|---|---|
| T1–T10 | | | |
| S1–S6 | | | |
| U1 | | | |
| Queue read, median / slowest (ms) | | | |
| Submit tap → request, median / slowest (ms) | | | |

Commit tested: ____ Date: ____ Tester: role only, no name.

A failure in T1–T10, S1–S5 or U1 blocks release until the lead has reviewed it. S6 needs an explicit lead decision.
