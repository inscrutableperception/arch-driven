// Structured diagnostic registry: every gate error/advisory code maps 1:1 to a
// plain-language explanation and fix recipe (eliminating brittle regex matching).

export const ADVISORY_MAX_DAYS = 30;

export const DIAGNOSTIC_RULES = Object.freeze({
  // Gate 1: Boundaries, Purity & Test Purity
  G1_FORBIDDEN_GLOBAL: {
    gate: 1,
    severity: "error",
    why: "Pure modules (kernel/ and cells/*) must return the same output for the same inputs without reading host state or clocks.",
    how: "Pass timestamps, random IDs, or environment values into step(state, event, context) from shell/ instead of calling host globals directly.",
    fix: { kind: "manual", summary: "Move host/nondeterministic reads to shell/ and pass values in via context." },
  },
  G1_UNKNOWN_GLOBAL: {
    gate: 1,
    severity: "error",
    why: "This identifier is not locally declared, pre-seeded in pureGlobals, present in a bare node:vm realm, or explicitly denied.",
    how: "Use [p] to allow it in charter.pureGlobals (if deterministic & pure), [b] to block it in charter.forbiddenGlobals, or declare/import it locally.",
    fix: { kind: "assist", summary: "Classify via interactive guide ([p] allow pure / [b] block) or import locally." },
  },
  G1_IMPORT_BOUNDARY: {
    gate: 1,
    severity: "error",
    why: "One-way imports keep cells deletable and isolate third-party dependencies inside single-package adapters under shell/adapters/.",
    how: "Remove forbidden imports; declare sibling cell IDs in contract.json \"deps\" and read boolean context.available.<sibling>.",
    fix: { kind: "manual", summary: "Replace cross-boundary import with contract dep or shell adapter." },
  },
  G1_ADAPTER_LIMIT: {
    gate: 1,
    severity: "error",
    why: "Adapters under shell/adapters/ may wrap at most one allowlisted third-party package so replacements stay isolated.",
    how: "Split multi-package adapters or add the approved package to package.json charter.shellAllowlist.",
    fix: { kind: "manual", summary: "Allowlist package in charter.shellAllowlist or split adapter." },
  },
  G1_TEST_MOCK: {
    gate: 1,
    severity: "error",
    why: "CHARTER.md forbids mocks, stubs, and global monkeypatching in *.test.js so tests exercise real contracts and boundaries.",
    how: "Replace mocks/stubs with captured, scrubbed fixtures/*.json, os.tmpdir(), or ephemeral 127.0.0.1:0 loopback servers.",
    fix: { kind: "manual", summary: "Remove mock/monkeypatch and use real fixtures, os.tmpdir(), or 127.0.0.1:0." },
  },

  // Gate 2: Contracts, Effect Payloads, Exploration, Evolution & Lifecycle
  G2_CONTRACT_SCHEMA: {
    gate: 2,
    severity: "error",
    why: "Invalid contract.json, unsafe regex, duplicate entries, or self-dependencies break validation and clean deletion guarantees.",
    how: "Fix the reported contract.json field; run `npm run check -- --fix` to sort/dedupe effects and deps.",
    fix: { kind: "auto", summary: "Dedupe/sort effects & deps or fix contract field.", command: "node scripts/check.js --fix" },
  },
  G2_MISSING_CORE: {
    gate: 2,
    severity: "error",
    why: "Every cell under cells/<name>/ must expose the uniform three-item shape including core.js.",
    how: "Create cells/<name>/core.js exporting pure step(state, event, context) or delete the incomplete cell directory.",
    fix: { kind: "manual", summary: "Add pure core.js or remove cells/<name>/." },
  },
  G2_INPUT_MUTATION: {
    gate: 2,
    severity: "error",
    why: "Pure cell transitions must return new state objects without mutating state, event, or context inputs.",
    how: "Return fresh objects/arrays instead of assigning onto inputs inside step().",
    fix: { kind: "manual", summary: "Construct and return a new state object without mutating inputs." },
  },
  G2_SENSITIVE_FIXTURE: {
    gate: 2,
    severity: "error",
    why: "Committed fixtures must never contain personal data, tokens, credentials, or private keys.",
    how: "Scrub sensitive keys and string values with synthetic placeholders before committing.",
    fix: { kind: "manual", summary: "Replace sensitive fixture keys/values with synthetic placeholders." },
  },
  G2_EFFECT_SHAPE: {
    gate: 2,
    severity: "error",
    why: "Effects must be structured { type, payload } plain objects so producer and handler contracts stay explicit and type-checked.",
    how: "Emit `{ type: \"<name>\", payload: { ... } }` instead of bare strings in core.js and fixtures.",
    fix: { kind: "manual", summary: "Wrap bare effect string as { type, payload } object." },
  },
  G2_EFFECT_PAYLOAD: {
    gate: 2,
    severity: "error",
    why: "Emitted effect payload does not match the JSON schema declared in contract.json effectSchemas.",
    how: "Update core.js payload or evolve effectSchemas (and run `npm run gen` to bump version).",
    fix: { kind: "manual", summary: "Align emitted effect payload with contract.json effectSchemas." },
  },
  G2_UNDECLARED_EFFECT: {
    gate: 2,
    severity: "error",
    why: "A cell emitted an effect that is not listed in its contract.json \"effects\" allowlist.",
    how: "Declare the effect in contract.json \"effects\" (and export its handler in shell/effects.js) or remove it from core.js.",
    fix: { kind: "manual", summary: "Declare effect in contract.json and shell/effects.js, or remove it." },
  },
  G2_UNREACHABLE_EFFECT: {
    gate: 2,
    severity: "error",
    why: "State exploration never saw core.js emit a declared effect.",
    how: "Emit the effect on a reachable branch, narrow contract.json \"in\" enums, or remove it from contract.json.",
    fix: { kind: "manual", summary: "Emit declared effect or prune it from contract.json." },
  },
  G2_UNREACHABLE_STATUS: {
    gate: 2,
    severity: "error",
    why: "State exploration never reached one of the status values declared in contract.json out.properties.status.enum.",
    how: "Return that status on a valid transition or remove it from contract.json.",
    fix: { kind: "manual", summary: "Return the status in core.js or remove it from out.status.enum." },
  },
  G2_UNREAD_DEP: {
    gate: 2,
    severity: "error",
    why: "A dependency declared in contract.json \"deps\" was never read via context.available.<dep> during exploration.",
    how: "Read boolean context.available.<dep> in step() or run `npm run check -- --fix` to prune the unused dep.",
    fix: { kind: "auto", summary: "Remove unread dep from contract.json.", command: "node scripts/check.js --fix" },
  },
  G2_DEGRADATION_CONTRACT: {
    gate: 2,
    severity: "error",
    why: "When a declared dependency is absent (false), the cell failed to produce its declared degraded status instead of faking ok.",
    how: "Check boolean context.available.<dep> and return the declared degradedWhenAbsent status when false.",
    fix: { kind: "manual", summary: "Return declared degraded status when context.available.<dep> is false." },
  },
  G2_FIXTURE_COVERAGE: {
    gate: 2,
    severity: "error",
    why: "Every declared effect and dep should be exercised by at least one saved fixtures/*.json file, separate from synthetic exploration.",
    how: "Add or expand a saved fixtures/*.json snapshot exercising the listed effect or dep.",
    fix: { kind: "manual", summary: "Add a saved fixture exercising the declared effect or dep." },
  },
  G2_FIXTURE_INVALID: {
    gate: 2,
    severity: "error",
    why: "A saved fixture failed JSON parsing, schema validation, upcast replay, or expected-output assertion.",
    how: "Inspect and update the fixture or fix core.js behavior to match contract.json.",
    fix: { kind: "manual", summary: "Fix fixture JSON/expectations or matching core.js behavior." },
  },
  G2_SCHEMA_DRIFT: {
    gate: 2,
    severity: "error",
    why: "Changing contract.json in/out/effectSchemas alters the contract hash relative to the baseline.",
    how: "Run `npm run gen` to auto-bump version and update kernel/upcast.js for backward-compatible replay.",
    fix: { kind: "auto", summary: "Auto-bump contract version and regenerate wiring.", command: "npm run gen" },
  },
  G2_UPCAST_REQUIRED: {
    gate: 2,
    severity: "error",
    why: "Units above v1 must remain replayable via kernel/upcast.js exporting upcast(unitId, fromVersion, event).",
    how: "Create or update kernel/upcast.js with the migration step for the previous version.",
    fix: { kind: "manual", summary: "Add upcast(unitId, fromVersion, event) in kernel/upcast.js." },
  },
  G2_WAIVER_INVALID: {
    gate: 2,
    severity: "error",
    waivable: false,
    why: "Temporary waivers in package.json charter.waivers must stay valid and expire on schedule.",
    how: "Fix malformed waiver fields or resolve the underlying error and delete the expired waiver.",
    fix: { kind: "manual", summary: "Fix or remove expired/invalid entry in charter.waivers." },
  },
  G2_DISABLED_CELL: {
    gate: 2,
    severity: "error",
    why: "This cell reached its contract.json deprecated.disableDate sunset date.",
    how: "Finish migrating callers to the replacement cell and delete cells/<name>/.",
    fix: { kind: "manual", summary: "Migrate callers and delete deprecated cells/<name>/." },
  },
  G2_CORE_CRASH: {
    gate: 2,
    severity: "error",
    why: "A cell threw an error or violated its output schema during fixture replay or state exploration.",
    how: "Handle the failing input/availability combination cleanly in core.js without throwing.",
    fix: { kind: "manual", summary: "Handle edge-case input/dep state in core.js." },
  },
  G2_ADVISORY_EXPIRED: {
    gate: 2,
    severity: "error",
    why: `An advisory aged past ${ADVISORY_MAX_DAYS} days without resolution or waiver, promoting to a blocking error to prevent warning fatigue.`,
    how: "Resolve the advisory or add a time-boxed waiver in package.json charter.waivers.",
    fix: { kind: "manual", summary: "Resolve the aged advisory or add a temporary waiver." },
  },

  // Gate 3: Codegen & Config Sync
  G3_GEN_SYNC: {
    gate: 3,
    severity: "error",
    why: "shell/wiring.gen.js is out of sync with contract.json and core.js files on disk.",
    how: "Run `npm run gen` (or `npm run check -- --fix`) to regenerate shell/wiring.gen.js.",
    fix: { kind: "auto", summary: "Regenerate shell/wiring.gen.js.", command: "node scripts/gen.js" },
  },
  G3_ENV_SYNC: {
    gate: 3,
    severity: "error",
    why: ".env.example or deploy/env.example keys drifted from ENV_KEYS in shell/env.js.",
    how: "Run `npm run check -- --fix` to synchronize example env keys with shell/env.js.",
    fix: { kind: "auto", summary: "Sync .env.example and deploy/env.example keys from ENV_KEYS.", command: "node scripts/check.js --fix" },
  },

  // Gate 4: Hygiene, Orphans, Wiring & Exports
  G4_MISSING_ENTRYPOINT: {
    gate: 4,
    severity: "error",
    why: "The headless host boundary requires shell/server.js to boot the service and wire cells/ + shell/effects.js.",
    how: "Create shell/server.js importing wiring.gen.js and shell/effects.js.",
    fix: { kind: "manual", summary: "Create shell/server.js entrypoint." },
  },
  G4_MISSING_HANDLER: {
    gate: 4,
    severity: "error",
    why: "At least one contract.json declares an effect that shell/effects.js does not export.",
    how: "Export a matching handler function `(payload, meta) => ...` from shell/effects.js.",
    fix: { kind: "manual", summary: "Export missing handler function in shell/effects.js." },
  },
  G4_DEAD_HANDLER: {
    gate: 4,
    severity: "error",
    why: "shell/effects.js exports a handler function that no contract.json currently declares.",
    how: "Delete the unused export from shell/effects.js or declare it in the emitting cell's contract.json.",
    fix: { kind: "manual", summary: "Remove dead export from shell/effects.js or declare in contract.json." },
  },
  G4_DANGLING_REF: {
    gate: 4,
    severity: "error",
    why: "Code still references a cell directory under cells/ that has been deleted or renamed.",
    how: "Remove the stale reference or update it to the replacement cell.",
    fix: { kind: "manual", summary: "Remove or update stale cells/<name>/ reference." },
  },
  G4_UNWIRED_DEP: {
    gate: 4,
    severity: "error",
    why: "A declared dependency points to a cell whose core.js is never imported by shell/.",
    how: "Import it via shell/wiring.gen.js, remove it from contract.json deps, or delete the unused cell.",
    fix: { kind: "manual", summary: "Wire dep in shell/ or remove from contract.json deps." },
  },
  G4_ENV_READ: {
    gate: 4,
    severity: "error",
    why: "Reading process.env outside shell/env.js scatters host config and breaks the single-registry rule.",
    how: "Expose the setting in shell/env.js and import `env` instead.",
    fix: { kind: "manual", summary: "Move process.env read into shell/env.js." },
  },
  G4_CELL_ORPHAN: {
    gate: 4,
    severity: "error",
    why: "Every cell must keep the strict 3-item shape (contract.json, core.js, fixtures/*.json) so deletion stays trivial.",
    how: "Delete the extra file or split oversized logic into a new cell via `npm run new-cell -- <name>`.",
    fix: { kind: "manual", summary: "Delete extra file inside cells/<name>/ or split into a new cell." },
  },
  G4_SHELL_ORPHAN: {
    gate: 4,
    severity: "error",
    why: "Unreferenced files inside shell/ accumulate dead I/O code and obscure the real host surface.",
    how: "Import the file from shell/server.js (or its caller) or delete it.",
    fix: { kind: "manual", summary: "Import or delete the unreferenced file inside shell/." },
  },
  G4_ROOT_ORPHAN: {
    gate: 4,
    severity: "error",
    why: "Top-level repo clutter obscures the canonical layout; only allowlisted root files and directories are permitted.",
    how: "Move the entry into the appropriate folder, delete it, or explicitly add it to the root allowlist if justified.",
    fix: { kind: "manual", summary: "Remove or relocate the unlisted top-level entry." },
  },
  G4_UNUSED_FIXTURE: {
    gate: 4,
    severity: "error",
    why: "Every file inside cells/<name>/fixtures/ must be a valid .json snapshot with `event` and `expect` so it actually tests the cell.",
    how: "Add `event` and `expect` to the fixture JSON or delete the unused/non-JSON file.",
    fix: { kind: "manual", summary: "Complete fixture with event + expect or delete unused file." },
  },
  G4_UNUSED_EXPORT: {
    gate: 4,
    severity: "error",
    why: "Unused exported functions in kernel/ or shell/ hide dead code and widen the surface area to migrate off Node.",
    how: "Remove the export keyword (or delete the dead function) if no module imports it.",
    fix: { kind: "manual", summary: "Unexport or delete the unused function in kernel/ or shell/." },
  },

  // Gate 5: Anti-Workaround, Loosening & Seam Integrity
  G5_CONTRACT_LOOSENING: {
    gate: 5,
    severity: "error",
    waivable: false,
    why: "Relaxing contract.json constraints (widening enums/bounds, removing required keys or additionalProperties: false, or dropping effectSchemas) relative to HEAD weakens safety guarantees and cannot be cleared by a version bump or agent note.",
    how: "Restore the stricter contract constraint or request explicit human PR review and approval before changing HEAD. Do not add an automated waiver.",
    fix: { kind: "manual", summary: "Human review required: restore strict contract or approve loosening explicitly." },
  },
  G5_FIXTURE_SHIFT: {
    gate: 5,
    severity: "error",
    waivable: false,
    why: "An existing saved fixture's expect output changed alongside core.js edits without a contract version bump, risking masking a logic bug by editing the test expectation.",
    how: "Fix the root cause in core.js or bump the contract version with an upcast migration and human review.",
    fix: { kind: "manual", summary: "Restore fixture expectation and fix core.js root cause (or review intentional v+1 change)." },
  },
  G5_SEAM_CONTRACT: {
    gate: 5,
    severity: "error",
    why: "A shell/kernel runtime option object or adapter return shape failed schema validation, indicating cross-file signature drift.",
    how: "Match the documented flat options object or adapter return shape instead of silently renaming or dropping fields.",
    fix: { kind: "manual", summary: "Align caller/adapter object shape with the seam contract." },
  },

  // Advisories (non-blocking until expiry window)
  ADV_WAIVER_ACTIVE: {
    gate: null,
    severity: "advisory",
    why: "A temporary waiver in package.json charter.waivers is currently suppressing a blocking gate error.",
    how: "Resolve the underlying error before the waiver expiration date.",
    fix: { kind: "manual", summary: "Fix the waived issue and remove the waiver." },
  },
  ADV_WAIVER_UNUSED: {
    gate: null,
    severity: "advisory",
    why: "This waiver in package.json charter.waivers no longer matches any error.",
    how: "Run `npm run check -- --fix` to prune the unused waiver.",
    fix: { kind: "auto", summary: "Remove unused waiver from package.json.", command: "node scripts/check.js --fix" },
  },
  ADV_VM_GLOBAL: {
    gate: null,
    severity: "advisory",
    why: "This global exists in a bare node:vm realm and was auto-allowed read-only without modifying package.json.",
    how: "Review determinism and optionally add it to charter.pureGlobals or charter.forbiddenGlobals.",
    fix: { kind: "assist", summary: "Explicitly classify in package.json charter.pureGlobals / forbiddenGlobals." },
  },
  ADV_EXPLORE_TRUNCATED: {
    gate: null,
    severity: "advisory",
    why: "The input or branch space exceeded MAX_EXHAUSTIVE, so synthetic coverage may be incomplete.",
    how: "Narrow enum domains, split large cells, or add targeted fixtures for uncovered branches.",
    fix: { kind: "manual", summary: "Narrow schemas or add targeted fixtures." },
  },
  ADV_SPLIT_CANDIDATE: {
    gate: null,
    severity: "advisory",
    why: "Exploration found event groups sharing no effects, deps, or non-baseline statuses.",
    how: "Consider splitting unrelated flows into separate cells.",
    fix: { kind: "manual", summary: "Split unrelated event clusters into separate cells." },
  },
  ADV_ENV_CAP: {
    gate: null,
    severity: "advisory",
    why: "Env vars are reserved for secrets or per-host settings—never policy knobs or derived subpaths.",
    how: "Move policy knobs into constants and keep shell/env.js at <= 7 entries.",
    fix: { kind: "manual", summary: "Reduce registered ENV_KEYS to <= 7 deployment settings." },
  },
  ADV_SHELL_COMPLEXITY: {
    gate: null,
    severity: "advisory",
    why: "shell/server.js and shell/effects.js stay easiest to maintain when decisions live in cells/.",
    how: "Move pure conditionals and transformations into a cell.",
    fix: { kind: "manual", summary: "Extract branching/logic from shell/ into cells/." },
  },
  ADV_CONTRACT_CAP: {
    gate: null,
    severity: "advisory",
    why: "Cells with many deps or effects accumulate coupling and become harder to delete cleanly.",
    how: "Split unrelated transitions into smaller cells when convenient.",
    fix: { kind: "manual", summary: "Split large cell to stay <= 4 deps and <= 6 effects." },
  },
  ADV_MISSING_HIST_FIXTURE: {
    gate: null,
    severity: "advisory",
    why: "Units above v1 should keep at least one pre-upgrade fixture so chained upcasts stay verified.",
    how: "Add a fixture JSON with schemaVersion < current version under cells/<name>/fixtures/.",
    fix: { kind: "manual", summary: "Add a historical fixture with schemaVersion < current." },
  },
  ADV_DEPRECATED_CELL: {
    gate: null,
    severity: "advisory",
    why: "This cell entered its dated deprecation window declared in contract.json.",
    how: "Migrate callers to the replacement cell before disableDate.",
    fix: { kind: "manual", summary: "Migrate callers and remove deprecated cell." },
  },
  ADV_EMPTY_FIXTURES: {
    gate: null,
    severity: "advisory",
    why: "No saved { state, event, context, expect } JSON snapshots exist under fixtures/ yet.",
    how: "Capture scrubbed snapshots locally with CAPTURE_FIXTURES=1 and save them under cells/<name>/fixtures/.",
    fix: { kind: "manual", summary: "Add saved { state, event, context, expect } fixture JSON." },
  },
  ADV_UNWIRED_CELL: {
    gate: null,
    severity: "advisory",
    why: "The cell passes standalone checks, but shell/server.js has not imported its core.js yet.",
    how: "Wire it into shell/server.js when ready or delete cells/<name>/ if obsolete.",
    fix: { kind: "manual", summary: "Wire cell into shell/server.js or delete it." },
  },
  ADV_UNUSED_KERNEL_FILE: {
    gate: null,
    severity: "advisory",
    why: "This kernel/ file is not imported by any active shell/ or kernel/ entrypoint.",
    how: "Import it where needed or delete it to avoid dead code.",
    fix: { kind: "manual", summary: "Import or delete the unused kernel/ file." },
  },
  ADV_STARTER_TODO: {
    gate: null,
    severity: "advisory",
    why: "Line 1 of core.js still contains the scaffolded starter TODO comment.",
    how: "Remove line 1 once step() implements real contract.json behavior.",
    fix: { kind: "manual", summary: "Implement step() and remove starter TODO comment." },
  },
  ADV_CELL_COMPLEXITY: {
    gate: null,
    severity: "advisory",
    why: "Keeping individual cells/*/core.js transitions compact prevents monolithic cells and makes review and deletion trivial.",
    how: "Extract unrelated transitions into a sibling cell via `npm run new-cell -- <name>`.",
    fix: { kind: "manual", summary: "Split oversized core.js logic into focused cells." },
  },
  ADV_HARNESS_SIZE: {
    gate: null,
    severity: "advisory",
    why: "Keep scripts/ compact so maintaining the harness never costs more part-time effort than the app itself.",
    how: "Consolidate duplicated helpers or defer speculative checks until a real feature needs them.",
    fix: { kind: "manual", summary: "Trim or consolidate oversized scripts/ file." },
  },
});

export function createDiagnostic(code, { message, gate, severity, location = null, since = null } = {}) {
  const rule = DIAGNOSTIC_RULES[code];
  if (!rule) {
    throw new Error(`Unregistered diagnostic code: "${code}"`);
  }
  return {
    code,
    gate: gate ?? rule.gate,
    severity: severity ?? rule.severity,
    waivable: rule.waivable !== false && (severity ?? rule.severity) === "error",
    location,
    message,
    why: rule.why,
    how: rule.how,
    fix: rule.fix,
    ...(since ? { since } : {}),
  };
}

export function lookupDiagnosticRule(code) {
  return typeof code === "string" && Object.hasOwn(DIAGNOSTIC_RULES, code)
    ? DIAGNOSTIC_RULES[code]
    : null;
}

export function assertDiagnosticCompleteness(registry = DIAGNOSTIC_RULES) {
  const missing = [];
  for (const [code, rule] of Object.entries(registry)) {
    if (!rule || typeof rule.why !== "string" || !rule.why.trim()) missing.push(`${code}: missing why`);
    if (!rule || typeof rule.how !== "string" || !rule.how.trim()) missing.push(`${code}: missing how`);
    if (!rule?.fix || !["auto", "assist", "manual"].includes(rule.fix.kind)) {
      missing.push(`${code}: missing valid fix.kind`);
    }
  }
  if (missing.length > 0) {
    throw new Error(`Incomplete diagnostic registry:\n  - ${missing.join("\n  - ")}`);
  }
  return true;
}

export function daysBetweenIso(fromIso, toIso) {
  const a = Date.parse(`${fromIso}T00:00:00Z`);
  const b = Date.parse(`${toIso}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.floor((b - a) / 86_400_000);
}
