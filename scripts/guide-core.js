// Pure guide core: menu entries, explanations, formatting, ISO date math, and
// non-mutating config transforms for [p] pure global, [b] block global, and [w] waive.

import { styleText } from "node:util";
import { isValidIsoDate } from "./contract.js";

export const DEFAULT_WAIVER_DAYS = 14;
export const STAGE_TITLES = {
  1: "Fix pure-code boundaries & imports",
  2: "Update contract.json / core.js / fixtures",
  3: "Regenerate derived files → run: npm run gen",
  4: "Wire shell/effects.js and shell/server.js",
};

const VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const UNKNOWN_GLOBAL_RE = /: unknown global "([A-Za-z_$][A-Za-z0-9_$]*)"$/;

const EXPLANATION_RULES = [
  {
    match: /: unknown global "/,
    why: "This identifier is not locally declared, pre-seeded in pureGlobals, present in a bare node:vm realm, or explicitly denied.",
    how: "Use [p] to allow it in charter.pureGlobals (if strictly deterministic & side-effect-free), [b] to block it in charter.forbiddenGlobals, or import/declare it locally.",
  },
  {
    match: /^Auto-allowed VM intrinsic \(read-only\):/,
    why: "This global exists in a bare node:vm realm and is not on the deny list, so Gate 1 auto-allows it read-only without modifying package.json.",
    how: "Review whether the intrinsic is deterministic; optionally add it to charter.pureGlobals or charter.forbiddenGlobals explicitly.",
  },
  {
    match: /^forbidden "|forbidden "/,
    why: "Pure modules (kernel/ and cells/*/core.js) must return the same output for the same inputs without reading host state or clocks.",
    how: "Pass timestamps, random IDs, or environment values into step(state, event, context) from shell/ instead of calling host globals directly.",
  },
  {
    match: /cell core may import only local contract\.json/,
    why: "Direct cross-cell imports couple sibling slices together and break one-command cell deletion.",
    how: "Remove the import, declare the sibling ID in this cell's contract.json \"deps\", and read context.available.<sibling> inside step().",
  },
  {
    match: /not in charter\.shellAllowlist/,
    why: "Third-party packages are restricted to single-package adapters under shell/adapters/ and explicitly allowlisted in package.json.",
    how: "Add the package name to package.json charter.shellAllowlist (if approved) or replace it with a Node built-in.",
  },
  {
    match: /in\/out schema changed at v\d+/,
    why: "Changing contract.json \"in\" or \"out\" alters the event/state shape compared to the baseline schemaHash.",
    how: "Run `npm run gen` (or `npm run gen:dry` first) to auto-bump \"version\" and refresh shell/wiring.gen.js, then add an upcast branch in kernel/upcast.js.",
  },
  {
    match: /requires kernel\/upcast\.js exporting upcast/,
    why: "Any unit above v1 must keep older recorded events replayable through kernel/upcast.js.",
    how: "Create or update kernel/upcast.js to export `upcast(unitId, fromVersion, event)` returning a plain event object.",
  },
  {
    match: /^Deprecated cell:/,
    why: "This cell has entered its dated deprecation window declared in contract.json \"deprecated\".",
    how: "Migrate callers to the replacement cell named in the message, then remove cells/<name>/ before its disableDate.",
  },
  {
    match: /^Disabled cell:/,
    why: "This cell has reached its contract.json \"deprecated.disableDate\" sunset date.",
    how: "Finish migrating callers to the replacement cell and delete cells/<name>/ (or extend disableDate only if actively blocked).",
  },
  {
    match: /sensitive (?:key\(s\)|value\(s\)) in fixture/,
    why: "Saved fixtures are committed to version control and must not contain personal data, tokens, credentials, or private keys.",
    how: "Scrub or replace sensitive keys/values with synthetic test placeholders before committing.",
  },
  {
    match: /^Undeclared effects:/,
    why: "A cell emitted an effect name that is not listed in its contract.json \"effects\" allowlist.",
    how: "Add the effect name to that unit's contract.json \"effects\" (and export a matching handler in shell/effects.js), or remove it from core.js.",
  },
  {
    match: /^Unreachable effects:/,
    why: "State exploration never saw core.js emit one of the effects declared in contract.json.",
    how: "Emit the effect on a reachable branch in core.js, narrow contract.json \"in\" enums, or remove the unused effect from contract.json.",
  },
  {
    match: /^Unreachable out\.status:/,
    why: "State exploration never reached one of the status strings listed in contract.json out.properties.status.enum.",
    how: "Return that status on a valid transition in core.js or remove it from contract.json.",
  },
  {
    match: /^Exploration truncated:/,
    why: "The input or branch space exceeded MAX_EXHAUSTIVE, so coverage may be incomplete.",
    how: "Narrow enum domains, split large contracts into smaller cells, or add targeted fixtures for uncovered branches.",
  },
  {
    match: /^Expired waiver \(/,
    why: "Temporary waivers under package.json charter.waivers are time-boxed and become blocking errors once today > expires.",
    how: "Fix the underlying gate error and delete the waiver entry from package.json (or extend expires only if still actively blocked).",
  },
  {
    match: /out of sync with contract\.json files/,
    why: "shell/wiring.gen.js no longer matches the current contract.json and core.js files on disk.",
    how: "Run `npm run gen` (or `npm run gen:dry` to preview) to regenerate shell/wiring.gen.js.",
  },
  {
    match: /^Missing handlers:/,
    why: "At least one contract.json declares an effect that shell/effects.js does not export.",
    how: "Export a matching handler function from shell/effects.js or remove the effect from contract.json.",
  },
  {
    match: /^Dead handlers:/,
    why: "shell/effects.js exports a handler function that no contract.json currently declares.",
    how: "Delete the unused export from shell/effects.js or declare it in the emitting unit's contract.json \"effects\".",
  },
  {
    match: /dangling ref to cells\//,
    why: "Code still references a cell directory that has been deleted or renamed.",
    how: "Remove the stale reference or update it to the replacement cell path.",
  },
  {
    match: /^Unregistered process\.env read:/,
    why: "Reading process.env in multiple shell/ files makes renaming and deprecating runtime settings error-prone.",
    how: "Expose the setting through shell/env.js and import `env` instead.",
  },
  {
    match: /mutated (?:input state|event|context) in place/,
    why: "Pure cell transitions must return new state objects without mutating inputs or caller context.",
    how: "Copy or construct a fresh object inside step() instead of assigning onto state, event, or context.",
  },
  {
    match: /self-dependency forbidden|duplicate (?:effects|deps)/,
    why: "Self-dependencies and duplicate declarations obscure real coupling and break clean deletion guarantees.",
    how: "Remove duplicate entries and any self-reference from contract.json.",
  },
  {
    match: /^Missing historical fixture:/,
    why: "Cells above v1 should keep at least one saved pre-upgrade event fixture so automated checks prove chained upcasts still validate.",
    how: "Add a fixture JSON with `schemaVersion` less than the current contract version under cells/<name>/fixtures/.",
  },
  {
    match: /^Unused waiver \(remove\)/,
    why: "This waiver in package.json charter.waivers no longer matches any error.",
    how: "Delete the entry from package.json charter.waivers.",
  },
  {
    match: /^Active waiver /,
    why: "A temporary exception in package.json charter.waivers is currently suppressing a blocking gate error.",
    how: "Resolve the underlying error before the waiver's expiration date so the entry can be removed.",
  },
  {
    match: /^High (?:deps|effects) count:/,
    why: "Units with many sibling dependencies or effects accumulate coupling and become harder to delete cleanly.",
    how: "Consider splitting unrelated transitions into separate cells when convenient.",
  },
  {
    match: /^Split candidate in /,
    why: "State exploration found event groups inside one cell that share no effects, deps, or non-baseline statuses.",
    how: "If those flows change for different reasons, split them into separate cells (or a UI component for ui candidates).",
  },
  {
    match: /^Too many env vars:/,
    why: "Environment variables are reserved for secrets or values that differ per host/deployment—not policy knobs (retries, timeouts, page sizes) or derived subpaths.",
    how: "Move policy knobs into code constants, derive subpaths from DATA_DIR, and keep shell/env.js at <= 7 registered entries.",
  },
  {
    match: /^(?:Large shell file|High shell branching):/,
    why: "shell/server.js and shell/effects.js stay easiest to maintain when they only wire I/O and delegate decisions to cells/.",
    how: "Move pure conditionals and data transformations into a transform or aggregator cell.",
  },
  {
    match: /^Empty fixtures:/,
    why: "No captured { state, event, context, expect } JSON snapshots are saved under fixtures/ yet.",
    how: "Optionally capture real traffic locally with CAPTURE_FIXTURES=1 (ignored in production), scrub private values, and save under cells/<name>/fixtures/.",
  },
  {
    match: /^Unwired cells:/,
    why: "The cell passes contract checks on its own, though shell/server.js has not imported its core.js yet.",
    how: "Import and dispatch the cell when ready, or delete cells/<name>/ if obsolete.",
  },
  {
    match: /^Unused files:/,
    why: "The listed files are not imported by any active shell/ or kernel/ entrypoint.",
    how: "Import them where needed or delete them to avoid dead code.",
  },
  {
    match: /^Starter TODOs:/,
    why: "Line 1 of core.js still contains the scaffolded starter TODO comment.",
    how: "Remove line 1 once step() implements the cell's real contract.json behavior.",
  },
];

export function extractUnknownGlobal(msg) {
  const match = typeof msg === "string" ? msg.match(UNKNOWN_GLOBAL_RE) : null;
  return match ? match[1] : null;
}

export function explainMessage(msg) {
  const hit = EXPLANATION_RULES.find((rule) => rule.match.test(msg));
  if (hit) return { why: hit.why, how: hit.how };
  return {
    why: "This check enforces a rule defined in CHARTER.md.",
    how: "Inspect the referenced file and contract.json, then re-run `npm run check`.",
  };
}

export function buildMenuEntries(checkResult) {
  const entries = [];
  let index = 1;

  for (const [idx, group] of (checkResult?.groupedErrors ?? []).entries()) {
    const gate = Number.isInteger(group.gate) ? group.gate : idx + 1;
    for (const msg of group.items ?? []) {
      const { why, how } = explainMessage(msg);
      const unknownGlobal = gate === 1 ? extractUnknownGlobal(msg) : null;
      entries.push({
        index: index++,
        kind: "error",
        gate,
        stageTitle: group.title ?? `Gate ${gate}`,
        msg,
        why,
        how,
        unknownGlobal,
        canClassifyGlobal: Boolean(unknownGlobal),
        canWaive:
          !msg.startsWith("Expired waiver (") &&
          !msg.startsWith("charter.waivers["),
      });
    }
  }

  for (const msg of checkResult?.advisories ?? []) {
    const { why, how } = explainMessage(msg);
    entries.push({
      index: index++,
      kind: "advisory",
      gate: null,
      stageTitle: "Advisory (non-blocking)",
      msg,
      why,
      how,
      unknownGlobal: null,
      canClassifyGlobal: false,
      canWaive: false,
    });
  }

  return entries;
}

export function formatReport(checkResult, entries = buildMenuEntries(checkResult)) {
  const errors = entries.filter((e) => e.kind === "error");
  const advisories = entries.filter((e) => e.kind === "advisory");
  const lines = [];

  if (errors.length === 0) {
    lines.push(styleText("green", `CHARTER check passed (${checkResult.unitCount} contracts verified).`));
  } else {
    lines.push(styleText("red", `CHARTER check failed (${errors.length} error${errors.length === 1 ? "" : "s"}, ${advisories.length} advisor${advisories.length === 1 ? "y" : "ies"}):`));
    lines.push("", styleText(["red", "bold"], "Errors (blocking — eligible for temporary waiver):"));
    for (const e of errors) lines.push(styleText("red", `  [${e.index}] Gate ${e.gate}: ${e.msg}`));
  }

  if (advisories.length > 0) {
    lines.push("", styleText(["yellow", "bold"], "Advisories (non-blocking):"));
    for (const e of advisories) lines.push(styleText("yellow", `  [${e.index}] ${e.msg}`));
  }

  return lines.join("\n");
}

export function formatEntryDetail(entry) {
  const header =
    entry.kind === "error"
      ? styleText(["red", "bold"], `[${entry.index}] Gate ${entry.gate} — ${entry.stageTitle}`)
      : styleText(["yellow", "bold"], `[${entry.index}] ${entry.stageTitle}`);
  return [
    header,
    `  Message: ${entry.msg}`,
    `  Why:     ${entry.why}`,
    `  Fix:     ${entry.how}`,
  ].join("\n");
}

export function addDaysIso(isoDate, days) {
  if (!isValidIsoDate(isoDate) || !Number.isInteger(days)) {
    throw new Error(`Invalid date or day offset: ${isoDate}, ${days}`);
  }
  const base = new Date(`${isoDate}T00:00:00Z`);
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

export function appendPureGlobal(pkg, name) {
  const clean = typeof name === "string" ? name.trim() : "";
  if (!VALID_IDENT_RE.test(clean)) {
    throw new Error(`Invalid global identifier: "${name}"`);
  }
  const prevCharter = pkg?.charter && typeof pkg.charter === "object" ? pkg.charter : {};
  const prevPure = Array.isArray(prevCharter.pureGlobals) ? prevCharter.pureGlobals : [];
  const prevDeny = Array.isArray(prevCharter.forbiddenGlobals) ? prevCharter.forbiddenGlobals : [];
  const nextPure = prevPure.includes(clean) ? [...prevPure] : [...prevPure, clean].sort();
  const nextDeny = prevDeny.filter((g) => g !== clean);
  return {
    name: clean,
    nextPkg: {
      ...pkg,
      charter: {
        ...prevCharter,
        pureGlobals: nextPure,
        ...(prevDeny.length > 0 || nextDeny.length > 0 ? { forbiddenGlobals: nextDeny } : {}),
      },
    },
  };
}

export function appendForbiddenGlobal(pkg, name) {
  const clean = typeof name === "string" ? name.trim() : "";
  if (!VALID_IDENT_RE.test(clean)) {
    throw new Error(`Invalid global identifier: "${name}"`);
  }
  const prevCharter = pkg?.charter && typeof pkg.charter === "object" ? pkg.charter : {};
  const prevDeny = Array.isArray(prevCharter.forbiddenGlobals) ? prevCharter.forbiddenGlobals : [];
  const prevPure = Array.isArray(prevCharter.pureGlobals) ? prevCharter.pureGlobals : [];
  const nextDeny = prevDeny.includes(clean) ? [...prevDeny] : [...prevDeny, clean].sort();
  const nextPure = prevPure.filter((g) => g !== clean);
  return {
    name: clean,
    nextPkg: {
      ...pkg,
      charter: {
        ...prevCharter,
        forbiddenGlobals: nextDeny,
        ...(prevPure.length > 0 || nextPure.length > 0 ? { pureGlobals: nextPure } : {}),
      },
    },
  };
}

export function appendWaiver(pkg, entry, { reason, expires, match = entry?.msg }) {
  if (!entry || entry.kind !== "error" || !entry.canWaive) {
    throw new Error("Only waivable blocking gate errors can receive a waiver.");
  }
  const cleanMatch = typeof match === "string" ? match.trim() : "";
  const cleanReason = typeof reason === "string" ? reason.trim() : "";
  if (!cleanMatch) throw new Error("Waiver match substring must be non-empty.");
  if (!cleanReason) throw new Error("Waiver reason must be non-empty.");
  if (!isValidIsoDate(expires)) {
    throw new Error(`Waiver expires must be a valid YYYY-MM-DD date (got "${expires}").`);
  }

  const waiver = { gate: entry.gate, match: cleanMatch, reason: cleanReason, expires };
  const prevCharter = pkg?.charter && typeof pkg.charter === "object" ? pkg.charter : {};
  const prevWaivers = Array.isArray(prevCharter.waivers) ? prevCharter.waivers : [];

  return {
    nextPkg: {
      ...pkg,
      charter: { ...prevCharter, waivers: [...prevWaivers, waiver] },
    },
    waiver,
  };
}
