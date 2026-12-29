# arch-driven

A self-policing application architecture built around isolated vertical feature slices (`cells/`), pure shared helpers on in-memory data (`kernel/`), and a single host boundary (`shell/`). All architectural rules live in `CHARTER.md` and are enforced automatically by `node scripts/check.js`.

## Project Layout

```text
.
├── CHARTER.md            # Enforceable architectural rules
├── cells/<name>/         # Isolated vertical feature slice (one of 5 archetypes)
│   ├── contract.json     #   Boundary schema (in, out, effects, deps, optional nav)
│   ├── core.js           #   Deterministic step(prevState, event, context) transition
│   └── fixtures/         #   Saved { state, event, context, expect } traffic captures
├── kernel/               # Pure helpers on in-memory data: validate.js (incl. oneOf/anyOf), upcast.js (v1..vN-1), replay.js (SHA-256 hash-chain replay)
├── shell/                # Only layer touching host I/O (HTTP, disk, DB, OS) or nondeterministic inputs (env, clock, RNG)
│   ├── env.js            #   Single registry for all process.env reads (DATA_DIR, EVENT_LOG_ENABLED, etc.)
│   ├── event-store.js    #   Zero-dep append-only NDJSON event log with atomic snapshots and corrupt-line checks
│   ├── server.js         #   HTTP routes (/health, /events, /events/verify), SIGTERM/SIGINT, dispatches cells via wiring.gen.js
│   ├── effects.js        #   Runs declared effects (DB, disk, HTTP requests, OS calls, env, clock, RNG)
│   └── wiring.gen.js     #   Generated UNITS (contracts, schemaHash + step), ALL_EFFECTS, and NAV (do not hand-edit)
├── deploy/               # Linux host setup: systemd unit, env.example (no secrets), setup-host.sh
└── scripts/              # Standalone CLI check (with interactive mode), codegen, scaffolding, syntax check, and tests
```

## Cell Archetypes

| Archetype | `in` (`event`) | `out` (`state` + `status.enum`) | `effects` | `deps` |
| --- | --- | --- | --- | --- |
| `transform` | Raw values to compute | `["ok"]` + computed result | `[]` | `[]` |
| `reader` | Read request, loaded data, or missing signal | `["ok", "unavailable"]` + snapshot data | `["<slug>_read"]` | `[]` |
| `writer` | User mutation payload | `["ok", "rejected"]` + validated record | `["<slug>_append"]` | `[]` |
| `aggregator` | Summaries from sibling units | `["ok", "degraded", "unavailable"]` + combined view | `[]` | `["<sibling>", ...]` |
| `enrichment` | Optional feature trigger or loaded data | `["ok", "unavailable"]` + optional output | `[]` or `["<slug>_read"]` | `["<upstream>"]` |

## Daily Workflow

### 1. Scaffold a new cell

```bash
npm run new-cell -- <name> [--dry-run]
```

Creates `cells/<name>/` with `contract.json`, `core.js`, and an empty `fixtures/` folder, and updates `shell/wiring.gen.js`. Pass `--dry-run` (or `-n`) to preview without writing.

### 2. Edit contracts and regenerate wiring

Edit `contract.json` to define `in`, `out`, `effects`, `deps`, optional `nav`, and optional `deprecated: { date, disableDate?, reason, replacement? }`, then preview or regenerate:

```bash
npm run gen:dry   # preview version bumps and file writes without touching disk
npm run gen       # apply bumps and regenerate shell/wiring.gen.js
```

When `in` or `out` changes relative to `HEAD:shell/wiring.gen.js` (or the local copy outside Git), `npm run gen` auto-bumps integer `version` in `contract.json` and records the new `schemaHash`. `shell/server.js` imports `{ UNITS, ALL_EFFECTS }` from `./wiring.gen.js` and validates payloads with `kernel/validate.js`.

### 3. Run the single architectural gate

```bash
npm run check     # colored report + interactive drill-down when run in a TTY
npm run check:ci  # identical colored report, exits immediately (--no-interactive)
```

Runs four ordered stages plus two-pass state-space exploration (`scripts/explore.js`) strictly read-only:

1. **Pure-code boundaries & imports:** Blocks host I/O and nondeterministic globals (`Date`, `Math.random`, `fetch`, `node:fs`, `process.env`) and cross-cell imports in pure code.
2. **Contracts, schema evolution, deprecation, fixtures & exploration:** Validates schemas (`pattern`, `minimum`, `minLength`, `number`), flags unbumped `in`/`out` edits against the baseline `schemaHash`, checks `kernel/upcast.js` for `version > 1`, fails disabled cells on/after `deprecated.disableDate`, replays `fixtures/*.json`, runs two-pass exploration, and enforces `charter.waivers` expiration dates.
3. **Codegen sync:** Ensures `shell/wiring.gen.js` matches all `contract.json` files without mutating disk.
4. **Shell wiring & hygiene:** Verifies `shell/server.js` exists, `shell/effects.js` exports handlers matching declared effects, and no dangling references remain.

Non-blocking advisories highlight deprecated cells (between `date` and `disableDate`), direct `process.env` reads outside `shell/env.js`, high `deps` (`> 4`) or `effects` (`> 6`) counts, `shell/server.js` or `shell/effects.js` files exceeding `200` code lines or `20` branches, active or unused `charter.waivers`, disconnected event clusters labeled `(cell candidate)` or `(ui candidate)`, empty `fixtures/`, and unused files.

### 4. Run harness tests

```bash
npm test
```

### 5. Saving traffic captures (`fixtures/*.json`)

`fixtures/` holds optional `{ state, event, context, expect }` JSON snapshots replayed by `node scripts/check.js`. Create one by hand for a bug repro, or record calls locally with `CAPTURE_FIXTURES=1` (ignored when `NODE_ENV=production`) and rename the saved file before committing (scrubbing any private data):

```json
{
  "state": {},
  "event": { "type": "catalog_request" },
  "context": { "available": { "transcript": true } },
  "expect": {
    "state": { "status": "unavailable" },
    "effects": ["catalog_read_snapshot"]
  }
}
```

Save cell captures under `cells/<name>/fixtures/`, then run `node scripts/check.js` to verify replay.
