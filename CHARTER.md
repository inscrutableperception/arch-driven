# CHARTER

Single source of truth for humans and agents. Keep this file under one screen.

## Unit Shape (`cells/<name>/`)
Every unit exposes the same three files (scaffold with `node scripts/new-cell.js <name>`):
- `contract.json` — `{ id, version, in, out, effects, deps }`
- `core.js` — pure `(state, event, context) => { state, effects }`
- `fixtures/*.json` — optional saved JSON snapshots; `scripts/explore.js` verifies deps fallbacks automatically

Outside `cells/`: `kernel/` (always-on pure rules), `shell/` (I/O and single-package adapters), `content/` and `migrations/` (immutable data), `scripts/` (checks).

## Contracts, Versioning & Deletion
- Breaking `in` or `out` changes bump integer `version`; keep old events replayable via `kernel/` upcasts.
- `core.js` may emit only effect names listed in its own `effects` allowlist.
- Deleting a cell is `rm -rf cells/<name>/`: remove hard references, while callers listing `<name>` in `deps` emit their declared degraded state.

## Dependency Rule (One-Way)
- `kernel/` → nothing (zero third-party packages; deterministic SHA-256 only)
- `core.js` (`cells/*`) → own `contract.json` only (zero third-party packages; no cross-cell imports)
- `shell/adapters/` → at most one allowlisted third-party package per adapter file
- `shell/` entrypoints → `kernel/`, `cells/`, `shell/adapters/`, and Node built-ins

## Forbidden Rules
- Pure code (`kernel/` and `core.js`): `Date`, `performance.now`, `Math.random`, `crypto.randomUUID`, `fetch`, `node:fs`, `node:http`, `process.env` (timestamps and external IDs arrive in `context` or recorded events)
- Tests (`*.test.js`): no mocks, stubbed functions, or monkeypatching (`mock.fn`, `mock.method`, `mock.module`, `t.mock`); use real temp dirs (`os.tmpdir()`) and `127.0.0.1:0` loopback servers

## Single Gate
Run `node scripts/check.js` before every commit:
1. One-way imports, forbidden globals, and adapter package allowlist
2. `contract.json` schema, `core.js`, declared `effects`, `fixtures/*.json`, and `deps` fallbacks
3. `shell/wiring.gen.js` sync check
4. Shell wiring (`shell/server.js`, `shell/effects.js`), dangling cell refs, and unused files
