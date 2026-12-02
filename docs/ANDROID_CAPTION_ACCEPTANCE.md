# Android acceptance: caption recovery safety net (PR #80)

Status: **not run yet.** Passing unit tests or a Vercel preview is not Android acceptance.

## 1. Rules

- **Never use the live database.** `str-ops-staging` is production. That includes the test apartments Test 1 and Test 2, which need Anni's separate approval.
- **Treat the Vercel preview as live.** Nobody has proven that it uses a different database.
- **Synthetic data only.** No guest names, real apartments or staff captions in photos, text, screenshots or results.
- **Never use the inspector's original phone.** Do not clear its site data, reinstall anything on it or sign out of it.
- **No Asana.** Leave every Asana variable unset. Do not report an issue from a photo.
- Use a spare phone or a separate test browser profile.

## 2. Environment (to be agreed before the run)

Proposed: the app and a disposable Supabase on one computer, with the phone connected by USB.

1. Use a checkout with **no** `.env` or `.env.local`, so nothing can fall back to production values.
2. `pnpm exec supabase start`: local Postgres, Auth and Storage in Docker. Do **not** run `supabase link` or `supabase db push`. Whether all migrations replay on an empty database has not been checked; if one fails, stop and report it.
3. In the shell only, set `NEXT_PUBLIC_SUPABASE_URL=http://localhost:54321`, plus the local anon and service keys that `supabase start` prints. Then run `pnpm build` and `pnpm start`.
4. Android platform tools are needed on the computer (`adb` is not installed there today):
   `adb reverse tcp:3000 tcp:3000` and `adb reverse tcp:54321 tcp:54321`.
5. On the phone, open `http://localhost:3000`. Localhost counts as a secure context, so the camera works without a public tunnel.
6. **Stop check:** in `chrome://inspect` → Network, every Supabase request must go to `localhost:54321`. If any request goes to `*.supabase.co`, stop.

USB debugging can keep a phone awake. For the long-interruption tests (T3 and T4), unplug the cable during the wait and reconnect it (rerun `adb reverse`) before returning to the app.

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

So, before release, each person with an open draft report should open it online **on the phone and browser they typed on**, and wait for **Captions saved**. Anything still unsynced should be copied out first. Do not clear browser data.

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
