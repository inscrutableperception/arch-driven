# AGENTS.md

Single governing contract and map for humans and AI coding agents. Enforced by `npm run check:ci` (target: 10–20 year low-churn, zero-dependency service).

## Standard Loop
1. Read this file before changing boundaries or contracts.
2. Scaffold pure cells via `npm run new-cell -- <name>` (never add extra files inside `cells/<name>/`).
3. Before adding a new effect handler, inspect `ALL_EFFECTS` in `shell/wiring.gen.js` and existing exports in `shell/effects.js`. Put cross-cell/shared effects in `shell/effects.js` instead of duplicating logic under a new name; put cell-private I/O in `shell/handlers/<name>/index.js` (auto-discovered by `npm run gen`).
4. Regenerate derived wiring after contract, handler, or `charter.retiredUnits` edits: `npm run gen`.
5. Verify with `npm run check:json`, `npm run build`, and `npm test`. Fix root causes—never silence failures with stubs, fake defaults, or workarounds.

## Unit Shape & Lifecycle Separation
- `cells/<name>/` (pure domain slice — 3 items only):
  - `contract.json` — `{ id, version, in, out, effects, deps }` (optional `effectSchemas`, `degradedWhenAbsent`, `routes`, `nav`, `deprecated`; no duplicates or self-deps).
  - `core.js` — pure `(state, event, context) => { state, effects }` returning fresh plain JSON without mutating inputs.
  - `fixtures/*.json` — scrubbed snapshots with `event` and `expect`; must exercise every declared effect and dep.
- `shell/handlers/<name>/` (active feature-edge I/O, optional per cell):
  - `index.js` exporting `(payload, meta) => ...` effect handlers, plus cell-private helpers (e.g. `grader.js`, `signer.js`). Deleting a feature = delete `cells/<name>/` + `shell/handlers/<name>/` + `npm run gen`.
- `shell/` root (generic host plumbing — rarely changes): `env.js`, `storage.js`, `event-store.js`, `sqlite-store.js`, `runtime.js`, `server.js`, `effects.js` (optional flat handlers), `wiring.gen.js` (generated).
- Sibling availability is boolean `context.available.<dep>`. Effects are `{ type, payload }` validated against `effectSchemas`. Extra files inside `cells/<name>/` fail Gate 4.

## Layout & Allowlist
- Root files: `AGENTS.md`, `README.md`, `PRESERVATION.md`, `FORMAT.md`, `LICENSE`, `CITATION.cff`, `package.json`, `.env.example`, `.gitignore`.
- Root dirs: `cells/`, `kernel/`, `shell/`, `scripts/`, `deploy/`, `.githooks/`, `.github/`, `.agents/`.
- Unlisted top-level entries fail Gate 4 (no root PoC scripts, `events.ndjson`, or `keys/`).

## Dependencies, Purity & Non-Negotiables
- **Zero dependencies:** No runtime packages or `devDependencies` (no TypeScript, `checkJs`, or `jose`). Built-in `node:*` modules only.
- **One-way imports:** `kernel/` → `kernel/` + `node:crypto` (`createHash` only); `cells/*` → own `contract.json` only; `shell/adapters/` → at most 1 allowlisted package (`charter.shellAllowlist`, tested via `assertAdapterContract`); `shell/` → `kernel/`, `cells/`, `shell/`, `node:*`.
- **Pure code (`kernel/`, `cells/*`):** tokenizer-checked 3-tier globals (`deny` → `pureGlobals` → read-only bare `node:vm` advisory → block unknown).
- **Evolution:** `npm run gen` auto-bumps `version` on schema hash change; `version > 1` requires a migration in `kernel/upcast.js` (`UPCASTERS` map keyed by `unitId -> version`).
- **Config & tests:** Read `process.env` in `shell/env.js` only (`<= 7` vars synced with `.env.example` and `deploy/env.example`). No mocks, stubs, or monkeypatching in `*.test.js` (use fixtures, `os.tmpdir()`, `127.0.0.1:0`). Aged advisories (`> 30` days) promote to errors; waivers are time-boxed in `charter.waivers`.
- **Human-approval gates (non-waivable):** Never loosen `contract.json` relative to `HEAD` (`G5_CONTRACT_LOOSENING` cannot be cleared by version bump or waiver). Never shift existing fixture `expect` blocks to match buggy `core.js` (`G5_FIXTURE_SHIFT`).
- **Transcript boundaries:** `shell/handlers/transcript/grader.js` preserves its exact stdin/stdout JSON contract (`{ artifact: { quiz: { answer } }, submission: { choice } }` → `{ passed, score }` exit `0`, or `{ error }` exit `1`); `index.js` translates richer `v2` cell fields. Signing uses built-in `node:crypto` Ed25519 in `shell/handlers/transcript/signer.js` (keys under `DATA_DIR/keys/` or ephemeral in tests).

## Single Gate (`npm run check` / `check:ci` / `check:json` / `check:fix`)
1. One-way imports, tokenizer purity, adapter allowlist, no test mocks.
2. Contracts, typed effect payloads, fixtures & coverage, unread deps, `degradedWhenAbsent`.
3. `shell/wiring.gen.js` (`UNITS`, `ALL_EFFECTS`, `HANDLERS`, `RETIRED_UNITS`, `NAV`, `ROUTES`) and env-example sync.
4. Orphans (cell, shell, handler dir, root), unused fixtures/exports, dangling refs, `process.env`, handler parity.
5. Schema drift, `upcast.js`, `deprecated`, waiver/advisory expiry, contract loosening, fixture shifts, complexity caps.
