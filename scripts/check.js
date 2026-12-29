import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { styleText } from "node:util";
import { isValidIsoDate } from "./contract.js";
import { runGate1 } from "./gates/gate1.js";
import { runGate2 } from "./gates/gate2.js";
import { runGate3 } from "./gates/gate3.js";
import { runGate4 } from "./gates/gate4.js";
import { collectAdvisories, resolveWaivers, runGate5Evolution } from "./gates/gate5.js";
import { exploreAll } from "./explore.js";

const DEFAULT_WAIVER_DAYS = 14;
const STAGE_TITLES = {
  1: "Fix pure-code boundaries & imports",
  2: "Update contract.json / core.js / fixtures",
  3: "Regenerate derived files → run: npm run gen",
  4: "Wire shell/effects.js and shell/server.js",
};

const EXPLANATION_RULES = [
  {
    match: /^forbidden "/,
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
    match: /^Undeclared effects:/,
    why: "A cell emitted an effect name that is not listed in its contract.json \"effects\" allowlist.",
    how: "Add the effect name to that unit's contract.json \"effects\" (and export a matching handler in shell/effects.js), or remove it from core.js.",
  },
  {
    match: /^Unreachable effects:/,
    why: "Two-pass state exploration never saw core.js emit one of the effects declared in contract.json.",
    how: "Emit the effect on a reachable branch in core.js, narrow contract.json \"in\" enums, or remove the unused effect from contract.json.",
  },
  {
    match: /^Unreachable out\.status:/,
    why: "Two-pass state exploration never reached one of the status strings listed in contract.json out.properties.status.enum.",
    how: "Return that status on a valid transition in core.js or remove it from contract.json.",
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
    match: /mutated input state in place/,
    why: "Pure cell transitions must return new state objects without mutating the caller's previous state snapshot.",
    how: "Copy or construct a fresh state object inside step() instead of assigning onto the state argument.",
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
    why: "Two-pass exploration found event groups inside one cell that share no effects, deps, or output statuses.",
    how: "If those flows change for different reasons, split them into separate cells (or a UI component for ui candidates).",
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

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");

function walkJs(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    if (d.name === "node_modules" || d.name === ".git") return [];
    const full = path.join(dir, d.name);
    return d.isDirectory() ? walkJs(full) : /\.(?:mjs|js)$/.test(d.name) ? [full] : [];
  });
}

function importsOf(src) {
  const re = /\b(?:import|export)\s+(?:[^"']*?\s+from\s+)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  return [...strip(src).matchAll(re)].map((m) => m[1] ?? m[2]);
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
      entries.push({
        index: index++,
        kind: "error",
        gate,
        stageTitle: group.title ?? `Gate ${gate}`,
        msg,
        why,
        how,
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

export async function runCheck(
  root = process.cwd(),
  { today = new Date().toISOString().slice(0, 10) } = {},
) {
  const rawErrors = [];
  const emptyFixtures = [];
  const unusedFiles = [];
  const todoFiles = [];
  let splitCandidates = [];
  let hasGate1Error = false;
  const fail = (gate, msg) => {
    if (gate === 1) hasGate1Error = true;
    rawErrors.push({ gate, msg });
  };

  const rel = (p) => path.relative(root, p).replaceAll("\\", "/");
  const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));

  const imported = new Set();
  function trackLocal(fromFile, spec) {
    if (!spec.startsWith(".")) return null;
    const base = path.resolve(path.dirname(fromFile), spec);
    const hit = [base, `${base}.js`, `${base}.mjs`, path.join(base, "index.js")]
      .find((c) => fs.existsSync(c) && fs.statSync(c).isFile());
    if (hit) imported.add(hit);
    return hit ?? base;
  }

  const pkgPath = path.join(root, "package.json");
  const charter = fs.existsSync(pkgPath) ? (readJson(pkgPath).charter ?? {}) : {};
  const cellsDir = path.join(root, "cells");
  const cells = fs.existsSync(cellsDir)
    ? fs.readdirSync(cellsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
    : [];
  const units = cells.map((name) => [
    path.join(cellsDir, name),
    name,
    path.join(cellsDir, name, "contract.json"),
  ]);

  const ctx = {
    root, cellsDir, cells, units, charter, allowlist: new Set(charter.shellAllowlist ?? []),
    emptyFixtures, unusedFiles, todoFiles, imported, walkJs, strip, importsOf, trackLocal, rel, readJson, fail,
    get hasGate1Error() { return hasGate1Error; },
  };

  runGate1(ctx);
  await runGate2(ctx);
  await runGate5Evolution(ctx, today);
  runGate3(ctx);
  runGate4(ctx);

  if (!hasGate1Error) {
    const explored = await exploreAll(root, { quiet: true });
    splitCandidates = explored.splitCandidates;
    for (const c of explored.crashes) fail(2, c);
    if (explored.undeclaredEffects.length > 0) {
      fail(2, `Undeclared effects: ${explored.undeclaredEffects.join(", ")} (declare in that unit's contract.json "effects" or remove from core.js)`);
    }
    if (explored.unreachableEffects.length > 0) {
      fail(2, `Unreachable effects: ${explored.unreachableEffects.join(", ")} (emit in core.js, narrow contract.json "in" enums, or remove from contract.json "effects")`);
    }
    if (explored.unreachableStatuses.length > 0) {
      fail(2, `Unreachable out.status: ${explored.unreachableStatuses.join(", ")} (return in core.js or remove from contract.json "out.status.enum")`);
    }
  }

  const activeWaivers = resolveWaivers(charter.waivers, today, fail);
  const remainingErrors = [];
  for (const err of rawErrors) {
    const hit = activeWaivers.find((w) => w.gate === err.gate && err.msg.includes(w.match));
    if (hit) hit.used = true;
    else remainingErrors.push(err);
  }

  const groupedErrors = [1, 2, 3, 4]
    .map((g) => ({
      gate: g,
      title: STAGE_TITLES[g],
      items: remainingErrors.filter((e) => e.gate === g).map((e) => e.msg),
    }))
    .filter((s) => s.items.length > 0);

  const advisories = collectAdvisories(ctx, { activeWaivers, splitCandidates, today });

  return {
    ok: remainingErrors.length === 0,
    errors: remainingErrors.map((e) => e.msg),
    groupedErrors,
    advisories,
    unitCount: units.length,
  };
}

async function promptWaiver(rl, root, entry, today) {
  const pkgPath = path.join(root, "package.json");
  if (!fs.existsSync(pkgPath)) {
    console.log("No package.json found; cannot write waiver.");
    return false;
  }

  const defaultExpires = addDaysIso(today, DEFAULT_WAIVER_DAYS);
  const matchInput = (await rl.question("Match substring [Enter for full message]: ")).trim();
  const reason = (await rl.question("Reason (required, empty to cancel): ")).trim();
  if (!reason) {
    console.log("Cancelled.");
    return false;
  }
  const expires = (await rl.question(`Expires YYYY-MM-DD [${defaultExpires}]: `)).trim() || defaultExpires;

  const currentPkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  let result;
  try {
    result = appendWaiver(currentPkg, entry, { reason, expires, match: matchInput || entry.msg });
  } catch (err) {
    console.log(styleText("red", `Could not create waiver: ${err.message}`));
    return false;
  }

  console.log("\nPlanned waiver entry for package.json:\n" + JSON.stringify(result.waiver, null, 2));
  const confirm = (await rl.question("Write waiver to package.json? [y/N]: ")).trim().toLowerCase();
  if (confirm !== "y" && confirm !== "yes") {
    console.log("Cancelled.");
    return false;
  }

  fs.writeFileSync(pkgPath, `${JSON.stringify(result.nextPkg, null, 2)}\n`);
  console.log(styleText("green", "Saved waiver to package.json."));
  return true;
}

async function inspectEntry(rl, root, entry, today, { stepping = false } = {}) {
  console.log(`\n${formatEntryDetail(entry)}`);
  const options = [
    ...(entry.canWaive ? ["[w] waive"] : []),
    stepping ? "[n] next" : "[m] menu",
    "[q] quit",
  ];
  const answer = (await rl.question(`Action (${options.join(", ")}): `)).trim().toLowerCase();
  if (answer === "w" && entry.canWaive) {
    const wrote = await promptWaiver(rl, root, entry, today);
    return { action: stepping ? "next" : "menu", wrote };
  }
  if (answer === "q") return { action: "quit", wrote: false };
  return { action: stepping ? "next" : "menu", wrote: false };
}

async function runInteractive(checkResult, entries, root, today) {
  let wroteWaiver = false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    let firstPass = true;
    while (true) {
      if (!firstPass) console.log(`\n${formatReport(checkResult, entries)}`);
      firstPass = false;
      const raw = (await rl.question(`\nInspect [1-${entries.length}], [a] all, or [q] quit: `)).trim().toLowerCase();
      if (raw === "" || raw === "q") break;

      if (raw === "a") {
        let stopped = false;
        for (const entry of entries) {
          const { action, wrote } = await inspectEntry(rl, root, entry, today, { stepping: true });
          if (wrote) wroteWaiver = true;
          if (action === "quit") { stopped = true; break; }
        }
        if (stopped) break;
        continue;
      }

      const num = Number(raw);
      const selected = Number.isInteger(num) ? entries.find((e) => e.index === num) : undefined;
      if (!selected) {
        console.log(`Enter a number from 1 to ${entries.length}, "a", or "q".`);
        continue;
      }
      const { action, wrote } = await inspectEntry(rl, root, selected, today);
      if (wrote) wroteWaiver = true;
      if (action === "quit") break;
    }
  } finally {
    rl.close();
  }
  return wroteWaiver;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log("Usage: node scripts/check.js [--no-interactive]");
    process.exit(0);
  }

  const today = new Date().toISOString().slice(0, 10);
  const res = await runCheck(process.cwd(), { today });
  const entries = buildMenuEntries(res);
  console.log(formatReport(res, entries));

  const isInteractive =
    process.stdin.isTTY &&
    process.stdout.isTTY &&
    !args.includes("--no-interactive");

  let finalRes = res;
  if (isInteractive && entries.length > 0) {
    const wroteWaiver = await runInteractive(res, entries, process.cwd(), today);
    if (wroteWaiver) {
      finalRes = await runCheck(process.cwd(), { today });
      console.log(`\n${formatReport(finalRes)}`);
    }
  }
  if (!finalRes.ok) process.exit(1);
}
