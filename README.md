# arch-driven

A self-policing, zero-dependency application architecture built around isolated vertical feature slices (`cells/`), pure shared helpers (`kernel/`), and a headless host boundary (`shell/`). All rules live in `AGENTS.md` and are enforced automatically by `node scripts/check.js`, CI, and the git pre-commit hook.

Designed for a pragmatic **10–20 year low-churn service**: eliminating npm dependency churn and isolating I/O keeps maintenance predictable, while ongoing stewardship (Node.js/OS/TLS upgrades, periodic backup & restore verification, and refactoring) remains the team's responsibility.

## Project Layout

```text
.
├── AGENTS.md              # Enforceable architectural rules and agent map
├── cells/<name>/          # Isolated pure vertical feature slice
│   ├── contract.json      #   Boundary schema (in, out, effects, deps, optional nav)
│   ├── core.js            #   Pure step(prevState, event, context) transition
│   └── fixtures/          #   Saved { state, event, context, expect } snapshots
├── kernel/                # Pure helpers: validate.js, upcast.js (UPCASTERS map), replay.js
├── shell/                 # Host I/O layer — generic plumbing vs. feature handlers
│   ├── env.js             #   Single registry for all process.env reads
│   ├── storage.js         #   Thin pluggable storage interface & async outbox runner
│   ├── event-store.js     #   NDJSON adapter (O(1) cached head tip, fsync, atomic snapshots, outbox, paged reads)
│   ├── sqlite-store.js    #   Optional built-in node:sqlite adapter
│   ├── runtime.js         #   Dispatch, seam validation, and outbox runner
│   ├── server.js          #   Headless HTTP server (/health, /events, /events/verify) + cell routes
│   ├── effects.js         #   Optional flat handlers shared across simple cells
│   ├── wiring.gen.js      #   Generated UNITS, ALL_EFFECTS, HANDLERS, NAV, ROUTES (do not hand-edit)
│   └── handlers/<name>/   #   Active feature-edge I/O (auto-wired by npm run gen; delete with cells/<name>/)
├── deploy/                # Hardened systemd unit, env.example (no secrets), setup-host.sh
├── .github/workflows/     # Non-interactive CI (syntax, gate, tests)
├── .githooks/             # Pre-commit hook (enable with: git config core.hooksPath .githooks)
└── scripts/               # check.js, tokenize.js, guide-core.js, guide.js, explore.js, gen.js, syntax.js, tests
```

## Daily Workflow

### 1. Verify onboarding & enable hooks (once per clone)

```bash
git config core.hooksPath .githooks
npm run doctor   # verifies Node >= 22, hooksPath, .agents/hooks.json, and check:ci
```

### 2. Scaffold and generate wiring

```bash
npm run new-cell -- <name> [--dry-run]
npm run gen:dry   # preview version bumps and writes without touching disk
npm run gen       # apply bumps and regenerate shell/wiring.gen.js (UNITS, ALL_EFFECTS, NAV, ROUTES)
```

### 3. Run the single architectural gate

```bash
npm run check      # colored report + interactive guide (scripts/guide.js) on TTY
npm run check:ci   # non-interactive mode used in CI, .githooks/pre-commit, and .agents/hooks.json
npm run check:json # structured diagnostic output with fix recipes for agents/tools
npm run check:fix  # deterministic safe fixes only (wiring, env examples, waivers, contract dedupe/unread deps)
```

- **Boundaries & Test Purity (Gate 1):** Scans all `.js`/`.mjs` files inside `kernel/` and `cells/<name>/` with a 3-tier global classifier (`deny` → `pureGlobals` → read-only bare `node:vm` advisory → block unknown), strict `createHash`-only `node:crypto`, 1-package `shell/adapters/` (using shared `assertAdapterContract` suites), and a tokenizer-enforced ban on mocks/stubs/monkeypatching in `*.test.js`.
- **Contracts, Typed Effects & Exploration (Gate 2):** Requires `{ type, payload }` effects validated against optional `effectSchemas`, boolean `context.available.<dep>` (`true`/`false`), absent-dep fixture sweeps + `degradedWhenAbsent` checks, saved-fixture coverage of declared effects/deps, unread-dep detection via the exploration proxy, PII scans, and deep-frozen input immutability.
- **Codegen, Config Sync & Hygiene (Gates 3–5):** Keeps `shell/wiring.gen.js` (`UNITS`, `ALL_EFFECTS`, `HANDLERS`, `NAV`, `ROUTES`), `.env.example`, and `deploy/env.example` in sync; blocks cell, shell, handler-dir, and unlisted repo-root orphans, unused/incomplete fixtures, and unused `kernel/`/`shell/` exports; promotes aged advisories (`> 30` days since `since`) to blocking errors; and tracks harness script size. An independent sentinel (`scripts/sentinel.test.js`) reports the `AGENTS.md` rationale if any core guardrail is deleted.

### 4. Run syntax check and tests

```bash
npm run build   # syntax check across kernel/, cells/, shell/, scripts/
npm test        # node --test (os.tmpdir() and 127.0.0.1:0, zero mocks)
```

## 2 a.m. Incident Checklist

Debug in `shell/`, `kernel/`, and the affected `cells/<id>/` — no harness deep-dive needed.

1. **Isolate:** HTTP, shutdown, signing, persistence, or side effects → `shell/`; shared validation → `kernel/`; feature logic → `cells/<id>/`. Check `git log -n 10 --oneline` and revert a recent bad merge before debugging forward.
2. **Reproduce:** Run `npm run build && npm run check:json && npm test`. Capture a minimal failing test or fixture input before editing code.
3. **Fix narrowly:** Patch only the failing seam (no opportunistic refactors). Do not loosen `cells/*/contract.json` or shift existing `cells/*/fixtures/*.json` to pass — CI diffs against `--base` and flags it.
4. **If a gate blocks a real hotfix:** Read the error code from `npm run check:json` and fix the code if it's quick. If it's a false positive during an outage (Gates 1–4 only; Gate 5 cannot be waived), add one temporary entry to `charter.waivers` in `package.json` (`{ gate, match, reason, expires }`) rather than editing the gate itself.
5. **Ship:** Push a hotfix branch, open a PR against `main`, and merge once `build`, `check:ci`, and `test` pass. Verify production and note any waiver on the PR for daytime cleanup.

## Storage Adapter, Config Discipline & Operations

- **Minimal Env Registry (`shell/env.js`, `<= 7` entries):** Env vars are reserved strictly for secrets or values that differ per host/deployment—never policy knobs (retries, timeouts, page sizes) or derived subpaths. Active vars: `HOST` (default `127.0.0.1` locally; set `0.0.0.0` only in container/deploy), `PORT` (`3000`), `NODE_ENV` (`development`), `EVENT_LOG_ENABLED` (`0`), `STORAGE_BACKEND` (`ndjson` or `sqlite`), `DATA_DIR` (`data`), and `CAPTURE_FIXTURES` (`0`, ignored in production). Gate 5 emits a non-blocking advisory if more than 7 entries are registered.
- **Pluggable Storage (`shell/storage.js`):** All persistence runs through `{ append, appendWithOutbox, readAll, readPage, listOutbox, markOutbox, writeSnapshot, readSnapshot, verify, close }`. The default `ndjson` backend uses two-phase crash-atomic outbox staging (`staged -> pending`), `fsync`, and single-attempt execution (`DEFAULT_OUTBOX_MAX_ATTEMPTS = 1`). The built-in `node:sqlite` backend (`STORAGE_BACKEND=sqlite`) stores events, outbox rows, snapshots, and deduplicated CC0-1.0 schemas inside a single portable `archive.sqlite` file (`DELETE` journal mode, `FULL` sync, no sidecar WAL files).
- **Segmented OAIS Preservation Bundles (`FORMAT.md`, `PRESERVATION.md`):** Export with `npm run archive:export`, verify independently with `npm run archive:verify` (or `sha256sum -c manifest.sha256` inside each segment), and safely prune oldest segments with `npm run archive:prune` (dry-run by default; deletes only unreferenced deduplicated schemas). Retired/deleted cells remain verifiable in `verify-only` mode without keeping dead `core.js` code alive.
- **Licensing:** MIT License for source code (`LICENSE`, copyright `inscrutableperception`); CC0-1.0 Public Domain Dedication for exported JSON schemas and OAIS format metadata (`FORMAT.md`).
- **Headless Routes:** `GET /health`, `GET /events?after=<seq>&limit=<n>`, and `GET /events/verify` (query strings parsed safely via `new URL`).
- **Safe Fixture Capture:** When `CAPTURE_FIXTURES=1` outside production, snapshots write asynchronously with sanitized filenames into `path.join(DATA_DIR, "captures")` (never inside `cells/`; overridable via option argument in tests).
- **Backups & Restore Drills:** Snapshot `DATA_DIR` (or export an OAIS bundle / copy `archive.sqlite`), restore into an isolated directory, and verify with `GET /events/verify`, `npm run archive:verify`, or `sha256sum -c manifest.sha256`.