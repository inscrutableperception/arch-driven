import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isValidIsoDate } from "../contract.js";
import { listUnitDirs, readBaselineUnits, schemaHashOf } from "../gen.js";

const MAX_DEPS = 4;
const MAX_EFFECTS = 6;
const MAX_SHELL_LINES = 200;
const MAX_SHELL_BRANCHES = 20;
const SHELL_WATCH_FILES = ["shell/server.js", "shell/effects.js"];

function countBranches(code) {
  const withoutStrings = code.replace(/(["'`])(?:\\.|(?!\1)[\s\S])*\1/g, '""');
  const matches = withoutStrings.match(/\b(?:if|else\s+if|for|while|case|catch)\b|\?\?|\?(?![.:])|&&|\|\|/g);
  return matches ? matches.length : 0;
}

function formatDeprecationSuffix(dep) {
  return dep.replacement ? ` (replace with ${dep.replacement})` : "";
}

function hasHistoricalFixture(unitDir, currentVersion) {
  const fxDir = path.join(unitDir, "fixtures");
  if (!fs.existsSync(fxDir)) return false;
  for (const name of fs.readdirSync(fxDir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const fx = JSON.parse(fs.readFileSync(path.join(fxDir, name), "utf8"));
      if (Number.isInteger(fx.schemaVersion) && fx.schemaVersion < currentVersion) return true;
    } catch {
      // Invalid fixture JSON is reported by Gate 2.
    }
  }
  return false;
}

export async function runGate5Evolution(ctx, today = new Date().toISOString().slice(0, 10)) {
  const { root, fail } = ctx;
  const prevUnits = readBaselineUnits(root);
  const upcastPath = path.join(root, "kernel", "upcast.js");
  let upcastMod = null;
  let upcastLoaded = false;

  for (const unitDir of listUnitDirs(root)) {
    const cp = path.join(unitDir, "contract.json");
    if (!fs.existsSync(cp)) continue;
    const doc = JSON.parse(fs.readFileSync(cp, "utf8"));
    const prev = prevUnits[doc.id];
    const nextHash = schemaHashOf(doc);

    if (doc.deprecated && typeof doc.deprecated === "object") {
      const { date, disableDate, reason } = doc.deprecated;
      if (!isValidIsoDate(date)) {
        fail(2, `${doc.id}: deprecated.date must be a valid YYYY-MM-DD date (got "${date}")`);
      } else if (disableDate !== undefined && !isValidIsoDate(disableDate)) {
        fail(2, `${doc.id}: deprecated.disableDate must be a valid YYYY-MM-DD date (got "${disableDate}")`);
      } else if (disableDate !== undefined && disableDate < date) {
        fail(2, `${doc.id}: deprecated.disableDate (${disableDate}) cannot precede deprecated.date (${date})`);
      } else if (disableDate !== undefined && today >= disableDate) {
        fail(2, `Disabled cell: ${doc.id} (disabled ${disableDate}) — ${reason}${formatDeprecationSuffix(doc.deprecated)}`);
      }
    }

    if (prev?.schemaHash && prev.version === doc.version && prev.schemaHash !== nextHash) {
      fail(
        2,
        `${doc.id}: in/out schema changed at v${doc.version} — run node scripts/gen.js to auto-bump to v${prev.version + 1} and add upcast in kernel/upcast.js`,
      );
    }

    if (Number.isInteger(doc.version) && doc.version > 1) {
      if (!upcastLoaded) {
        upcastLoaded = true;
        if (fs.existsSync(upcastPath)) {
          const mod = await import(pathToFileURL(upcastPath).href);
          if (typeof mod.upcast === "function") upcastMod = mod;
        }
      }
      if (!upcastMod) {
        fail(2, `${doc.id}: version ${doc.version} requires kernel/upcast.js exporting upcast(unitId, fromVersion, event)`);
        continue;
      }
      for (let v = 1; v < doc.version; v++) {
        let out;
        try {
          out =
            typeof upcastMod.upcastTo === "function"
              ? upcastMod.upcastTo(doc.id, v, doc.version, { type: "ping" })
              : upcastMod.upcast(doc.id, v, { type: "ping" });
        } catch (e) {
          fail(2, `${doc.id}: upcast from v${v} threw -> ${e.message}`);
          continue;
        }
        if (!out || typeof out !== "object" || Array.isArray(out)) {
          fail(2, `${doc.id}: upcast from v${v} must return a plain event object`);
        }
      }
    }
  }
}

export function resolveWaivers(rawWaivers, today, fail) {
  if (rawWaivers === undefined) return [];
  if (!Array.isArray(rawWaivers)) {
    fail(2, "package.json charter.waivers must be an array");
    return [];
  }

  const active = [];
  rawWaivers.forEach((w, idx) => {
    const label = `charter.waivers[${idx}]`;
    const validGate = Number.isInteger(w?.gate) && w.gate >= 1 && w.gate <= 4;
    const validMatch = typeof w?.match === "string" && w.match.trim().length > 0;
    const validReason = typeof w?.reason === "string" && w.reason.trim().length > 0;
    const validExpires = isValidIsoDate(w?.expires);

    if (!w || typeof w !== "object" || !validGate || !validMatch || !validReason || !validExpires) {
      fail(2, `${label}: requires { gate: 1..4, match: string, reason: string, expires: "YYYY-MM-DD" }`);
      return;
    }
    if (today > w.expires) {
      fail(2, `Expired waiver (${w.expires}): gate ${w.gate} "${w.match}" (${w.reason})`);
      return;
    }
    active.push({ ...w, used: false });
  });
  return active;
}

export function collectAdvisories(ctx, { activeWaivers, splitCandidates, today = new Date().toISOString().slice(0, 10) }) {
  const { root, cellsDir, cells, imported, emptyFixtures, unusedFiles, todoFiles, strip, rel, readJson } = ctx;
  const advisories = [];

  for (const w of activeWaivers) {
    const tag = w.used ? "Active waiver" : "Unused waiver (remove)";
    advisories.push(`${tag} (expires ${w.expires}): gate ${w.gate} "${w.match}" — ${w.reason}`);
  }

  for (const relFile of SHELL_WATCH_FILES) {
    const full = path.join(root, relFile);
    if (!fs.existsSync(full)) continue;
    const cleaned = strip(fs.readFileSync(full, "utf8"));
    const lineCount = cleaned.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
    const branchCount = countBranches(cleaned);
    if (lineCount > MAX_SHELL_LINES) {
      advisories.push(
        `Large shell file: ${relFile} has ${lineCount} code lines (recommended <= ${MAX_SHELL_LINES}; move pure logic into cells/)`,
      );
    }
    if (branchCount > MAX_SHELL_BRANCHES) {
      advisories.push(
        `High shell branching: ${relFile} has ${branchCount} branches (recommended <= ${MAX_SHELL_BRANCHES}; move decisions into cells/ or adapters/)`,
      );
    }
  }

  for (const unitDir of listUnitDirs(root)) {
    const contractPath = path.join(unitDir, "contract.json");
    if (!fs.existsSync(contractPath)) continue;
    const doc = readJson(contractPath);
    const label = unitDir === root ? (doc.id ?? "root") : rel(unitDir);
    const depsCount = (doc.deps ?? []).length;
    const effectsCount = (doc.effects ?? []).length;
    if (depsCount > MAX_DEPS) {
      advisories.push(`High deps count: ${label} declares ${depsCount} deps (recommended <= ${MAX_DEPS})`);
    }
    if (effectsCount > MAX_EFFECTS) {
      advisories.push(`High effects count: ${label} declares ${effectsCount} effects (recommended <= ${MAX_EFFECTS})`);
    }
    if (Number.isInteger(doc.version) && doc.version > 1 && !hasHistoricalFixture(unitDir, doc.version)) {
      advisories.push(
        `Missing historical fixture: ${label} is at v${doc.version} without any fixture carrying schemaVersion < ${doc.version}`,
      );
    }
    const dep = doc.deprecated;
    if (
      dep &&
      typeof dep === "object" &&
      isValidIsoDate(dep.date) &&
      today >= dep.date &&
      (dep.disableDate === undefined || (isValidIsoDate(dep.disableDate) && today < dep.disableDate))
    ) {
      const until = dep.disableDate ? `, disables ${dep.disableDate}` : "";
      advisories.push(
        `Deprecated cell: ${doc.id} (since ${dep.date}${until}) — ${dep.reason}${formatDeprecationSuffix(dep)}`,
      );
    }
  }

  for (const candidate of splitCandidates) advisories.push(candidate);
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

  return advisories;
}
