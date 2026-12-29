# CHARTER

Single source of truth for humans and agents targeting a pragmatic 10–20 year low-churn service. Keep this file under one screen.

## Unit Shape (`cells/<name>/`)
Every unit exposes the same three files (scaffold with `node scripts/new-cell.js <name>`):
- `contract.json` — `{ id, version, in, out, effects, deps }` (no duplicates, no self-deps)
- `core.js` — pure `(state, event, context) => { state, effects }` (never mutate `state`, `event`, or `context`)
- `fixtures/*.json` — saved snapshots (optional `schemaVersion` replays older events through `kernel/upcast.js`)

Outside `cells/`: `kernel/` (`validate.js`, `upcast.js`, `replay.js`), `shell/` (`env.js`, `storage.js`, `event-store.js`, `runtime.js`, `server.js`, `effects.js`, single-package adapters), `scripts/` (`check.js`, `tokenize.js`, `guide-core.js`, `guide.js`, `explore.js`).

## Contracts, Evolution & Durable History
- Breaking `in` or `out` changes auto-bump integer `version` on `npm run gen` (preview: `npm run gen:dry`); `version > 1` requires `upcast(unitId, fromVersion, event)` in `kernel/upcast.js`.
- Optional `deprecated: { date, disableDate?, reason, replacement? }` warns after `date` and fails Gate 2 on/after `disableDate`.
- Optional durable event log (`EVENT_LOG_ENABLED=1`, `STORAGE_BACKEND=ndjson|sqlite`, `DATA_DIR`) sits behind `shell/storage.js` with crash-atomic persist-before-effects outbox (single attempt by default: `pending -> completed | failed`, explicit manual replay) and SHA-256 chain replay verified by `kernel/replay.js` (supports `verify-only` retired-cell mode and anchored segments).
- Preservation specs live in `FORMAT.md` (CC0-1.0 exported schemas & OAIS metadata), `PRESERVATION.md`, and `LICENSE` (MIT code, copyright `inscrutableperception`).
- Bounded exceptions live in `package.json` under `charter.waivers` (`{ gate, match, reason, expires }`); approved/blocked custom globals live in `charter.pureGlobals` and `charter.forbiddenGlobals`.

## Dependency Rule (One-Way)
- `kernel/` → `kernel/` and `node:crypto` (`createHash` import only; zero third-party packages)
- `core.js` (`cells/*`) → own `contract.json` only (zero third-party packages; no cross-cell imports)
- `shell/adapters/` → at most one allowlisted third-party package per adapter file
- `shell/` entrypoints → `kernel/`, `cells/`, `shell/adapters/`, `shell/env.js`, `shell/storage.js`, `shell/runtime.js`, and Node built-ins

## Purity & Config Rules
- Pure code (`kernel/`, `core.js`): tokenizer-checked 3-tier globals — explicit deny (`Date`, `Math.random`, `eval`, `Function`, `globalThis`, `Intl`, host globals) → pre-seeded pure JS (`charter.pureGlobals`) → read-only bare `node:vm` auto-allow with advisory (never auto-edits `package.json`) → unknown global blocks (1-key `[p]`/`[b]`/`[w]` in `guide.js`).
- Runtime config: read `process.env` in `shell/env.js` only (blocking Gate 4). Env vars are only for secrets or values that differ per host/deployment — never policy knobs (retries, timeouts, page sizes) or derived subpaths; keep `shell/env.js` <= 7 entries (advisory if exceeded).
- Tests (`*.test.js`): no mocks, stubs, or monkeypatching; use `os.tmpdir()` and `127.0.0.1:0`.

## Single Gate
Run `npm run check` (`npm run check:ci` in CI/hooks; enable hook via `git config core.hooksPath .githooks`):
1. One-way imports, tokenizer purity & 3-tier globals, `createHash` allowlist, adapter allowlist
2. `contract.json`, regex safety, `schemaHash`/`upcast.js`, `deprecated`, input immutability, PII keys & values, fixtures, multi-pass exploration, `charter.waivers` expiry
3. `shell/wiring.gen.js` read-only sync check
4. Shell wiring (`server.js`, `effects.js` all export styles), dangling refs, `shell/env.js` single registry & `<= 7` cap advisory, unused files
