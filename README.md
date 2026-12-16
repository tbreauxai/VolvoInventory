# Giles Volvo Cars inventory watcher

A local service that reads the public inventory listing pages at
[gilesvolvocars.com](https://www.gilesvolvocars.com), stores a snapshot every 20 minutes in SQLite,
and turns the differences into a change feed. A Manifest V3 Chrome extension shows the feed in the
toolbar and raises desktop notifications for the changes sales cares about.

There is no official API access. The service only requests the server-rendered public listing URLs
plus their own pagination links. `/api/` and `/apis/` are hard-blocked even though Dealer.com embeds a
complete vehicle payload inside the listing HTML. The all-inventory page includes pre-owned vehicles;
the separate used-inventory SRP is client-rendered through a prohibited widget API, so it is not a
crawl source.

---

## What was verified live (2026-12-02)

These facts come from the actual page, not from assumptions:

| Fact | Observed value |
| --- | --- |
| All-inventory page | 104 vehicles advertised, page size **24** |
| Embedded data | `DDC.WS.state['ws-inv-data']['inventory-data-bus2']` → `WIS.inventory[]` (24 rows) |
| Page metadata | `WIS.pageInfo` → `{ totalCount: 104, pageSize: 24, pageStart: 0 }` |
| Next page link | `<link rel="next" href=".../all-inventory/index.htm?start=24">` |
| Vehicle status | per-row `status: "live"` or `"in_transit"`; facet counts 87 On The Lot / 17 In Transit |
| JSON-LD | 24 `Product/Car` offers; `availability` is `InStock` (on lot) or `PreOrder` (in transit) |
| Robots.txt | `/api/`, `/apis/` and `/pixall/` are treated as off-limits and hard-blocked; robots.txt also disallows contact/reserve forms and `mycars`; the watcher additionally blocks every form, finance/credit tool and detail page |
| Price | `pricing.dprice[]` labels, e.g. MSRP `$51,535`, Doc fees `$459`, Internet Price `$51,994` (final) |

The brief mentioned 99 / 50 / 27 vehicles. Live inventory moves; the first sweep records the real
counts and later sweeps compare against those. Nothing is hard-coded to the brief's numbers.

**Live pagination check (2026-12-03):** page 2 was fetched successfully after the client's 429
cooldown: `start=24` returned 24 vehicles with 0 VIN overlap against page 1. The site can still
rate-limit this VM (HTTP 429); the client pauses and retries rather than tightening the loop. Run
`npm run verify` to repeat the check. It now follows every source's own pagination links to the end
(all-inventory 5 pages, new-inventory 3) and prints each page's vehicle count, start, VIN overlap,
page size, advertised total and the drift against that source's configured `expectedCount`. It fails
if any page errors, repeats VINs, falls short of the total, hits the page cap, lists a VIN its
declared superset lacks, or if a source is empty/unmeasured.

---

## Requirements

- Node.js **24+** (uses the built-in `node:sqlite`, no native modules)
- npm
- Chrome/Chromium for the extension (optional)

## Install

```bash
npm install
cp .env.example .env
```

Edit `.env` and set a real contact address:

```dotenv
CONTACT_EMAIL=you@yourdealership.com
```

This address is placed in the scraper User-Agent:
`GilesInventoryWatcher/1.0 (+https://www.gilesvolvocars.com; public inventory monitor; contact: …)`.
The service prints a warning while the placeholder is still in use.

Everything else has defaults in `config/site.json`. Environment overrides: `PORT`, `HOST`, `DB_PATH`,
`RAW_DIR`, `SWEEP_INTERVAL_MINUTES`, `RUN_ON_START`, `PRUNE_INTERVAL_HOURS`, `PRUNE_ON_START`,
`RAW_RETENTION_DAYS`, `SNAPSHOT_RETENTION_DAYS`, `CONFIG_PATH`.

## First run

```bash
# 1. Confirm pagination and the site's own next link (5 requests incl. robots.txt, ~1s apart)
npm run verify

# 2. See what a sweep would produce without storing snapshots, events or raw HTML
npm run sweep -- --dry-run

# 3. Store the baseline (first successful sweep emits no NEW_LISTING alerts)
npm run sweep

# 4. Run the watcher + dashboard + 20-minute schedule
npm start
```

For a machine that should keep watching after you close the terminal or reboot, install it as a
service (see "Run it as a service" below) instead of leaving `npm start` in a shell.

Open <http://127.0.0.1:4319>. The scheduler runs a full sweep on startup and then every ~20 minutes
(with jitter); failures retry after 2, 5 then 10 minutes before returning to the normal interval. It
also prunes retained history on startup and every 24 hours (configurable; see "Retention and cleanup").

Useful commands:

| Command | Purpose |
| --- | --- |
| `npm start` | Dashboard + JSON API + scheduler (`--no-sweep` disables scheduling) |
| `npm run sweep` | One sweep, prints events (`--dry-run` avoids storing snapshots, events and raw HTML) |
| `npm run recover -- --dry-run` | Preview a recovery from a genuine count drop without writing |
| `npm run recover -- --confirm` | Accept a complete, below-breaker sweep as a new silent baseline |
| `npm run verify` | Walks every page of every configured source and reports per-page counts, VIN overlap, page size, advertised total and any shortfall |
| `npm run list` | Full current inventory split into **new**, **likely loaner** and **pre-owned**, one line per VIN with mileage and price (`--json` or `--csv` for the app) |
| `npm run diagnose -- --file page.html` | Layer-by-layer extraction report for saved HTML |
| `npm run diagnose -- --url URL` | Same, fetching one allowed page |
| `npm test` | Offline test suite (extraction, HTTP guards, diff rules, breaker/recovery, pagination and full-source verification including repeated, short, capped and failed pages, expected-count drift, subset mismatch, coalesced failure events, pruning, API, manifest, D1/Pages parity against the local API, and the offline service worker) |
| `npm run drill` | Human-readable replay of new/price/status/mileage/sold/breaker/recovery rules |
| `npm run prune` | Removes snapshots and raw HTML past retention now (also scheduled) |
| `npm run icons` | Regenerates extension PNGs |

Data lives in `data/watcher.sqlite` and `data/raw/<date>/poll-<id>/*.html.gz` (both gitignored).
Raw HTML is retained 7 days by default; snapshots 60 days.

### Retention and cleanup

The running scheduler calls the same `pruneStorage` routine as `npm run prune`:

- snapshots older than `storage.snapshotRetentionDays` (default 60) are deleted
- raw-page rows and `data/raw/<date>` folders older than `storage.rawRetentionDays` (default 7) are deleted
- cleanup runs on startup and then every `schedule.pruneEveryHours` (default 24); set it to `0` to disable
  the automatic timer, or set `PRUNE_ON_START=false` to skip the startup pass
- `--no-sweep` disables the scheduler entirely, including automatic cleanup; run `npm run prune` manually

Event history and vehicle rows are not pruned. Use the dashboard's raw links before retention expires if
you need to diagnose an extraction change.

---

## Run it as a service

`npm start` in a terminal is fine for a first look, but the watcher only has value if it is alive
between visits. Both supervisors below start it on boot and restart it on crash.

### Linux (systemd)

```bash
sudo useradd --system --home /opt/giles-watcher --shell /usr/sbin/nologin giles
sudo mkdir -p /opt/giles-watcher
sudo cp -r . /opt/giles-watcher          # or git clone the project there
sudo -u giles npm ci --omit=dev --prefix /opt/giles-watcher
sudo install -m 644 deploy/giles-watcher.service /etc/systemd/system/giles-watcher.service
sudo systemctl daemon-reload
sudo systemctl enable --now giles-watcher
```

The unit runs `node src/cli.js serve` as `giles`, loads `/opt/giles-watcher/.env` when it exists,
keeps the process alive with `Restart=on-failure`, and writes only to `data/`. Logs go to journald,
which rotates and caps them:

```bash
journalctl -u giles-watcher -f
journalctl -u giles-watcher --since "1 hour ago"
```

If the checkout lives elsewhere, change `WorkingDirectory`, `EnvironmentFile` and `ReadWritePaths`
together; they must all point at the same directory.

### macOS (launchd)

```bash
sudo mkdir -p /Users/Shared/giles-watcher
sudo cp -r . /Users/Shared/giles-watcher
sudo install -m 644 deploy/com.giles.watcher.plist /Library/LaunchDaemons/com.giles.watcher.plist
sudo launchctl load -w /Library/LaunchDaemons/com.giles.watcher.plist
```

`ProgramArguments` hard-codes `/usr/local/bin/node`; on Apple Silicon use
`/opt/homebrew/bin/node`. Adjust it and `WorkingDirectory` if the install path differs. stdout and
stderr go to `data/watcher.log`, so install the rotation rule once:

```bash
sudo install -m 644 deploy/newsyslog.giles-watcher.conf /etc/newsyslog.d/giles-watcher.conf
sudo newsyslog -v
```

### Confirm the service is healthy

1. `systemctl status giles-watcher` (or `launchctl print system/com.giles.watcher`) shows it running.
2. `curl -s http://127.0.0.1:4319/api/health` shows the latest poll, the next scheduled sweep and the
   raw pages stored by it.
3. The scheduler sweeps on startup and that first stored sweep is the baseline: it records the real
   counts and emits no `NEW_LISTING` alerts. Confirm `vehiclesSeen` matches what `npm run verify`
   reported for the same source.
4. Only one process may own `data/watcher.sqlite`. Stop the service before `npm run recover`, a
   manual `npm run sweep`, or `npm run prune`.

---

## How a sweep works

1. **Scope check.** Every URL must be on `gilesvolvocars.com` and under `/all-inventory/`,
   `/new-inventory/` or `/used-inventory/`. The used path remains available for manual diagnosis only;
   it is not a configured sweep source. `/api/`, `/apis/`, `/pixall/`, detail pages, lead forms,
   trade forms, contact forms and finance/credit pages are blocked before any network call.
2. **robots.txt** is fetched and cached for 12 hours. Its rules are evaluated, but the hard path
   allowlist is the tighter limit. A robots failure never widens the allowlist.
3. **Serial requests.** One at a time, 1000 ms minimum gap plus jitter, with the identifying
   User-Agent. HTTP 429 triggers a shared 45 s cooldown and bounded retries; 5xx and network errors use
   backoff.
4. **Pagination.** The next URL comes from the page's own `link[rel=next]` / `start=` links. Each
   fetched page's VINs are compared with earlier pages. A page made only of already-seen VINs stops the
   source and fails the sweep safely. The advertised total is a check, not a stopping condition: a stale
   low total cannot truncate pagination, and reaching `maxPagesPerSource` with links still queued fails
   the sweep rather than processing a partial set. Removal detection is enabled only when every source
   supplied a usable total and `pagination.verified` is true; with a missing total, sightings and
   non-removal events still apply, but missing counts and sold alerts are held
   (`pagination.removalsAllowed: false`).
   The advertised total is also checked against that source's configured `expectedCount`: the sweep
   fails when the site advertises fewer vehicles than `expectedCount` minus
   `crawl.expectedCountTolerance` (15% by default), and warns without failing when it advertises more
   than the band allows. That catches a source which under-advertises while pagination still looks
   perfect. A source may declare `subsetOf` (the `new` source is a subset of `all`); a VIN present in
   the child but absent from its superset in the same sweep fails the sweep, because it proves one of
   the walks was incomplete.
5. **Extraction** runs in this order (all selectors live in one file, `config/site.json`):
   1. embedded Dealer.com inventory JSON (`WIS.inventory`)
   2. JSON-LD `Product/Car` offers
   3. `data-*` attributes / `data-vehicle` JSON on cards
   4. visible DOM text as the last resort
   Missing fields are filled from lower layers by VIN, so a partial redesign degrades gracefully.
6. **Safety gate.** If 0 vehicles come back, if the total is below 70% of the previous successful
   count, if any page failed, if the page cap was reached, if pagination was short/repeated, if a
   source advertised less than its `expectedCount` floor, if a declared subset contained a VIN its
   superset lacked, or if a row carried an invalid VIN, the sweep is marked failed. It emits
   **SCRAPE_FAILED** and does **not** apply removals, missing counts, or price/status events.
7. **Commit.** A clean sweep is applied in one SQLite transaction: per-vehicle snapshots, current
   vehicle rows, staged missing counts, removals after the second clean miss, and events.

### Recovering from a genuine inventory drop

The 70% breaker is intentionally sticky: `previousVehicleCount` comes from the last successful poll, so
a real drop below 70% can otherwise fail every future sweep. Do **not** lower
`changes.breakerMinFraction`, delete the database, or manually mark cars sold. Use the deliberate
recovery path instead:

```bash
# Preview the exact vehicles and counts; writes nothing
npm run recover -- --dry-run

# Accept the new baseline only after confirming the drop is real
npm run recover -- --confirm
```

Run recovery while the service is stopped; one process should own the SQLite file. Recovery is
deliberately narrow. It bypasses only the count breaker, and only when the sweep is
otherwise complete: 0 vehicles, any request/extraction error, a pagination shortfall, a source without
an advertised total, or the page cap still fail the recovery. When it applies, it stores a fresh baseline, writes one `BASELINE_RESET` event,
and marks VINs absent from the new snapshot as retired **without emitting `REMOVED_OR_SOLD` events**.
That avoids a wave of false sold alerts; reconcile the gap manually from the retained raw HTML if you
need a sales list. The next normal sweep compares against the new count. `BASELINE_RESET` is visible in
the dashboard and is notification-off by default in the extension.

Use this only when the lower count is genuinely the site's inventory. If `recover -- --dry-run` reports
errors, fix pagination/extraction first; recovery will not paper over an incomplete scrape.

### Captured fields

VIN (identity), stock number, year/make/model/trim, body style, driveline, exterior and interior
colour, mileage, MSRP, displayed price (e.g. Internet Price / Giles Price), savings when the site
publishes a savings/discount line, Vehicle Status (`On The Lot` / `In Transit`), condition, detail-page
URL, image URL, and which listing sources contained the VIN.

VINs must match `^[A-HJ-NPR-Z0-9]{17}$`. Rows without a valid VIN are skipped and counted so a broken
VIN source shows up in `npm run diagnose` instead of silently poisoning identity.

### Change rules

| Event | Rule |
| --- | --- |
| `NEW_LISTING` | VIN not previously stored (suppressed on the initial baseline import) |
| `STATUS_CHANGED` | Known status differs; In Transit → On The Lot is priority 100 and flagged `arrivedOnLot` |
| `PRICE_CHANGED` | Displayed price differs by **at least $50**; smaller moves are ignored |
| `MILEAGE_CHANGED` | Known mileage differs by at least 1 mile |
| `REMOVED_OR_SOLD` | VIN absent from **2 consecutive clean sweeps** |
| `SCRAPE_FAILED` | 0 vehicles, <70% of previous count, page failure, page-cap hit, pagination shortfall/repeat, source below its `expectedCount` floor, or a subset VIN missing from its superset |
| `BASELINE_RESET` | Deliberate recovery from a genuine below-70% drop; retires missing VINs silently |

Consecutive failed sweeps are **one** event, not one per retry: while the latest `SCRAPE_FAILED` is
unresolved, each attempt updates its `attempts`/`lastFailedAt` payload and message instead of
inserting another row (the scheduler retries at 2, 5 then 10 minutes). The next clean sweep marks it
recovered in place, so a broken selector produces one notification rather than a stream.

Every `PRICE_CHANGED` event stores the old value, new value and delta, and events are never pruned, so
the per-VIN price history and the days since the last price/status/mileage change are derived from
that table rather than duplicated. `firstPrice` comes from the oldest retained snapshot (60-day
retention), so it becomes unavailable for a VIN older than that window.

A returning VIN after removal emits `NEW_LISTING` with `payload.returning = true`. Unseen/seen and
dismissed state are stored on the event, not on the vehicle. `REMOVED_OR_SOLD` requires a sweep whose
pagination totals were usable and verified; an unmeasured total cannot generate a sold alert.

The dashboard has the full feed with vehicle links, Mark all seen and per-item dismiss. The same
actions are available from the API and the extension. Its **Pull fresh data** button starts a sweep
immediately (`POST /api/sweep`); the sweep belongs to the service process, so closing the browser or
the tab does not stop it, and the page can be reopened while it is still running. The dashboard does
not run on a timer. It reads data when the page opens, when you press **Refresh**, or when **Pull
fresh data** finishes. Reload the page to see a scheduled sweep.

## Offline use

After the page has loaded once while online, the browser keeps a saved copy so the dashboard
still opens without a connection:

- The service worker (`public/sw.js`) saves the page shell (HTML, CSS, JS, manifest, icons).
  While online, every page load still goes to the network first and replaces the saved shell,
  so the saved copy is only used when the network fails or the browser is offline.
- Every successful API read is stored in IndexedDB (localStorage is the fallback). When a
  request fails, the page shows the saved answer and a "Saved copy" banner with the time it
  was saved. The browser is asked to keep this storage persistent.
- Inventory groups, search and filters, the manager view, and stores already loaded work from
  that saved copy. Pulling fresh data, seen/dismissed actions, manager note edits and CSV
  downloads need a connection. History tabs (Price Log, Sold Log, Daily Summary) and vehicle
  history pages only work offline after they were opened online once.
- The next online load replaces the saved answers. Clearing site data in the browser deletes
  the saved copy.

---

## API

Bound to `127.0.0.1` by default; no authentication is included because it is loopback-only. CORS is
open so the extension can call it. Change `server.host` only on a trusted network.

### `GET /api/changes`

Query: `since` (event id), `limit` (1–500), `types` (comma-separated), `unseenOnly=1`,
`includeDismissed=1`, `ascending=1` (oldest first; the extension uses this to page through a backlog).

```json
{
  "items": [
    {
      "id": 42,
      "type": "STATUS_CHANGED",
      "vin": "YV4M22RJ6V1598211",
      "title": "2027 Volvo XC60 B5 Core AWD",
      "message": "Status In Transit → On The Lot (arrived) — …",
      "url": "https://www.gilesvolvocars.com/new/Volvo/…htm",
      "priority": 100,
      "createdAt": "2026-12-02T20:45:00.000Z",
      "seen": false,
      "dismissed": false,
      "payload": {
        "status": { "old": "In Transit", "new": "On The Lot", "arrivedOnLot": true },
        "price": 51994,
        "stock": "55759"
      }
    }
  ],
  "count": 1,
  "unseenCount": 1,
  "latestId": 42
}
```

### `GET /api/seen`

Summary used for the badge: `unseenCount`, `totalEvents`, `latestEventId`, `latestEventAt`, and the
latest poll summary (status, counts, pagination verification, error).

### `POST /api/seen`

```jsonc
{ "ids": [41, 42] }        // mark these seen
{ "all": true }            // mark everything seen
{ "dismiss": [7, 8] }      // dismiss items (also marks them seen)
```

### `POST /api/sweep`

Starts a full sweep now and answers `202` as soon as it has started, without waiting for the crawl:

```json
{ "ok": true, "started": true, "message": "Sweep started. …", "scheduler": { "running": true } }
```

The sweep runs inside the watcher service, so closing the dashboard, the tab or the browser does not
interrupt it; reopening the dashboard shows the live state from `/api/health`. Only one sweep runs at
a time: a second request while one is in flight returns `409` with `"A sweep is already running"`. A
manual sweep resets the normal 20-minute timer when it finishes. If the service was started with
`--no-sweep`, automatic sweeps stay off but this button still works.

### `GET /api/inventory`

The whole current inventory (retired VINs excluded), already split the way the app shows it. Every
row carries `vin`, `mileage` and `price` (plus `priceText`, `year`/`make`/`model`/`trim`, `status`,
`condition`, `firstSeenAt` and the detail URL). Each row also carries the price history the watcher has
recorded: `firstPrice` (from the oldest retained snapshot), `priceChanges` (one entry per stored
`PRICE_CHANGED` event with `at`/`old`/`new`/`delta`), `priceChangeCount`, `lastPriceDelta`,
`lastPriceChangeAt`/`daysSincePriceChange`, `lastChangeAt`/`lastChangeType`/`daysSinceChange` for the
most recent price, status or mileage change, and `daysOnLot` from the first sighting. `needsPriceReview`
is true only for a pre-owned row whose last recorded price change is 6+ days old; days on the lot
alone do not set it. New-condition vehicles are split by where they were
listed: `new` means the new-inventory SRP showed it; `loaner` means it was new-condition but appeared
only in all-inventory, which is what the dealer's loaner units look like. Pre-owned is unaffected by
source:

```jsonc
{
  "ok": true,
  "generatedAt": "2026-12-03T16:45:00.000Z",
  "counts": { "total": 103, "new": 54, "loaner": 21, "preOwned": 28, "unknown": 0 },
  "new": [
    { "vin": "YV4M22RJ6V1598211", "group": "new", "condition": "New", "year": 2027,
      "make": "Volvo", "model": "XC60", "trim": "B5 Core", "mileage": 8,
      "price": 51994, "priceText": "$51,994", "status": "On The Lot" }
  ],
  "loaner": [ /* new condition, all-inventory only — likely loaners */ ],
  "preOwned": [ /* same shape, condition Pre-Owned/Certified/Used */ ],
  "unknown": [ /* only when a layer did not publish a condition */ ]
}
```

`npm run list` shows the same rows in the terminal; `npm run list -- --csv` writes them as CSV with a
`group` column (`new` / `loaner` / `pre-owned` / `unknown`), and `npm run list -- --json` prints this
payload. The dashboard's **Inventory** panel shows all three lists (VIN, vehicle, miles, price, last
change, status) and its **Download CSV** button serves `GET /api/inventory.csv`.

### Other read-only routes

- `GET /api/inventory.csv` — the current inventory as CSV, with a `group` column (`new` / `pre-owned` / `unknown`)
- `GET /api/version` — latest finished poll id per store; kept for older dashboard tabs, which poll it (the current page does not)
- `GET /api/health` — poll history, DB counts, scheduler state, robots/UA status, recent raw pages
- `GET /api/raw/:id` — decompressed raw HTML for debugging after a redesign
- `GET /` — dashboard

---

## Chrome extension

The extension does **no scraping**. It only calls the watcher's `/api/changes` and `/api/seen`, so it
works with no dealer tab open and cannot be broken by site CORS changes. The badge, popup list and
notifications all come from SQLite through that API.

### Load it

1. Run the service (`npm start`) and open its dashboard once.
2. In Chrome go to `chrome://extensions`.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the `extension/` folder in this project.
5. Pin the extension. Click its icon; it should show "Connected" and the current changes.
6. Open **Options** (gear) and confirm the server URL (`http://127.0.0.1:4319`). If you use another
   machine or a non-loopback host, Chrome asks for permission for that origin when you save.

### What it does

- Toolbar badge = number of unseen changes (`99+` capped, `!` if the service is unreachable)
- Popup list with type, vehicle title link, VIN/stock/price, relative time, per-item dismiss and
  **Mark all seen**
- Desktop notification for a new listing, a price **drop**, or an in-transit unit arriving
  **On The Lot** (also optional mileage/removal/watcher-failure notifications in Options)
- Options: server URL, polling interval, notifications on/off, and every event type individually
- Polling uses `chrome.alarms` (minimum 1 minute); the background worker also refreshes the badge when
  Chrome starts and when the service settings change

Notifications require Chrome to be running. The watcher keeps collecting history whether or not the
browser is open; the extension catches up from the last notified event id.

---

## After any site redesign

Run the diagnosis first — it tells you which layer still works and which fields disappeared:

```bash
npm run diagnose -- --url https://www.gilesvolvocars.com/all-inventory/index.htm
# or
curl -s -A 'GilesInventoryWatcher/1.0' 'https://www.gilesvolvocars.com/all-inventory/index.htm' > page.html
npm run diagnose -- --file page.html
```

The report includes `primaryLayer`, vehicle count, `pageInfo`, `nextUrls`, per-layer counts
(`embedded`, `jsonld`, `dataAttributes`, `dom`), errors, missing/invalid VIN counts and field coverage.

### 1. Pagination

- `npm run verify` must print `Verdict: all-pages-ok`, list every page of every source, and show **0 overlapping VINs** on each page.
- Every configured source must also report at least one vehicle and a usable `totalCount`. An empty
  source, or one without a total, prints `FAIL` for that source and exits non-zero with
  `Verdict: sources-failed`.
- Confirm `pageSize` (currently 24) and `totalCount`. If the page size changes, update
  `crawl.pagination.pageSizeFallback` in `config/site.json`; pagination still follows the site's own
  links, so a changed step is not assumed.
- If the next link disappears or repeats, add the site's current pager selector to
  `crawl.pagination.nextCandidates`. Never switch to incrementing `?start=` blindly.
- `pagination.verified: false` or a `CountShortfall` in `/api/health` means some pages were not seen;
  sweeps fail safe until this is fixed. Do not relax the 70% breaker to make alerts reappear. If a
  genuinely lower count is confirmed, use the documented `npm run recover -- --confirm` path.

### 2. Card / payload selectors

Everything is in `config/site.json`; do not add selectors in code.

- **Embedded JSON:** update `extraction.embedded.markers[0]` (`scriptContains`, `assignmentContains`,
  `arrayPath`, `pageInfo` paths) if Dealer.com renames `ws-inv-data` / `inventory-data-bus2`.
- **JSON-LD:** check `extraction.jsonld.scriptSelector`, `itemPaths`, and field paths. The site
  currently nests vehicles at `about.offers.itemOffered`.
- **Data attributes:** add the new card container to `extraction.dataAttributes.cardSelectors` and its
  attribute names to `vinAttrs` / `attributes`.
- **DOM fallback:** update `extraction.dom.cardSelectors`, `dom.vin.selectors`, and the per-field
  selectors. The live page ships skeleton cards without VINs, so the DOM layer is intentionally the
  last resort.
- Run `npm run sweep -- --dry-run` and compare the vehicle count with what the page advertises before
  storing anything.

### 3. VIN source (identity)

Order: embedded `WIS.inventory[].vin` → JSON-LD `vehicleIdentificationNumber` → `data-vin` →
visible `.vin` text. If VINs vanish, `diagnose` shows `missingVin`/`invalidVin`; the sweep then returns
fewer or zero vehicles and trips the breaker instead of inventing sold alerts. Do not substitute a
stock number or UUID without deliberately changing the identity model (and expect duplicates).

### 4. Vehicle Status

Currently `status: "live"` / `"in_transit"` in the embedded payload and `InStock` / `PreOrder` in
JSON-LD. Add any new labels to `changes.statusLabels` (keys are lowercased and schema URLs are reduced
to their last segment). This is the source of the sales-critical arrival alert.

### 5. Price, savings, MSRP

The displayed price comes from `pricing.dprice[]` entries (`isFinalPrice` / `TYPE: TOTAL`, labels such
as "Internet Price" or "Giles Price"). MSRP and savings are label lookups. If the dealer adds a new
label, add it to `displayLabelMatches`, `msrpLabelMatches` or `savingsLabelMatches`; verify with
`diagnose` field coverage.

### 6. Confirm the safety net

- A deliberate too-small count must produce `SCRAPE_FAILED`, not a wave of `REMOVED_OR_SOLD`
  (`npm run drill` demonstrates this).
- Confirm raw HTML is being stored for the latest poll (`/api/health` → raw pages, or
  `/api/raw/<id>`), so the next redesign can be diagnosed from the exact bytes the parser saw.

---

## Scraping etiquette and scope

- Only `GET` requests to the configured listing pages, their pagination, and `robots.txt`.
- `/api/`, `/apis/`, `/pixall/`, detail pages, lead forms, trade/credit/finance tools: never requested.
- One request at a time, ≥1 s apart, full sweep every ~20 minutes; no per-vehicle polling.
- Detail-page URLs are stored for links only.
- Custom User-Agent includes the app name and a contact email.
- 429/5xx cause a cooldown and bounded retries, not a tighter loop.

The actual crawl is 8 listing pages at the current sizes (all-inventory 5, new 3). Remove a source
from `crawl.sources` if you want a smaller sweep. All-inventory is the union of new and pre-owned
inventory, so it covers the used VINs; the separate used-inventory SRP is not crawled because its
inventory is loaded client-side from `/api/widget/ws-inv-data/getInventory`, which is out of scope.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `HTTP 429` / long sweep | The site is rate-limiting; the client cools down and retries. Wait, keep the 1 s gap, do not parallelize. |
| `SCRAPE_FAILED: 0 vehicles` | Run `npm run diagnose -- --file <latest raw page>`. The embedded marker or VIN source likely changed. |
| `SCRAPE_FAILED: below 70%` | A partial/broken page or a real inventory collapse. Inspect source counts in `/api/health`; the watcher deliberately does not mark cars sold. For a verified real drop, preview then run `npm run recover -- --dry-run` and `npm run recover -- --confirm`. |
| `Pagination not verified` | Run `npm run verify`; inspect `crawl.pagination.nextCandidates` and whether the next page repeats VINs. |
| `Verdict: sources-failed` | A configured source is empty, did not advertise a usable total, or listed a VIN its `subsetOf` superset lacked. Fix or remove that source; do not treat it as zero inventory. |
| `SCRAPE_FAILED: ... below the configured expectedCount` | The site advertises materially fewer vehicles than `config/site.json` expects. Confirm against the raw page whether inventory really shrank; if it did, update that source's `expectedCount`. `npm run recover` will not bypass this check. |
| `SourceSubsetMismatch` | A VIN under a child source was missing from its `subsetOf` source in the same sweep. One walk is incomplete: run `npm run verify` and inspect that source's pages. |
| Extension says unreachable | Service running? URL exactly `http://127.0.0.1:4319`? Chrome host permission granted in Options? |
| Badge stuck at `!` | `/api/health`; the extension shows the same connection error in its popup. |
| No notifications | Notifications enabled in Options? Event type enabled? Price notifications are drops only; status notifications are arrivals only. Browser running? |
| `EADDRINUSE` | Another watcher is already running on the port; only one process should own SQLite. |

## Deploy the dashboard to Cloudflare Pages + D1

`public/` deploys as static assets, the `functions/api/*` Pages Functions answer the same JSON
from Cloudflare D1, and a sweep can run there too (`cloudflare/sweep.js`, started by
`POST /api/sweep` through `waitUntil`). The long-running Node watcher is still what archives
raw HTML, applies the multi-second 429 cooldowns and schedules itself with timers. There is no
build step — the dashboard is plain HTML/CSS/JS.

### Tracked stores

`config/sites.json` lists every store the dashboard shows. Each one gets its own section in
the UI and its own rows in D1, keyed by `site_id`, so a competitor's VIN can never overwrite
the home store's.

- `method: "crawl"` — collected by the watcher (home store). Counts, change feed and the pull
  button all come from a real sweep.
- `method: "capture"` — collected in a browser and pushed to the same database. These stores
  are never crawled from a server: the two Baton Rouge / Bergeron sites answer `403` and `429`
  to datacenter IPs (Akamai), so `POST /api/sweep?site=…` returns `409` for them instead of
  pretending to work.

1. Create the database and apply the schema:

```bash
npx wrangler d1 create volvo-inventory
npx wrangler d1 execute volvo-inventory --remote --file=cloudflare/schema.sql
```

An existing single-store database needs the migration instead of the schema, which relabels
its rows as `site_id = 'giles'` and keeps seen/dismissed flags:

```bash
npx wrangler d1 execute volvo-inventory --remote --file=cloudflare/migrations/002-sites.sql
```

An existing database also needs the read-model cache table:

```bash
npx wrangler d1 execute volvo-inventory --remote --file=cloudflare/migrations/005-read-models.sql
```

D1 bills **rows read**, not requests (5 million rows read per day on the free plan), so a page
open must not rescan vehicles, events and first prices. `/api/inventory`, `/api/changes`,
`/api/sites`, `/api/health` and `/api/seen` serve their answers from `read_models`: one
precomputed JSON row per answer, rebuilt lazily when missing and dropped whenever a sweep,
capture, `npm run d1:push` or seen/dismiss action changes that store. A manager page open
reads about 20 rows instead of ~2,200, and the cost does not grow with history. Cached rows
carry a schema version, and a read that races a write cannot store its stale answer. Without
migration 005, or when a cached row would exceed 1.5 MB, the routes fall back to the live
query.

2. Put the returned `database_id` into `wrangler.toml`, then deploy. Leave the build command
   empty and use `public` as the output directory:

```bash
npx wrangler pages deploy --project-name volvo-inventory
```

Two Pages projects serve this repo: `volvo-inventory` is the dashboard URL used in this README,
and `volvoinventory` is the extension's cloud fallback. Deploy both after a dashboard change so
they cannot drift:

```bash
npx wrangler pages deploy --project-name volvo-inventory --branch main
npx wrangler pages deploy --project-name volvoinventory --branch main
```

3. After each sweep, copy the result up:

```bash
CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_D1_DATABASE_ID=... CLOUDFLARE_API_TOKEN=... npm run d1:push
npm run d1:push -- --dry-run   # row counts only, sends nothing
```

The token needs D1 Edit permission. `d1:push` replaces the home store's polls, vehicles,
events and first-price rows each run (rows of other stores are left alone), so it is safe to
repeat; snapshots and raw HTML stay on the watcher host.

Limits of the static deployment, by design:

- **One store can be swept, the rest are captured.** `POST /api/sweep` runs a Cloudflare-side
  sweep of the crawled store; capture-only stores answer `409`. The Workers wall-clock budget
  is tighter than the Node watcher's (half-second spacing, no rate-limit retries), so the Node
  watcher remains the thorough crawler.
- **No raw HTML viewer and no live crawler state.** `/api/raw/:id` is not served from Pages,
  and `/api/health` reports `scheduler`/`politeness` as `null`. Everything else — inventory
  groups, price history, days on lot, seen/dismissed state, CSV — is served from D1.

### Daily automatic Giles pull (GitHub Actions schedule)

Cloudflare Pages cannot run a timer itself, and the Cloudflare account has no free Cron Trigger
slots left. The repository therefore schedules the pull with GitHub Actions:
`.github/workflows/daily-giles-pull.yml` runs at 05:00, 06:00, 07:00 and 08:00 UTC and executes
`scripts/daily-giles-pull.js`. The script only pulls during 00:00–01:59 Central Time
(`America/Chicago`), so the pull stays at local midnight through daylight saving time. It checks
`GET /api/health?site=giles` first: if a sweep already succeeded today it skips, and if the latest
poll failed it tries again. Otherwise it calls
`POST https://volvo-inventory.pages.dev/api/sweep?site=giles` and waits for that poll to finish, so
a failed sweep fails the Action. One run lands at 02:00 Central Time and only checks that today's
Giles poll is `ok`; if it is not, that run fails so the alert below still opens when the 01:00
retry never ran. Only Giles is pulled; Baton Rouge and Bergeron remain manual browser captures.
Chrome and the local watcher do not need to be open. The local watcher keeps its own 20-minute
schedule.

Run the workflow manually from the GitHub Actions tab (enable `force` to pull outside the midnight
window), or run `node scripts/daily-giles-pull.js --force` locally (`--no-wait` returns after the
sweep starts).

If the midnight sweep is still not `ok` after its 01:00 retry, or the 02:00 check finds no
successful sweep today, the workflow opens a GitHub issue titled
`Giles midnight sweep failed — YYYY-MM-DD`, assigned to the repository owner (`tbreauxai`), with
the poll error and a link to the failed run. GitHub sends the issue assignment and @mention to
your normal notifications (email and the GitHub mobile app), so you do not have to watch the
Actions tab. A midnight failure that the 01:00 retry fixes does not open an issue. A manual
workflow run that fails also opens an issue. If an open issue for that date already exists, the
workflow does not open a second one. The issue uses the workflow's built-in `GITHUB_TOKEN`
(`issues: write`); no extra secret is needed. Turn on GitHub issue notifications if you have
them off.

### Capturing a competitor page

`POST /api/capture?site=<capture store>` accepts the HTML of a listing page and writes it to
that store only. Three payload shapes are understood: the embedded Dealer.com JSON (Bergeron),
Team Velocity result cards (`div[data-itemid]` with a `data-vin` and a `Results: N Vehicles`
label, which is what Baton Rouge's model pages render), and schema.org `Vehicle` JSON-LD with an
`ItemList`. Save pages from a real browser: a plain "Save page as" can write an empty file on
Akamai-protected sites, while DevTools → Network → the document request → **Copy response** (or
`view-source:` → select all) always works.

```bash
# dry run: parse only, print what the ingest would see
npm run capture -- data/raw/captures/bergeron --site bergeron

# push the saved pages into the deployed database
npm run capture -- data/raw/captures/bergeron --site bergeron --api https://volvo-inventory.pages.dev

# several pages at once: a saved directory, or a bundle the browser produced
npm run capture -- data/raw/captures/baton-rouge --site baton-rouge
npm run capture -- data/raw/captures/baton-rouge/capture.json --site baton-rouge

# a site that never states a store-wide count: name the number it shows
npm run capture -- data/raw/captures/baton-rouge --site baton-rouge --total 80
```

The body can be raw HTML (one page, `curl --data-binary @page.html` works too), a JSON array of
pages, or `{"pages":[{"url","html"}]}`. A bundle is the practical way to capture a store whose
inventory is split across model pages: include the overview page that states the whole count,
then one page per model.

What a capture is allowed to do:

- Every captured vehicle is a sighting: new listings, price changes, status and mileage changes
  are diffed exactly like a sweep.
- Removals need a **complete** snapshot: the unique VINs posted must reach a total the site
  itself declares. Dealer.com publishes one in `WIS.pageInfo.totalCount`; a Team Velocity page
  states it in prose ("Browse 80 total new Volvo vehicles") while rendering only part of the
  list. A schema.org `ItemList` counts only that render, never the store, so it cannot authorize
  removals. `--total <n>` / `?total=<n>` supplies the number shown on the page for sites that
  declare nothing, but it can only raise the requirement, never lower a declared total.
- Saving one page of a 109-car site records prices and still cannot report a car sold. A
  complete capture also needs two clean misses and the 70% breaker.
- A page with no inventory JSON (a block page, a login wall) writes a failed poll and a
  `SCRAPE_FAILED` event instead of an empty inventory.

Every `/api/*` route takes `?site=<id from config/sites.json>` and defaults to the home store;
`GET /api/sites` lists the stores with their counts, which is what the dashboard switcher reads.

Those `/api/*` routes have no authentication, exactly like the local server. On a public URL
anyone can mark events seen or dismissed, so put Cloudflare Access in front of the deployment
if that matters.

## Project map

```
config/site.json        every URL, selector, attribute, JSON path, threshold and schedule value
config/sites.json       tracked stores (home + competitors), their method, status and labels
src/http.js             serial polite client, scope guard, robots, retries/429 cooldown
src/extract.js          layered extractor (embedded → JSON-LD → data-* → DOM)
src/sweep.js            pagination, breaker/recovery, snapshots, verify-pagination
src/inventory.js        current inventory split into new/pre-owned for `npm run list`, CSV and the API
src/diff.js             change events, SCRAPE_FAILED, BASELINE_RESET
src/prune.js            shared snapshot/raw retention cleanup
src/scheduler.js        sweep retries, scheduled pruning
src/db.js               SQLite schema and queries
src/raw.js              gzipped raw HTML storage / safe reads
src/server.js           JSON API + dashboard + raw HTML viewer
public/                 dashboard (no build step) and offline service worker
cloudflare/             D1 schema, site migrations, the Pages sweep/capture and shared read helpers
scripts/capture.js      posts browser-saved competitor pages to /api/capture
scripts/daily-giles-pull.js  GitHub Actions entry that starts the Giles sweep at midnight Central Time
scripts/alert-giles-failure.js  opens a GitHub alert issue when the final Giles sweep fails
.github/workflows/      scheduled workflows (daily-giles-pull.yml)
functions/api/          Pages Functions serving the dashboard API from D1
extension/              Manifest V3 extension (load unpacked)
deploy/                 systemd unit, launchd agent and newsyslog rule for running as a service
test/ + scripts/        offline tests and the rules drill
```
