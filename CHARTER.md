# CHARTER

Single source of truth for humans and agents. Keep this file under one screen.

## Unit Shape (`cells/<name>/`)
Every unit exposes the same three files (scaffold with `node scripts/new-cell.js <name>`):
- `contract.json` — `{ id, version, in, out, effects, deps }`
- `core.js` — pure `(state, event, context) => { state, effects }` (`context.available` holds sibling availability flags)
- `fixtures/*.json` — saved JSON snapshots; `scripts/explore.js` runs two-pass state exploration (including `oneOf`/`anyOf` branches) and verifies `deps` fallbacks automatically

Outside `cells/`: `kernel/` (always-on pure rules and `kernel/upcast.js`), `shell/` (I/O, `shell/env.js`, and single-package adapters), `content/` and `migrations/` (immutable data), `scripts/` (checks).

## Contracts, Versioning & Deletion
- Breaking `in` or `out` changes auto-bump integer `version` when you run `npm run gen` (preview with `npm run gen:dry`); `version > 1` requires `upcast(unitId, fromVersion, event)` in `kernel/upcast.js`.
- Optional `deprecated: { date, disableDate?, reason, replacement? }` in `contract.json` warns after `date` and fails Gate 2 on/after `disableDate`.
- `core.js` may emit only effect names listed in its own `effects` allowlist.
- Deleting a cell is `rm -rf cells/<name>/`: remove hard references, while callers listing `<name>` in `deps` emit their declared degraded state.
- Temporary exceptions live in `package.json` under `charter.waivers` (`{ gate, match, reason, expires }`); active waivers print as advisories and fail Gate 2 once expired.

## Dependency Rule (One-Way)
- `kernel/` → nothing (zero third-party packages; deterministic SHA-256 only)
- `core.js` (`cells/*`) → own `contract.json` only (zero third-party packages; no cross-cell imports)
- `shell/adapters/` → at most one allowlisted third-party package per adapter file
- `shell/` entrypoints → `kernel/`, `cells/`, `shell/adapters/`, `shell/env.js`, and Node built-ins

## Forbidden Rules
- Pure code (`kernel/` and `core.js`): `Date`, `performance.now`, `Math.random`, `crypto.randomUUID`, `fetch`, `node:fs`, `node:http`, `process.env` (timestamps and external IDs arrive in `context` or recorded events)
- Runtime config: read `process.env` in `shell/env.js` only
- Tests (`*.test.js`): no mocks, stubbed functions, or monkeypatching (`mock.fn`, `mock.method`, `mock.module`, `t.mock`); use real temp dirs (`os.tmpdir()`) and `127.0.0.1:0` loopback servers

## Single Gate
Run `npm run check` (`node scripts/check.js`, interactive in TTY or `--no-interactive` / `npm run check:ci`):
1. One-way imports, forbidden globals, and adapter package allowlist
2. `contract.json` schema, `schemaHash`/`kernel/upcast.js` evolution, `deprecated`/`disableDate` lifecycle, `core.js`, declared `effects`, `fixtures/*.json`, two-pass exploration, and `charter.waivers` expiration
3. `shell/wiring.gen.js` read-only sync check
4. Shell wiring (`shell/server.js`, `shell/effects.js`), dangling cell refs, `shell/env.js` hygiene, and unused files
