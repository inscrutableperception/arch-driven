# arch-driven

A self-policing, zero-dependency application architecture built around isolated vertical feature slices (`cells/`), pure shared helpers (`kernel/`), and a single headless host boundary (`shell/`). All rules live in `CHARTER.md` and are enforced automatically by `node scripts/check.js`, CI, and the git pre-commit hook.

Designed for a pragmatic **10–20 year low-churn service**: eliminating npm dependency churn and isolating I/O keeps maintenance predictable, while ongoing stewardship (Node.js/OS/TLS upgrades, periodic backup & restore verification, and refactoring) remains the team's responsibility.

## Project Layout

```text
.
├── CHARTER.md             # Enforceable architectural rules (one screen)
├── cells/<name>/          # Isolated vertical feature slice
│   ├── contract.json      #   Boundary schema (in, out, effects, deps, optional nav)
│   ├── core.js            #   Pure step(prevState, event, context) transition
│   └── fixtures/          #   Saved { state, event, context, expect } snapshots
├── kernel/                # Pure helpers: validate.js (safe regex, deepFreeze, oneOf/anyOf), upcast.js, replay.js
├── shell/                 # Only layer touching host I/O or nondeterministic inputs
│   ├── env.js             #   Single registry for all process.env reads
│   ├── storage.js         #   Thin pluggable storage interface & async outbox runner
│   ├── event-store.js     #   NDJSON adapter (O(1) cached head tip, fsync, atomic snapshots, outbox, paged reads)
│   ├── server.js          #   Headless HTTP server (/health, /events, /events/verify) + persist-before-effects dispatch
│   ├── effects.js         #   Effect handlers matched against declared contracts
│   └── wiring.gen.js      #   Generated UNITS, ALL_EFFECTS, and NAV (do not hand-edit)
├── deploy/                # Hardened systemd unit, env.example (no secrets), setup-host.sh
├── .github/workflows/     # Non-interactive CI (syntax, gate, tests)
├── .githooks/             # Pre-commit hook (enable with: git config core.hooksPath .githooks)
└── scripts/               # check.js, tokenize.js, guide-core.js, guide.js, explore.js, gen.js, syntax.js, tests
```

## Daily Workflow

### 1. Enable the pre-commit hook (once per clone)

```bash
git config core.hooksPath .githooks
```

### 2. Scaffold and generate wiring

```bash
npm run new-cell -- <name> [--dry-run]
npm run gen:dry   # preview version bumps and writes without touching disk
npm run gen       # apply bumps and regenerate shell/wiring.gen.js
```

### 3. Run the single architectural gate

```bash
npm run check     # colored report + interactive guide (scripts/guide.js) on TTY
npm run check:ci  # non-interactive mode used in CI and pre-commit hooks
```

- **Purity (Gate 1):** Uses a zero-dependency ECMAScript-aware tokenizer (`scripts/tokenize.js`) and a 3-tier global classifier: explicit deny (`Date`, `Math.random`, `eval`, `Function`, `globalThis`, `Intl`, host globals) → pre-seeded pure JS (`charter.pureGlobals`) → **read-only** bare `node:vm` realm auto-allow with advisory (never auto-edits `package.json`) → unknown global blocks with a 1-key `[p]`/`[b]`/`[w]` prompt in `scripts/guide.js` backed by pure helpers in `scripts/guide-core.js`.
- **Contracts & Exploration (Gate 2):** Validates schemas (including `oneOf`/`anyOf` sibling keywords, schema-valued `additionalProperties`, and safe regex patterns), scans fixture keys **and** string values for PII/secrets, deep-freezes inputs (`state`, `event`, `context`), enforces upcasts for `version > 1`, and runs multi-pass exploration with typed domains, pairwise dep combinations past 4 deps, truncation advisories, baseline-status cluster filtering, canonical state dedup, and replay/reversal sequences.
- **Codegen & Shell Wiring (Gates 3–4):** Confirms `shell/wiring.gen.js` is in sync, validates effect exports via tokenization, enforces single-registry `process.env` reads via `shell/env.js` (including `process["env"]`), and flags dangling refs and unused files.

### 4. Run syntax check and tests

```bash
npm run build   # syntax check across kernel/, cells/, shell/, scripts/
npm test        # node --test (os.tmpdir() and 127.0.0.1:0, zero mocks)
```

## Storage Adapter, Config Discipline & Operations

- **Minimal Env Registry (`shell/env.js`, `<= 7` entries):** Env vars are reserved strictly for secrets or values that differ per host/deployment—never policy knobs (retries, timeouts, page sizes) or derived subpaths. Active vars: `HOST` (default `127.0.0.1` locally; set `0.0.0.0` only in container/deploy), `PORT` (`3000`), `NODE_ENV` (`development`), `EVENT_LOG_ENABLED` (`0`), `STORAGE_BACKEND` (`ndjson` or `sqlite`), `DATA_DIR` (`data`), and `CAPTURE_FIXTURES` (`0`, ignored in production). Gate 5 emits a non-blocking advisory if more than 7 entries are registered.
- **Pluggable Storage (`shell/storage.js`):** All persistence runs through `{ append, appendWithOutbox, readAll, readPage, listOutbox, markOutbox, writeSnapshot, readSnapshot, verify, close }`. The default `ndjson` backend uses two-phase crash-atomic outbox staging (`staged -> pending`), `fsync`, and single-attempt execution (`DEFAULT_OUTBOX_MAX_ATTEMPTS = 1`). The built-in `node:sqlite` backend (`STORAGE_BACKEND=sqlite`) stores events, outbox rows, snapshots, and deduplicated CC0-1.0 schemas inside a single portable `archive.sqlite` file (`DELETE` journal mode, `FULL` sync, no sidecar WAL files).
- **Segmented OAIS Preservation Bundles (`FORMAT.md`, `PRESERVATION.md`):** Export with `npm run archive:export`, verify independently with `npm run archive:verify` (or `sha256sum -c manifest.sha256` inside each segment), and safely prune oldest segments with `npm run archive:prune` (dry-run by default; deletes only unreferenced deduplicated schemas). Retired/deleted cells remain verifiable in `verify-only` mode without keeping dead `core.js` code alive.
- **Licensing:** MIT License for source code (`LICENSE`, copyright `inscrutableperception`); CC0-1.0 Public Domain Dedication for exported JSON schemas and OAIS format metadata (`FORMAT.md`).
- **Headless Routes:** `GET /health`, `GET /events?after=<seq>&limit=<n>`, and `GET /events/verify` (query strings parsed safely via `new URL`).
- **Safe Fixture Capture:** When `CAPTURE_FIXTURES=1` outside production, snapshots write asynchronously with sanitized filenames into `path.join(DATA_DIR, "captures")` (never inside `cells/`; overridable via option argument in tests).
- **Backups & Restore Drills:** Snapshot `DATA_DIR` (or export an OAIS bundle / copy `archive.sqlite`), restore into an isolated directory, and verify with `GET /events/verify`, `npm run archive:verify`, or `sha256sum -c manifest.sha256`.
