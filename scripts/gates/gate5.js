import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { listUnitDirs, readBaselineUnits, schemaHashOf } from "../gen.js";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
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

function isValidIsoDate(str) {
  if (typeof str !== "string" || !ISO_DATE_RE.test(str)) return false;
  const parsed = new Date(`${str}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === str;
}

export async function runGate5Evolution(ctx) {
  const { root, fail } = ctx;
  const prevUnits = readBaselineUnits(root);
  const upcastPath = path.join(root, "kernel", "upcast.js");
  let upcastFn = null;
  let upcastLoaded = false;

  for (const unitDir of listUnitDirs(root)) {
    const cp = path.join(unitDir, "contract.json");
    if (!fs.existsSync(cp)) continue;
    const doc = JSON.parse(fs.readFileSync(cp, "utf8"));
    const prev = prevUnits[doc.id];
    const nextHash = schemaHashOf(doc);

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
          if (typeof mod.upcast === "function") upcastFn = mod.upcast;
        }
      }
      if (!upcastFn) {
        fail(2, `${doc.id}: version ${doc.version} requires kernel/upcast.js exporting upcast(unitId, fromVersion, event)`);
        continue;
      }
      for (let v = 1; v < doc.version; v++) {
        let out;
        try {
          out = upcastFn(doc.id, v, { type: "ping" });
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

export function collectAdvisories(ctx, { activeWaivers, splitCandidates }) {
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
