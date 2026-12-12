# AGENTS.md

Guidance for agents working in VolvoInventory. Read this before you scan the repo.

## Stack
- Plain JavaScript, ESM, Node >= 24. The server has no build step: it runs from `src/` directly.
- `cheerio` for HTML extraction, SQLite for local history, Cloudflare D1 for the hosted dashboard, a JSON API, and a Manifest V3 Chrome extension in `extension/`.

## Commands
- Tests: `npm test` (`node --test` with an explicit file list)
- One test file: `node --test test/inventory.test.js`
- Serve API and dashboard: `npm run serve`
- One sweep: `npm run sweep`; recover one page: `npm run recover`
- Verify pagination: `npm run verify`; diagnose one page: `npm run diagnose`
- List or prune stored inventory: `npm run list`, `npm run prune`
- Push to D1: `npm run d1:push`
- Capture a fixture page: `npm run capture`
- Architecture map: `npm run sync:architecture`

## Layout
- `src/` - scraper, store, API server, CLI entry (`src/cli.js`).
- `test/` - `node:test` files, one per concern.
- `extension/` - MV3 extension. `scripts/` - icons, D1 push, drills.

## Rules
- Be polite to the dealer site. Do not raise the request rate, remove delays or parallelise sweeps. A change that fetches harder is a regression, even when it is faster.
- The test script names each file by hand. A new `test/*.test.js` must be added to the `test` script, or it never runs.
- Icons come from `scripts/make-icons.js` (which also runs as `pretest`). Do not hand-edit generated icons.
- The extension is MV3: no remote code, no eval, no inline script.
- Keep SQLite migrations additive. Do not drop a column the dashboard reads.
