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
├── kernel/               # Pure helpers on in-memory data, reusable by shell/ and scripts/ (upcast.js handles v1..v(N-1) events; cells/*/core.js imports only local contract.json)
├── shell/                # Only layer touching host I/O (HTTP, disk, DB, OS) or nondeterministic inputs (env, clock, RNG)
│   ├── server.js         #   HTTP request/response, SIGTERM/SIGINT, dispatches cells via wiring.gen.js
│   ├── effects.js        #   Runs declared effects (DB, disk, HTTP requests, OS calls, env, clock, RNG)
│   └── wiring.gen.js     #   Generated UNITS (contracts, schemaHash + step), ALL_EFFECTS, and NAV (do not hand-edit)
├── deploy/               # Linux host setup: systemd unit, env.example (no secrets), setup-host.sh
└── scripts/              # Standalone CLI checks, codegen, scaffolding, and tests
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
node scripts/new-cell.js <name>
```

Creates `cells/<name>/` with `contract.json`, `core.js`, and an empty `fixtures/` folder, and updates `shell/wiring.gen.js`.

### 2. Edit contracts and regenerate wiring

Edit `contract.json` to define `in`, `out`, `effects`, `deps`, and optional `nav`, then regenerate the wiring manifest:

```bash
node scripts/gen.js
```

When `in` or `out` changes relative to `HEAD:shell/wiring.gen.js` (or the local copy outside Git), `node scripts/gen.js` auto-bumps integer `version` in `contract.json` and records the new `schemaHash`. `shell/server.js` imports `{ UNITS, ALL_EFFECTS }` from `./wiring.gen.js` (each unit bundles its contract schemas, `version`, `schemaHash`, `effects`, `deps`, and `step` function) and validates payloads with `kernel/validate.js`.

### 3. Run the single architectural gate

```bash
node scripts/check.js
```

Runs four ordered stages plus two-pass state-space exploration (`scripts/explore.js`), grouping blocking errors into numbered steps and reporting non-blocking advisories at the end:

1. **Pure-code boundaries & imports:** Blocks host I/O and nondeterministic globals (`Date`, `Math.random`, `fetch`, `node:fs`, `process.env`) and cross-cell imports in pure code.
2. **Contracts, schema evolution, fixtures & exploration:** Validates schemas, flags unbumped `in`/`out` edits against the baseline `schemaHash` until `node scripts/gen.js` runs, checks `kernel/upcast.js` for `version > 1`, replays `fixtures/*.json`, runs two-pass exploration (including `oneOf`/`anyOf` branches and `deps` flags), and enforces `charter.waivers` expiration dates.
3. **Codegen sync:** Ensures `shell/wiring.gen.js` matches all `contract.json` files.
4. **Shell wiring & hygiene:** Verifies `shell/server.js` exists, `shell/effects.js` exports handlers matching declared effects, and no dangling references remain.

Non-blocking advisories highlight high `deps` (`> 4`) or `effects` (`> 6`) counts across all discovered units, `shell/server.js` or `shell/effects.js` files exceeding `200` code lines or `20` branches, active or unused `charter.waivers`, disconnected event clusters labeled `(cell candidate)` or `(ui candidate)`, empty `fixtures/`, and unused files.

### 4. Run harness tests

```bash
node --test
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
