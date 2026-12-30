import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { assertDiagnosticCompleteness, createDiagnostic } from "./diagnostics.js";
import { runGate1 } from "./gates/gate1.js";
import { runGate2 } from "./gates/gate2.js";
import { runGate3 } from "./gates/gate3.js";
import { runGate4 } from "./gates/gate4.js";
import { collectAdvisories, resolveWaivers, runGate5Evolution } from "./gates/gate5.js";
import { generateAll, parseEnvKeysFromSource, syncEnvExampleContent } from "./gen.js";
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

function inferCode(gate, msg) {
  if (gate === 1) {
    if (/forbidden test mock/.test(msg)) return "G1_TEST_MOCK";
    if (/unknown global/.test(msg)) return "G1_UNKNOWN_GLOBAL";
    if (/forbidden "/.test(msg)) return "G1_FORBIDDEN_GLOBAL";
    if (/adapter|shellAllowlist/.test(msg)) return "G1_ADAPTER_LIMIT";
    return "G1_IMPORT_BOUNDARY";
  }
  if (gate === 3) {
    return /ENV_KEYS/.test(msg) ? "G3_ENV_SYNC" : "G3_GEN_SYNC";
  }
  if (gate === 4) {
    if (/Missing entrypoint/.test(msg)) return "G4_MISSING_ENTRYPOINT";
    if (/Missing handlers/.test(msg)) return "G4_MISSING_HANDLER";
    if (/Dead handlers/.test(msg)) return "G4_DEAD_HANDLER";
    if (/dangling ref/.test(msg)) return "G4_DANGLING_REF";
    if (/Unwired deps/.test(msg)) return "G4_UNWIRED_DEP";
    if (/process\.env/.test(msg)) return "G4_ENV_READ";
    if (/orphan.*cell|unexpected directory inside cell/.test(msg)) return "G4_CELL_ORPHAN";
    if (/inside shell\//.test(msg)) return "G4_SHELL_ORPHAN";
    if (/top-level/.test(msg)) return "G4_ROOT_ORPHAN";
    if (/unused\/incomplete fixture|non-JSON orphan/.test(msg)) return "G4_UNUSED_FIXTURE";
    if (/unused export/.test(msg)) return "G4_UNUSED_EXPORT";
    return "G4_SHELL_ORPHAN";
  }
  if (/Expired waiver|charter\.waivers/.test(msg)) return "G2_WAIVER_INVALID";
  if (/Disabled cell/.test(msg)) return "G2_DISABLED_CELL";
  if (/requires kernel\/upcast\.js|upcast/.test(msg)) return "G2_UPCAST_REQUIRED";
  if (/schema changed/.test(msg)) return "G2_SCHEMA_DRIFT";
  if (/sensitive/.test(msg)) return "G2_SENSITIVE_FIXTURE";
  if (/mutated/.test(msg)) return "G2_INPUT_MUTATION";
  if (/missing core\.js/.test(msg)) return "G2_MISSING_CORE";
  if (/effect must be a/.test(msg)) return "G2_EFFECT_SHAPE";
  if (/\.payload/.test(msg)) return "G2_EFFECT_PAYLOAD";
  if (/undeclared effect|Undeclared effects/.test(msg)) return "G2_UNDECLARED_EFFECT";
  if (/Unreachable effects/.test(msg)) return "G2_UNREACHABLE_EFFECT";
  if (/Unreachable out\.status/.test(msg)) return "G2_UNREACHABLE_STATUS";
  if (/Unread deps/.test(msg)) return "G2_UNREAD_DEP";
  if (/degraded/.test(msg)) return "G2_DEGRADATION_CONTRACT";
  if (/not exercised by saved fixtures/.test(msg)) return "G2_FIXTURE_COVERAGE";
  return "G2_CONTRACT_SCHEMA";
}

export function applySafeFixes(root = process.cwd(), checkResult) {
  const applied = [];

  // 1. Sort & dedupe contract.json effects/deps arrays and prune proven-unread deps.
  const unreadByCell = new Map();
  for (const d of checkResult?.diagnostics ?? []) {
    if (d.code !== "G2_UNREAD_DEP") continue;
    for (const m of d.message.matchAll(/([a-z][a-z0-9-]*)\s+"([a-z][a-z0-9-]*)"/g)) {
      if (!unreadByCell.has(m[1])) unreadByCell.set(m[1], new Set());
      unreadByCell.get(m[1]).add(m[2]);
    }
  }
  const cellsDir = path.join(root, "cells");
  if (fs.existsSync(cellsDir)) {
    for (const entry of fs.readdirSync(cellsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const cp = path.join(cellsDir, entry.name, "contract.json");
      if (!fs.existsSync(cp)) continue;
      const doc = JSON.parse(fs.readFileSync(cp, "utf8"));
      const origEffects = doc.effects ?? [];
      const origDeps = doc.deps ?? [];
      const nextEffects = [...new Set(origEffects)].sort();
      const dropDeps = unreadByCell.get(doc.id) ?? new Set();
      const nextDeps = [...new Set(origDeps.filter((d) => !dropDeps.has(d) && d !== doc.id))].sort();
      if (JSON.stringify(origEffects) !== JSON.stringify(nextEffects) || JSON.stringify(origDeps) !== JSON.stringify(nextDeps)) {
        const nextDoc = { ...doc, effects: nextEffects, deps: nextDeps };
        fs.writeFileSync(cp, `${JSON.stringify(nextDoc, null, 2)}\n`);
        applied.push(`Updated cells/${entry.name}/contract.json (sorted/deduped effects & deps${dropDeps.size ? `, pruned ${[...dropDeps].join(", ")}` : ""})`);
      }
    }
  }

  // 2. Prune unused waivers in package.json.
  const pkgPath = path.join(root, "package.json");
  if (fs.existsSync(pkgPath)) {
    const unusedWaiverMsgs = (checkResult?.diagnostics ?? [])
      .filter((d) => d.code === "ADV_WAIVER_UNUSED")
      .map((d) => d.message);
    if (unusedWaiverMsgs.length > 0) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const waivers = Array.isArray(pkg.charter?.waivers) ? pkg.charter.waivers : [];
      const kept = waivers.filter((w) => !unusedWaiverMsgs.some((m) => m.includes(`gate ${w.gate} "${w.match}"`)));
      if (kept.length !== waivers.length) {
        pkg.charter.waivers = kept;
        fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
        applied.push(`Pruned ${waivers.length - kept.length} unused waiver(s) from package.json`);
      }
    }
  }

  // 3. Sync .env.example and deploy/env.example keys from shell/env.js ENV_KEYS.
  const envJsPath = path.join(root, "shell", "env.js");
  if (fs.existsSync(envJsPath)) {
    const expectedKeys = parseEnvKeysFromSource(fs.readFileSync(envJsPath, "utf8"));
    if (expectedKeys) {
      for (const relEnv of [".env.example", "deploy/env.example"]) {
        const full = path.join(root, relEnv);
        if (!fs.existsSync(full)) continue;
        const before = fs.readFileSync(full, "utf8");
        const after = syncEnvExampleContent(before, expectedKeys);
        if (before !== after) {
          fs.writeFileSync(full, after);
          applied.push(`Synced ${relEnv} keys from shell/env.js ENV_KEYS`);
        }
      }
    }
  }

  // 4. Regenerate shell/wiring.gen.js (and apply any deterministic schema version bump).
  const genRes = generateAll(root);
  if (genRes.changed || genRes.bumps.length > 0) {
    applied.push("Regenerated shell/wiring.gen.js");
  }

  return applied;
}

export async function runCheck(
  root = process.cwd(),
  { today = new Date().toISOString().slice(0, 10), vmGlobals, advisoryDates = {} } = {},
) {
  assertDiagnosticCompleteness();

  const rawErrors = [];
  const emptyFixtures = [];
  const unusedFiles = [];
  const todoFiles = [];
  const vmAdvisories = [];
  const exploreAdvisories = [];
  let splitCandidates = [];
  let hasGate1Error = false;
  const fail = (gate, msg, code = inferCode(gate, msg)) => {
    if (gate === 1) hasGate1Error = true;
    rawErrors.push({ gate, msg, code });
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
    for (const c of explored.crashes) fail(2, c, "G2_CORE_CRASH");
    for (const s of explored.invalidEffectShapes ?? []) fail(2, s, "G2_EFFECT_SHAPE");
    for (const p of explored.payloadErrors ?? []) fail(2, p, "G2_EFFECT_PAYLOAD");
    for (const d of explored.degradationErrors ?? []) fail(2, d, "G2_DEGRADATION_CONTRACT");
    if (explored.undeclaredEffects.length > 0) {
      fail(2, `Undeclared effects: ${explored.undeclaredEffects.join(", ")} (declare in that unit's contract.json "effects" or remove from core.js)`, "G2_UNDECLARED_EFFECT");
    }
    if (explored.unreachableEffects.length > 0) {
      fail(2, `Unreachable effects: ${explored.unreachableEffects.join(", ")} (emit in core.js, narrow contract.json "in" enums, or remove from contract.json "effects")`, "G2_UNREACHABLE_EFFECT");
    }
    if (explored.unreachableStatuses.length > 0) {
      fail(2, `Unreachable out.status: ${explored.unreachableStatuses.join(", ")} (return in core.js or remove from contract.json "out.status.enum")`, "G2_UNREACHABLE_STATUS");
    }
    if ((explored.unreadDeps ?? []).length > 0) {
      fail(2, `Unread deps: ${explored.unreadDeps.join(", ")} (read boolean context.available.<dep> in core.js or prune via --fix)`, "G2_UNREAD_DEP");
    }
  }

  const activeWaivers = resolveWaivers(charter.waivers, today, fail);
  const remainingErrors = [];
  for (const err of rawErrors) {
    const hit = activeWaivers.find((w) => w.gate === err.gate && err.msg.includes(w.match));
    if (hit) hit.used = true;
    else remainingErrors.push(err);
  }

  const { advisories, advisoryItems, promotedErrors } = collectAdvisories(ctx, {
    activeWaivers,
    splitCandidates,
    today,
    advisoryDates,
  });
  for (const p of promotedErrors) {
    remainingErrors.push({ gate: 2, msg: p.message, code: p.code });
  }

  const diagnostics = [
    ...remainingErrors.map((e) => createDiagnostic(e.code, { gate: e.gate, severity: "error", message: e.msg })),
    ...advisoryItems.map((a) => createDiagnostic(a.code, { severity: "advisory", message: a.message, since: a.since ?? null })),
  ];

  const groupedErrors = [1, 2, 3, 4]
    .map((g) => ({
      gate: g,
      title: STAGE_TITLES[g],
      items: remainingErrors.filter((e) => e.gate === g).map((e) => e.msg),
    }))
    .filter((s) => s.items.length > 0);

  return {
    ok: remainingErrors.length === 0,
    errors: remainingErrors.map((e) => e.msg),
    groupedErrors,
    advisories,
    diagnostics,
    unitCount: units.length,
  };
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log("Usage: node scripts/check.js [--no-interactive] [--json] [--fix]");
    process.exit(0);
  }

  const today = new Date().toISOString().slice(0, 10);
  const wantJson = args.includes("--json");
  const wantFix = args.includes("--fix");
  let res = await runCheck(process.cwd(), { today });
  let appliedFixes = [];

  if (wantFix) {
    appliedFixes = applySafeFixes(process.cwd(), res);
    if (appliedFixes.length > 0) {
      res = await runCheck(process.cwd(), { today });
    }
  }

  if (wantJson) {
    console.log(JSON.stringify({ ...res, appliedFixes }, null, 2));
    if (!res.ok) process.exit(1);
    process.exit(0);
  }

  if (appliedFixes.length > 0) {
    console.log("Applied deterministic fixes:");
    for (const f of appliedFixes) console.log(`  - ${f}`);
    console.log("");
  }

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
