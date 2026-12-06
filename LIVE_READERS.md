# Live readers — implementation record

Everything about the live-reader counter and the live dashboard in one place:
what was built, how it works, every file touched, how it deploys, what was verified,
what it costs, and how to turn it off.

---

## 1. What you get

| Surface | What it shows | Where |
|---|---|---|
| Homepage widget | "● N people online · M visits", refreshes every 15 s while the tab is visible | `src/pages/index.astro` |
| Public API | `{"available":true,"liveVisitors":N,"source":"durable-object","stats":{...}}` | `GET /api/analytics/live` |
| Live dashboard | live now, live sessions, peak today, peak all-time, visitors/page views/sessions 24 h, pages/session, 24 h concurrency sparkline, "reading now" paths, top pages, sources | `/admin/live` |
| Dashboard feed | NDJSON frames every 3 s, admin secret required | `GET /api/analytics/live/stream` |
| Historical view | 24 h aggregates + concurrency samples | `/admin/analytics`, `GET /api/analytics/summary` |

Before this work the repo already had a D1-backed live number (45 s window, 15 s polling)
and an admin page that dumped raw JSON. What was missing: true presence that drops when a
tab closes, concurrency history ("how many were live at 14:05"), and a real dashboard.

---

## 2. Architecture

```
browser ──POST /api/analytics/track──► Astro Worker ──batch──► D1
  page_view + heartbeat every 15s         │                    analytics_visitors
                                          │                    analytics_sessions
                                          └──beat()──► movie-presence Worker
                                                        PresenceRoom Durable Object
                                                        presence(session_id, visitor_id, path, last_seen)
                                                          │ 30s alarm: sweep + sample
                                                          └──1 row/min──► D1 analytics_live_samples

browser ──GET /api/analytics/live──► Astro Worker ──snapshotNow()──► PresenceRoom
                                              └─ fallback: D1 count → GA4 realtime → 503

browser ──GET /api/analytics/live/stream──► Astro Worker ──every 3s──► PresenceRoom ──NDJSON──► /admin/live
```

Two Workers:

| Worker | Config | Role |
|---|---|---|
| `movie-presence` | `workers/presence/wrangler.toml` | Owns the `PresenceRoom` Durable Object class and its SQLite storage. Also writes the per-minute D1 sample. |
| `freemoviesuggestion` | `wrangler.json` → `dist/server/wrangler.json` | The Astro site. Binds `PRESENCE` to the other Worker by `script_name`. |

The Durable Object lives in its own Worker because an Astro Worker entry cannot export
extra classes. D1 stays the system of record for visits, page views and sources; the DO
only holds "who is here now".

---

## 3. How a visit flows

1. `src/layouts/Layout.astro` sends `page_view` on load and a `heartbeat` every 15 s while
   `document.visibilityState === 'visible'`. Opting out (`analytics_opt_out=1`) stops both.
2. `POST /api/analytics/track` validates, rate-limits, batches into D1, then mirrors the
   beacon into the presence room through `ctx.waitUntil` — presence is never on the
   response path and can never fail the beacon.
3. `PresenceRoom.beat()` upserts `session_id → last_seen`. A session counts as live while
   `last_seen` is inside the last **45 s**, so a closed tab drops out on its own even if the
   browser never sends a final request.
4. A **30 s alarm** deletes expired rows, writes one aggregate row per minute to
   `analytics_live_samples` (`MAX` on conflict, so a minute keeps its peak), and re-arms
   itself. With nobody present it backs off to 5 minutes.
5. `/api/analytics/live` reads a snapshot from the room; `/admin/live` streams one every 3 s.

---

## 4. Data model

`migrations/0001_analytics.sql` (pre-existing): `analytics_visitors`, `analytics_sessions`,
`analytics_page_views`.

`migrations/0002_analytics_live.sql` (new):

```sql
CREATE TABLE IF NOT EXISTS analytics_live_samples (
  sampled_at INTEGER PRIMARY KEY,
  live_visitors INTEGER NOT NULL,
  live_sessions INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_analytics_live_samples_sampled_at
  ON analytics_live_samples (sampled_at);
```

Inside the Durable Object's own SQLite storage (created in its constructor, never in D1):

```sql
CREATE TABLE IF NOT EXISTS presence (
  session_id TEXT PRIMARY KEY,
  visitor_id TEXT NOT NULL,
  path TEXT,
  last_seen INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_presence_last_seen ON presence (last_seen);
```

Retention (`src/pages/api/analytics/cleanup.ts`): page views 90 d, sessions 180 d,
live samples 90 d.

Tuning constants:

| Constant | Value | File |
|---|---|---|
| `LIVE_PRESENCE_WINDOW_MS` | 45 s | `src/lib/presence.ts` |
| `HEARTBEAT_WRITE_INTERVAL_MS` | 15 s | `src/lib/analytics.ts` |
| `SAMPLE_INTERVAL_MS` (DO alarm) | 30 s | `workers/presence/index.ts` |
| `IDLE_INTERVAL_MS` (alarm backoff) | 5 min | `workers/presence/index.ts` |
| `POLL_INTERVAL_MS` (stream) | 3 s | `src/pages/api/analytics/live/stream.ts` |
| `MAX_STREAM_MS` (stream cap) | 5 min | same |
| `SUMMARY_REFRESH_MS` (dashboard) | 60 s | `src/pages/admin/live.astro` |
| `LIVE_REFRESH_MS` (homepage widget) | 15 s | `src/pages/index.astro` |

---

## 5. Files

New:

| File | Purpose |
|---|---|
| `workers/presence/index.ts` | `PresenceRoom` DO: `beat`, `snapshotNow`, `alarm` (sweep + D1 sample), JSON `fetch` for curl debugging, default Worker entry |
| `workers/presence/wrangler.toml` | DO binding, `new_sqlite_classes` migration, D1 binding |
| `src/lib/presence.ts` | Shared contract: window, room name, snapshot/beat types, defensive binding lookup, snapshot normaliser |
| `src/pages/api/analytics/live/stream.ts` | Auth-gated NDJSON feed, DO-first with D1 fallback, 5 min cap |
| `src/pages/admin/live.astro` | The dashboard (secret form, live cards, sparkline, tables, reconnect backoff) |
| `migrations/0002_analytics_live.sql` | `analytics_live_samples` |
| `tests/presence.test.ts` | 10 tests for all of the above |
| `LIVE_READERS.md` | This file |

Modified:

| File | Change |
|---|---|
| `wrangler.json` | `durable_objects.bindings` → `PRESENCE` / `PresenceRoom` / `script_name: "movie-presence"` |
| `package.json` | `deploy` now also runs `deploy:presence`; added `deploy:presence`, `dev:presence`; test list includes `tests/presence.test.ts` |
| `.gitlab-ci.yml` | `deploy:production` deploys presence Worker + D1 migrations before the app; `deploy:preview` strips the binding |
| `src/pages/api/analytics/track.ts` | Mirrors each accepted beacon into the room via `waitUntil` |
| `src/pages/api/analytics/live.ts` | DO snapshot first, then D1, then GA4; re-exports the window constant |
| `src/pages/api/analytics/summary.ts` | Adds `sessions24h`, `avgPagesPerSession`, `peakLiveToday`, `peakLiveAllTime`, `liveSamples`; new queries are `optionalMany` so a missing table cannot 500 the dashboard |
| `src/pages/api/analytics/cleanup.ts` | Sample retention |
| `src/middleware.ts` | `/api/analytics/live*` never goes through the edge cache |
| `src/pages/admin/analytics.astro` | Link to `/admin/live` |
| `tests/analytics.test.ts` | Asserts the new summary fields |

---

## 6. API reference

`GET /api/analytics/live` — public, no auth, `cache-control: no-store`.
Exactly four keys, unchanged for the homepage widget:

```json
{"available":true,"liveVisitors":7,"source":"durable-object","stats":{"visits":25937,"visitors":25923,"pageViews":25985,"visitsToday":886,"visitors24h":886},"generatedAt":1795610905708}
```

`stats` is the all-time visit counter that rides along with the live number so the
badge needs one request, not two. It is `null` when D1 cannot answer.
`visits` = sessions (always >= `visitors`), `visitors` = unique visitors,
`visitsToday`/`visitors24h` are the last 24 h. The totals are full-table aggregates,
so `src/lib/live-stats.ts` caches them in the `CACHE` KV namespace for
`LIVE_STATS_CACHE_TTL_SECONDS` (300 s). Online is still read from the room every poll.

`source` is `durable-object`, `d1` or `google-analytics`; `503 {"available":false}` when
all three are unavailable.

`GET /api/analytics/live/stream` — requires header `x-analytics-admin-secret`.
`content-type: application/x-ndjson`, one JSON object per line:

```json
{"type":"presence","source":"durable-object","visitors":1,"sessions":1,"paths":[{"path":"/genre/action","count":1}],"generatedAt":1795610906319}
```

Errors: `401 unauthorized`, `405 method_not_allowed`, `503 presence_unavailable`.

`GET /api/analytics/summary` — requires the same header. Adds on top of the existing
metrics:

```json
{"sessions24h":2,"avgPagesPerSession":1,"peakLiveToday":12,"peakLiveAllTime":31,
 "liveSamples":[{"sampledAt":1795610880000,"liveVisitors":1,"liveSessions":1}]}
```

Deliberately NDJSON over `fetch` instead of `EventSource`: EventSource cannot send custom
headers, and the dashboard must authenticate with a header rather than a query string
(secrets in URLs end up in logs).

---

## 7. Deployment

Order matters — the app's `wrangler.json` binds a script that must already exist.

GitLab CI is the real pipeline; it does **not** call `npm run deploy`, and both were fixed.

`deploy:production` (default branch):

```yaml
- $WRANGLER_BIN deploy --config workers/presence/wrangler.toml
- $WRANGLER_BIN d1 migrations apply freemoviesuggestion-analytics --remote --config wrangler.json
- $WRANGLER_BIN deploy --name "$PRODUCTION_WORKER_NAME" --config dist/server/wrangler.json --keep-vars
```

`deploy:preview` (merge requests): strips the binding first, so previews fall back to the
D1 presence count instead of writing into the production room.

```yaml
- node -e "... c.durable_objects={bindings:[]} ..."
```

Manual equivalent:

```bash
npm run deploy:presence                                    # create DO class + storage
wrangler d1 migrations apply freemoviesuggestion-analytics --remote
npm run deploy                                             # build → presence → app
```

`deploy:presence` must run before the app deploy, on any path. The sync Worker
(`workers/wrangler.toml`) is unchanged and still deployed manually — neither pipeline
touched it before and neither does now.

No new secrets or variables are required; the dashboard reuses the existing
`ANALYTICS_ADMIN_SECRET`.

---

## 8. Local development

```bash
npm run dev            # app on :4321 AND the presence Worker on :8787 (scripts/dev.mjs)
npm run dev:app        # app only, e.g. when another dev server already owns :4321
npm run dev:presence   # presence Worker only, for direct probing
```

`npm run dev` starts both because the app's `PRESENCE` binding is a *cross-script*
Durable Object: local dev resolves it through Cloudflare's dev registry, so if
`movie-presence` is not running the beat fails with
`Worker "movie-presence" not found. Make sure it is running locally.` — the live count
still works (D1 fallback), but every heartbeat logs `presence_beat_failed`. Presence is
optional in the combined script: if it cannot boot, the app keeps starting.

If the room is unreachable anyway, `recordPresence` cools down for 30 s after the first
failure and pauses for 5 minutes after three in a row, so the log never floods; a single
successful beat clears the backoff. In a plain Node environment (tests) there is no binding
at all and everything degrades to the D1 path.

Quirk worth knowing: wrangler keeps local state next to the config file it is given, so the
presence Worker's sandbox D1 lives in `workers/presence/.wrangler` while the app's lives in
`.wrangler`. Locally the DO therefore samples into a different file than the dashboard
reads, and `/admin/live` shows an empty sparkline. In production both bindings point at the
same remote database.

---

## 9. Cost

One DO request per heartbeat and one per public live poll.

| Concurrent readers | DO requests / month | Workers Paid cost |
|---|---|---|
| 10 | ~3.5 M | ~$0.40 |
| 50 | ~17 M | ~$2.40 |

Workers Paid includes 1 M DO requests/month, then ~$0.15/M. The free tier (1 M/month) is
not enough for a busy site. Levers if you stay free:

- Raise the heartbeat to 30 s and `LIVE_PRESENCE_WINDOW_MS` to 75 s (presence does not need
  15 s accuracy).
- Serve the public counter from the edge for ~5 s: set `public, s-maxage=5` on
  `/api/analytics/live` and remove it from `UNCACHEABLE_PATHS` in `src/middleware.ts`.
- Keep the dashboard push-based (it is) rather than polling D1 per viewer.

---

## 10. Privacy

No new identifiers and no new cookies. The beacon that already existed is reused, so
`analytics_opt_out` and `analytics_opt_out=1` suppress presence automatically. The DO stores
only `session_id`, `visitor_id`, path and a heartbeat timestamp, and sweeps them within 45 s.
`/admin/*` is excluded from tracking. No IP is stored anywhere.

---

## 11. Verification log

| Check | Result |
|---|---|
| `npm test` | **37/37 pass** (10 new presence tests) |
| `npx tsc --noEmit` (CI gate) | exit 0 |
| `npx astro check` (release gate) | 0 errors, 0 warnings, 4 pre-existing hints |
| `npm run build` | complete; both `/api/analytics/live` and `/api/analytics/live/stream` build without a route conflict |
| `dist/server/wrangler.json` | carries `PRESENCE → PresenceRoom → movie-presence` |
| `wrangler deploy --dry-run` (presence) | bundles, 4.95 KiB gzip 1.92 KiB, both bindings shown |
| Local beacon → DO | `{visitors: 1, sessions: 1, paths: [{path: '/genre/action', count: 1}]}` |
| Local alarm → D1 | row `{live_visitors: 1, live_sessions: 1}` written to `analytics_live_samples` |
| Local stream | NDJSON frame every 3 s; `401` without the secret |
| Dashboard page | HTTP 200, contains its sections; prefill/gating covered by tests |
| Preview binding strip | run against the real generated config: `durable_objects: {"bindings":[]}`, routes/assets/D1 preserved |
| `.gitlab-ci.yml` | parses; production order is presence → migrations → app |

Not verified: an actual `wrangler deploy` to your account (no Cloudflare credentials in this
session), and the dashboard's visual appearance (Playwright is not installed, so layout is
verified by HTTP + DOM-wiring tests only).

---

## 12. Turning it off

Remove the `durable_objects` block from `wrangler.json` and redeploy. `/api/analytics/live`
and the dashboard stream fall back to the D1 count automatically — no code change, no
migration rollback. The presence Worker can be deleted (`wrangler delete --config
workers/presence/wrangler.toml`) or left deployed unused.

---

## 13. Known gaps / next steps

- `analytics_sessions` grows forever between cleanups (180 d, 1 000 rows per call). If "total
  visits" needs to stay cheap, add a daily rollup table instead of counting 180 d of sessions.
- The dashboard sparkline reads at most 1 440 samples. Beyond a day, aggregate hourly.
- The presence room is a single global DO. If you ever need per-page or per-region presence,
  shard the room name (e.g. `getByName('global:' + region)`) and sum the snapshots.
- The sync Worker is still deployed by hand.

---

## 14. Production incident 2026-12-06: live count stuck at 0

**Symptom.** `https://freemoviesuggestion.com/api/analytics/live` always answered
`{"available":true,"liveVisitors":0,"source":"d1"}` and the homepage badge read "0 people live now".

**Two independent causes, both deployment-side — the code was correct:**

1. The `movie-presence` Worker had never been deployed. `wrangler.json` bound
   `PRESENCE → PresenceRoom → movie-presence`, but the script did not exist on the account
   (`code: 10007 This Worker does not exist`), so every `snapshotNow()`/`beat()` threw and the
   route fell back to the D1 count. The whole presence feature was uncommitted local work while
   the deployed app predated it.
2. `migrations/0002_analytics_live.sql` had never been applied remotely: `d1_migrations` only
   listed `0001_analytics.sql`, so `analytics_live_samples` was missing and every per-minute
   sample write failed (`no such table: analytics_live_samples`), leaving the dashboard
   sparkline and both peak metrics empty.

**Fix applied.**

```bash
npx wrangler d1 migrations apply freemoviesuggestion-analytics --remote   # 0002
npx wrangler deploy --config workers/presence/wrangler.toml               # movie-presence
npm run build && node scripts/prepare-cloudflare-deploy.mjs
npx wrangler deploy --config dist/server/wrangler.json --keep-vars        # app with the DO binding
```

**Verified in production.** `/api/analytics/live` → `source: "durable-object"`; one synthetic
heartbeat raised `liveVisitors` to 1 and the room to `{"visitors":1,"sessions":1}`; the row was
then deleted from D1 and the room dropped back to 0 on its own after the 45 s window; the alarm
wrote `analytics_live_samples` (`live_visitors: 1`) so the dashboard chart has data again.
`stats` reported 25,937 visits / 25,923 visitors / 886 in 24 h.

**Rule for next time.** Deploy order is presence Worker → D1 migrations → app. `npm run deploy`
does this; the manual path and any CI must too, otherwise the app silently degrades to the D1
45 s count (which reads 0 whenever nobody happened to load a page in the last 45 s).

## 15. Local `presence_beat_failed` warnings (2026-12-06)

`npm run dev` printed, every ~12 s:

```json
{"message":"presence_beat_failed"}
```

The swallowed error was `Worker "movie-presence" not found. Make sure it is running locally.`
The app's `PRESENCE` binding is cross-script, and in local dev Cloudflare resolves it through
the dev registry — with only `astro dev` running, nothing answers, so every beat failed and the
counter silently used the D1 fallback. Nothing was wrong with the code or production.

Fixes:

| Change | File |
|---|---|
| `npm run dev` now starts app + presence together (`npm run dev:app` is the old astro-only path) | `scripts/dev.mjs`, `package.json` |
| A failed beat cools down 30 s; three in a row pause presence for 5 min; the warning now carries `error`, `failures`, `retryInMs` and a `hint` — at most a couple of lines instead of one per heartbeat | `src/pages/api/analytics/track.ts` |
| `resetPresenceHealth()` test hook + a test proving the backoff calls the room once for five beacons | `tests/presence.test.ts` |

### Follow-up: `"error": "Network connection lost."`

Seen after `npx astro dev stop` + a restart. A hard-killed dev server leaves its record in
wrangler's dev registry
(`%APPDATA%/xdg.config/.wrangler/registry/movie-presence` on Windows,
`~/.config/.wrangler/registry/` elsewhere), and the app resolves the cross-script binding
through exactly that record. If the recorded Worker is gone — or the old `workerd` still holds
`:8787` so the new one cannot bind — the first beat fails with `Network connection lost.` even
though presence is "running".

`scripts/dev.mjs` now handles all of it before Astro starts:

1. reuse a presence Worker that already answers on 8787–8790 (`npm run dev:presence`),
2. otherwise skip a port that is busy but silent, delete the stale registry entry, and start
   the Worker on the next free port,
3. poll the room until it answers (60 s cap) so the first heartbeat cannot race the registration,
4. clear the registry entry again on exit, so the next run starts clean.

Verified locally: stale entry + squatting port → moved to `:8788` and worked; presence already
running → reused; normal start → cleared, ready, then app. `source: "durable-object"` and zero
`presence_beat_failed` lines in all three.
