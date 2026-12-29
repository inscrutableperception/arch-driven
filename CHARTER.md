# CHARTER

Single source of truth for humans and agents. Keep this file under one screen.

## Unit Shape (`cells/<name>/`)
Every unit exposes the same three files (scaffold with `node scripts/new-cell.js <name>`):
- `contract.json` — `{ id, version, in, out, effects, deps }` (no duplicates, no self-deps)
- `core.js` — pure `(state, event, context) => { state, effects }` (never mutate `state`; `context.available` holds sibling availability flags)
- `fixtures/*.json` — saved JSON snapshots (optional `schemaVersion` replays older events through `kernel/upcast.js`); `scripts/explore.js` runs two-pass exploration automatically

Outside `cells/`: `kernel/` (`validate.js`, `upcast.js`, `replay.js` — pure rules & SHA-256 hash-chain replay), `shell/` (I/O, `shell/env.js`, `shell/event-store.js`, single-package adapters), `scripts/` (checks).

## Contracts, Evolution & Durable History
- Breaking `in` or `out` changes auto-bump integer `version` on `npm run gen` (preview: `npm run gen:dry`); `version > 1` requires `upcast(unitId, fromVersion, event)` in `kernel/upcast.js`.
- Optional `deprecated: { date, disableDate?, reason, replacement? }` warns after `date` and fails Gate 2 on/after `disableDate`.
- Optional append-only NDJSON event log (`EVENT_LOG_ENABLED=1`, `DATA_DIR`) records canonical SHA-256 chained envelopes verified by `kernel/replay.js`.
- Deleting a cell is `rm -rf cells/<name>/`: remove hard references; callers listing `<name>` in `deps` emit their declared degraded state.
- Bounded exceptions live in `package.json` under `charter.waivers` (`{ gate, match, reason, expires }`); active waivers print as advisories and fail Gate 2 once expired.

## Dependency Rule (One-Way)
- `kernel/` → `kernel/` and `node:crypto` (deterministic SHA-256 only; zero third-party packages)
- `core.js` (`cells/*`) → own `contract.json` only (zero third-party packages; no cross-cell imports)
- `shell/adapters/` → at most one allowlisted third-party package per adapter file
- `shell/` entrypoints → `kernel/`, `cells/`, `shell/adapters/`, `shell/env.js`, and Node built-ins

## Forbidden Rules
- Pure code (`kernel/` and `core.js`): `Date`, `performance.now`, `Math.random`, `randomUUID`, `fetch`, `node:fs`, `node:http`, `process.env`/host `process` members, `globalThis`, timers, `eval`, `new Function`, `require`/`createRequire`, dynamic `import(expr)`, non-deterministic crypto
- Runtime config: read `process.env` in `shell/env.js` only (blocking Gate 4)
- Tests (`*.test.js`): no mocks, stubs, or monkeypatching; use `os.tmpdir()` and `127.0.0.1:0`

## Single Gate
Run `npm run check` (`npm run check:ci` for non-interactive CI):
1. One-way imports, purity & forbidden globals, adapter allowlist
2. `contract.json` (duplicates/self-deps), `schemaHash`/`upcast.js` evolution, `deprecated`, immutability, fixtures, two-pass exploration, `charter.waivers` expiry
3. `shell/wiring.gen.js` read-only sync check
4. Shell wiring (`server.js`, `effects.js` all export styles), dangling refs, `shell/env.js` single-registry enforcement, unused files
