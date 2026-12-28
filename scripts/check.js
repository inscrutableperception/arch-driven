import fs from "node:fs";
import path from "node:path";
import { styleText } from "node:util";
import { runGate1 } from "./gates/gate1.js";
import { runGate2 } from "./gates/gate2.js";
import { runGate3 } from "./gates/gate3.js";
import { runGate4 } from "./gates/gate4.js";
import { exploreAll } from "./explore.js";

const MAX_DEPS = 4;
const MAX_EFFECTS = 6;

const STAGE_TITLES = {
  1: "Fix pure-code boundaries & imports",
  2: "Update contract.json / core.js / fixtures",
  3: "Regenerate derived files → run: node scripts/gen.js",
  4: "Wire shell/effects.js and shell/server.js",
};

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

export async function runCheck(root = process.cwd()) {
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

  const groupedErrors = [1, 2, 3, 4]
    .map((g) => ({ title: STAGE_TITLES[g], items: rawErrors.filter((e) => e.gate === g).map((e) => e.msg) }))
    .filter((s) => s.items.length > 0);

  const advisories = [];
  for (const [, name, contractPath] of units) {
    if (!fs.existsSync(contractPath)) continue;
    const doc = readJson(contractPath);
    const depsCount = (doc.deps ?? []).length;
    const effectsCount = (doc.effects ?? []).length;
    if (depsCount > MAX_DEPS) {
      advisories.push(`High deps count: cells/${name} declares ${depsCount} deps (recommended <= ${MAX_DEPS})`);
    }
    if (effectsCount > MAX_EFFECTS) {
      advisories.push(`High effects count: cells/${name} declares ${effectsCount} effects (recommended <= ${MAX_EFFECTS})`);
    }
  }
  for (const candidate of splitCandidates) {
    advisories.push(candidate);
  }
  if (emptyFixtures.length > 0) {
    advisories.push(`Empty fixtures: ${emptyFixtures.join(", ")} (optional: save { state, event, context, expect } snapshots from shell/)`);
  }
  const unwired = cells.filter((name) => !imported.has(path.join(cellsDir, name, "core.js")));
  if (unwired.length > 0) {
    advisories.push(`Unwired cells: ${unwired.join(", ")} (import in shell/server.js when ready)`);
  }
  if (unusedFiles.length > 0) {
    advisories.push(`Unused files: ${unusedFiles.join(", ")} (import or delete)`);
  }
  if (todoFiles.length > 0) {
    advisories.push(`Starter TODOs: ${todoFiles.join(", ")} (remove line 1 once step() matches contract.json)`);
  }

  return {
    ok: rawErrors.length === 0,
    errors: rawErrors.map((e) => e.msg),
    groupedErrors,
    advisories,
    unitCount: units.length,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const res = await runCheck();
  if (!res.ok) {
    console.error(styleText("red", `CHARTER check failed (${res.errors.length} error${res.errors.length === 1 ? "" : "s"}):`));
    res.groupedErrors.forEach((stage, i) => {
      console.error(styleText("red", `\n${i + 1}. ${stage.title}`));
      for (const item of stage.items) console.error(styleText("red", `  - ${item}`));
    });
  } else {
    console.log(styleText("green", `CHARTER check passed (${res.unitCount} contracts verified).`));
  }

  if (res.advisories.length > 0) {
    console.warn(styleText("yellow", `\nAdvisories (non-blocking):`));
    for (const a of res.advisories) console.warn(styleText("yellow", `  - ${a}`));
  }

  if (!res.ok) process.exit(1);
}
