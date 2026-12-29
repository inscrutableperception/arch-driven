import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runGate1 } from "./gates/gate1.js";
import { runGate2 } from "./gates/gate2.js";
import { runGate3 } from "./gates/gate3.js";
import { runGate4 } from "./gates/gate4.js";
import { collectAdvisories, resolveWaivers, runGate5Evolution } from "./gates/gate5.js";
import { exploreAll } from "./explore.js";
import {
  STAGE_TITLES,
  addDaysIso,
  appendForbiddenGlobal,
  appendPureGlobal,
  appendWaiver,
  buildMenuEntries,
  explainMessage,
  formatEntryDetail,
  formatReport,
} from "./guide-core.js";
import { runInteractive } from "./guide.js";

export {
  addDaysIso,
  appendForbiddenGlobal,
  appendPureGlobal,
  appendWaiver,
  buildMenuEntries,
  explainMessage,
  formatEntryDetail,
  formatReport,
};

function isMainModule(metaUrl, argv1) {
  if (!argv1) return false;
  try {
    return metaUrl === pathToFileURL(fs.realpathSync(argv1)).href;
  } catch {
    return metaUrl === pathToFileURL(path.resolve(argv1)).href;
  }
}

function walkJs(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    if (d.name === "node_modules" || d.name === ".git") return [];
    const full = path.join(dir, d.name);
    return d.isDirectory() ? walkJs(full) : /\.(?:mjs|js)$/.test(d.name) ? [full] : [];
  });
}

export async function runCheck(
  root = process.cwd(),
  { today = new Date().toISOString().slice(0, 10), vmGlobals } = {},
) {
  const rawErrors = [];
  const emptyFixtures = [];
  const unusedFiles = [];
  const todoFiles = [];
  const vmAdvisories = [];
  const exploreAdvisories = [];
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
    root,
    cellsDir,
    cells,
    units,
    charter,
    allowlist: new Set(charter.shellAllowlist ?? []),
    emptyFixtures,
    unusedFiles,
    todoFiles,
    vmAdvisories,
    exploreAdvisories,
    imported,
    walkJs,
    trackLocal,
    rel,
    readJson,
    fail,
    ...(vmGlobals ? { vmGlobals } : {}),
    get hasGate1Error() {
      return hasGate1Error;
    },
  };

  runGate1(ctx);
  await runGate2(ctx);
  await runGate5Evolution(ctx, today);
  runGate3(ctx);
  runGate4(ctx);

  if (!hasGate1Error) {
    const explored = await exploreAll(root, { quiet: true });
    splitCandidates = explored.splitCandidates;
    for (const adv of explored.truncations ?? []) exploreAdvisories.push(adv);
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

if (isMainModule(import.meta.url, process.argv[1])) {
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
    const wroteConfig = await runInteractive(res, entries, process.cwd(), today);
    if (wroteConfig) {
      finalRes = await runCheck(process.cwd(), { today });
      console.log(`\n${formatReport(finalRes)}`);
    }
  }
  if (!finalRes.ok) process.exit(1);
}
