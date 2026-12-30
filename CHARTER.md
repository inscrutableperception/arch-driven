# CHARTER

Single source of truth for humans and agents targeting a 10–20 year low-churn service. Keep under ~400 words.

## Unit Shape (`cells/<name>/`)
Every cell holds exactly three items (scaffold via `npm run new-cell -- <name>`):
- `contract.json` — `{ id, version, in, out, effects, deps }` (optional `effectSchemas`, `degradedWhenAbsent`, `routes`, `nav`, `deprecated`; no duplicates or self-deps).
- `core.js` — pure `(state, event, context) => { state, effects }` returning new plain JSON objects without mutating inputs.
- `fixtures/*.json` — scrubbed snapshots containing `event` and `expect`; saved fixtures must exercise every declared effect and dep.

Sibling availability is always boolean `context.available.<dep>` (`true` present, `false` absent). Effects are `{ type, payload }` objects validated against optional `effectSchemas`. Extra files inside `cells/<name>/` fail Gate 4.

## Layout & Allowlist
Root files: `AGENTS.md`, `CHARTER.md`, `README.md`, `PRESERVATION.md`, `FORMAT.md`, `LICENSE`, `CITATION.cff`, `package.json`, `.env.example`, `.gitignore`.
Root dirs: `cells/`, `kernel/`, `shell/`, `scripts/`, `deploy/`, `.githooks/`, `.github/`, `.agents/`. Unlisted top-level entries fail Gate 4.

## Dependency Rule (One-Way)
- `kernel/` → `kernel/` and `node:crypto` (`createHash` only; zero packages).
- `cells/*` → own `contract.json` only (zero packages; no cross-cell imports).
- `shell/adapters/` → at most one allowlisted package (`charter.shellAllowlist`); expose shared contract tests matching `assertAdapterContract`.
- `shell/` → `kernel/`, `cells/`, `shell/adapters/`, `shell/env.js`, `shell/storage.js`, `shell/runtime.js`, Node built-ins.

## Purity, Evolution, Config & Tests
- Pure code (`kernel/`, `cells/*`): tokenizer-checked 3-tier globals (deny → `pureGlobals` → read-only bare `node:vm` advisory → block unknown).
- Schema changes auto-bump `version` on `npm run gen`; `version > 1` requires `upcast` in `kernel/upcast.js`.
- Runtime config: read `process.env` in `shell/env.js` only (`<= 7` deployment vars, synced with `.env.example` and `deploy/env.example`).
- Tests (`*.test.js`): no mocks, stubs, or monkeypatching; use scrubbed fixtures, `os.tmpdir()`, and `127.0.0.1:0`.
- Temporary exceptions use time-boxed `charter.waivers`. Aged advisories (`> 30` days since `since`) promote to blocking errors.

## Single Gate (`npm run check` / `check:ci` / `--json` / `--fix`)
1. One-way imports, tokenizer purity, adapter allowlist, no test mocks.
2. Contracts, typed effect payloads, fixtures & coverage, unread deps, `degradedWhenAbsent`.
3. `shell/wiring.gen.js` (`UNITS`, `ALL_EFFECTS`, `NAV`, `ROUTES`) and env-example sync.
4. Orphans (cell, shell, root), unused fixtures, unused exports, dangling refs, `process.env`, handler parity.
5. Schema drift, `upcast.js`, `deprecated`, waiver & advisory expiry, harness size budget.
