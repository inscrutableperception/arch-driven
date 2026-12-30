import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isValidIsoDate } from "../contract.js";
import { ADVISORY_MAX_DAYS, daysBetweenIso } from "../diagnostics.js";
import { listUnitDirs, readBaselineUnits, schemaHashOf } from "../gen.js";
import { countCodeBranches, countCodeLines, tokenize } from "../tokenize.js";

const MAX_DEPS = 4;
const MAX_EFFECTS = 6;
const MAX_SHELL_LINES = 200;
const MAX_SHELL_BRANCHES = 20;
const MAX_ENV_VARS = 7;
const MAX_HARNESS_FILE_LINES = 650;
const SHELL_WATCH_FILES = ["shell/server.js", "shell/effects.js"];
const VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function countRegisteredEnvVars(envPath) {
  const tokens = tokenize(fs.readFileSync(envPath, "utf8"));
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].kind === "ident" && tokens[i].value === "ENV_KEYS") {
      let j = i + 1;
      while (j < tokens.length && tokens[j].value !== "[" && tokens[j].value !== ";") j++;
      if (tokens[j]?.value === "[") {
        const names = new Set();
        for (let k = j + 1; k < tokens.length && tokens[k].value !== "]"; k++) {
          if (tokens[k].kind === "string") names.add(tokens[k].value);
        }
        return names.size;
      }
    }
  }
  const reads = new Set();
  for (let i = 0; i < tokens.length - 2; i++) {
    const isEnvObj =
      (tokens[i].kind === "ident" && tokens[i].value === "rawEnv") ||
      (tokens[i].kind === "ident" && tokens[i].value === "process" && tokens[i + 1]?.value === "." && tokens[i + 2]?.value === "env");
    if (isEnvObj && tokens[i].value === "rawEnv" && tokens[i + 1]?.value === "." && tokens[i + 2]?.kind === "ident") {
      reads.add(tokens[i + 2].value);
    } else if (isEnvObj && tokens[i].value === "process" && tokens[i + 3]?.value === "." && tokens[i + 4]?.kind === "ident") {
      reads.add(tokens[i + 4].value);
    }
  }
  return reads.size;
}

function formatDeprecationSuffix(dep) {
  return dep.replacement ? ` (replace with ${dep.replacement})` : "";
}

function getHistoricalFixtures(unitDir, currentVersion) {
  const fxDir = path.join(unitDir, "fixtures");
  if (!fs.existsSync(fxDir)) return [];
  const matches = [];
  for (const name of fs.readdirSync(fxDir).sort()) {
    if (!name.endsWith(".json")) continue;
    try {
      const fx = JSON.parse(fs.readFileSync(path.join(fxDir, name), "utf8"));
      if (Number.isInteger(fx.schemaVersion) && fx.schemaVersion < currentVersion && fx.event !== undefined) {
        matches.push({ name, fx });
      }
    } catch {
      // Invalid fixture JSON is reported by Gate 2.
    }
  }
  return matches;
}

function validateGlobalLists(charter, fail) {
  for (const key of ["pureGlobals", "forbiddenGlobals"]) {
    const val = charter?.[key];
    if (val === undefined) continue;
    if (!Array.isArray(val) || !val.every((item) => typeof item === "string" && VALID_IDENT_RE.test(item))) {
      fail(2, `package.json charter.${key} must be an array of valid JS identifier strings`, "G2_CONTRACT_SCHEMA");
    }
  }
}

export async function runGate5Evolution(ctx, today = new Date().toISOString().slice(0, 10)) {
  const { root, charter = {}, fail } = ctx;
  validateGlobalLists(charter, fail);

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
        fail(2, `${doc.id}: deprecated.date must be a valid YYYY-MM-DD date (got "${date}")`, "G2_CONTRACT_SCHEMA");
      } else if (disableDate !== undefined && !isValidIsoDate(disableDate)) {
        fail(2, `${doc.id}: deprecated.disableDate must be a valid YYYY-MM-DD date (got "${disableDate}")`, "G2_CONTRACT_SCHEMA");
      } else if (disableDate !== undefined && disableDate < date) {
        fail(2, `${doc.id}: deprecated.disableDate (${disableDate}) cannot precede deprecated.date (${date})`, "G2_CONTRACT_SCHEMA");
      } else if (disableDate !== undefined && today >= disableDate) {
        fail(2, `Disabled cell: ${doc.id} (disabled ${disableDate}) — ${reason}${formatDeprecationSuffix(doc.deprecated)}`, "G2_DISABLED_CELL");
      }
    }

    if (prev?.schemaHash && prev.version === doc.version && prev.schemaHash !== nextHash) {
      fail(
        2,
        `${doc.id}: in/out schema changed at v${doc.version} — run node scripts/gen.js to auto-bump to v${prev.version + 1} and add upcast in kernel/upcast.js`,
        "G2_SCHEMA_DRIFT",
      );
    }

    if (Number.isInteger(doc.version) && doc.version > 1) {
      if (!upcastLoaded) {
        upcastLoaded = true;
        if (fs.existsSync(upcastPath)) {
          const stat = fs.statSync(upcastPath);
          const mod = await import(`${pathToFileURL(upcastPath).href}?m=${stat.mtimeMs}-${stat.size}`);
          if (typeof mod.upcast === "function") upcastMod = mod;
        }
      }
      if (!upcastMod) {
        fail(2, `${doc.id}: version ${doc.version} requires kernel/upcast.js exporting upcast(unitId, fromVersion, event)`, "G2_UPCAST_REQUIRED");
        continue;
      }

      const historical = getHistoricalFixtures(unitDir, doc.version);
      if (historical.length > 0) {
        for (const { name, fx } of historical) {
          let out;
          try {
            out =
              typeof upcastMod.upcastTo === "function"
                ? upcastMod.upcastTo(doc.id, fx.schemaVersion, doc.version, fx.event)
                : upcastMod.upcast(doc.id, fx.schemaVersion, fx.event);
          } catch (e) {
            fail(2, `${doc.id}: upcast from v${fx.schemaVersion} (${name}) threw -> ${e.message}`, "G2_UPCAST_REQUIRED");
            continue;
          }
          if (!out || typeof out !== "object" || Array.isArray(out)) {
            fail(2, `${doc.id}: upcast from v${fx.schemaVersion} (${name}) must return a plain event object`, "G2_UPCAST_REQUIRED");
          }
        }
      } else {
        for (let v = 1; v < doc.version; v++) {
          let out;
          try {
            out =
              typeof upcastMod.upcastTo === "function"
                ? upcastMod.upcastTo(doc.id, v, doc.version, { type: "ping" })
                : upcastMod.upcast(doc.id, v, { type: "ping" });
          } catch (e) {
            fail(2, `${doc.id}: upcast from v${v} threw -> ${e.message}`, "G2_UPCAST_REQUIRED");
            continue;
          }
          if (!out || typeof out !== "object" || Array.isArray(out)) {
            fail(2, `${doc.id}: upcast from v${v} must return a plain event object`, "G2_UPCAST_REQUIRED");
          }
        }
      }
    }
  }
}

export function resolveWaivers(rawWaivers, today, fail) {
  if (rawWaivers === undefined) return [];
  if (!Array.isArray(rawWaivers)) {
    fail(2, "package.json charter.waivers must be an array", "G2_WAIVER_INVALID");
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
      fail(2, `${label}: requires { gate: 1..4, match: string, reason: string, expires: "YYYY-MM-DD" }`, "G2_WAIVER_INVALID");
      return;
    }
    if (today > w.expires) {
      fail(2, `Expired waiver (${w.expires}): gate ${w.gate} "${w.match}" (${w.reason})`, "G2_WAIVER_INVALID");
      return;
    }
    active.push({ ...w, used: false });
  });
  return active;
}

export function collectAdvisories(
  ctx,
  { activeWaivers, splitCandidates, today = new Date().toISOString().slice(0, 10), advisoryDates = {} },
) {
  const {
    root, cellsDir, cells, imported, emptyFixtures, unusedFiles, todoFiles,
    vmAdvisories = [], exploreAdvisories = [], rel, readJson, charter = {}, walkJs,
  } = ctx;
  const items = []; // { code, message, since? }
  const seenDates = { ...(charter.advisorySeen ?? {}), ...advisoryDates };
  const pushAdv = (code, message, explicitSince = null) => {
    const matchedDate = explicitSince ??
      Object.entries(seenDates).find(([key]) => message.includes(key))?.[1] ??
      null;
    items.push({ code, message, ...(matchedDate ? { since: matchedDate } : {}) });
  };

  for (const w of activeWaivers) {
    const tag = w.used ? "Active waiver" : "Unused waiver (remove)";
    pushAdv(
      w.used ? "ADV_WAIVER_ACTIVE" : "ADV_WAIVER_UNUSED",
      `${tag} (expires ${w.expires}): gate ${w.gate} "${w.match}" — ${w.reason}`,
    );
  }
  for (const msg of vmAdvisories) pushAdv("ADV_VM_GLOBAL", msg);
  for (const msg of exploreAdvisories) {
    pushAdv(msg.startsWith("Exploration truncated:") ? "ADV_EXPLORE_TRUNCATED" : "ADV_SPLIT_CANDIDATE", msg);
  }

  const envPath = path.join(root, "shell", "env.js");
  if (fs.existsSync(envPath)) {
    const envCount = countRegisteredEnvVars(envPath);
    if (envCount > MAX_ENV_VARS) {
      pushAdv(
        "ADV_ENV_CAP",
        `Too many env vars: shell/env.js registers ${envCount} entries (recommended <= ${MAX_ENV_VARS}; keep only secrets or per-host/deployment settings)`,
      );
    }
  }

  for (const relFile of SHELL_WATCH_FILES) {
    const full = path.join(root, relFile);
    if (!fs.existsSync(full)) continue;
    const raw = fs.readFileSync(full, "utf8");
    const lineCount = countCodeLines(raw);
    const branchCount = countCodeBranches(raw);
    if (lineCount > MAX_SHELL_LINES) {
      pushAdv("ADV_SHELL_COMPLEXITY", `Large shell file: ${relFile} has ${lineCount} code lines (recommended <= ${MAX_SHELL_LINES}; move pure logic into cells/)`);
    }
    if (branchCount > MAX_SHELL_BRANCHES) {
      pushAdv("ADV_SHELL_COMPLEXITY", `High shell branching: ${relFile} has ${branchCount} branches (recommended <= ${MAX_SHELL_BRANCHES}; move decisions into cells/ or adapters/)`);
    }
  }

  // Harness complexity budget advisory (prevents scripts/ from becoming self-inflicted interest).
  if (walkJs) {
    for (const f of walkJs(path.join(root, "scripts"))) {
      if (f.endsWith(".test.js")) continue;
      const lines = countCodeLines(fs.readFileSync(f, "utf8"));
      if (lines > MAX_HARNESS_FILE_LINES) {
        pushAdv("ADV_HARNESS_SIZE", `Large harness file: ${rel(f)} has ${lines} code lines (budget <= ${MAX_HARNESS_FILE_LINES})`);
      }
    }
  }

  for (const unitDir of listUnitDirs(root)) {
    const contractPath = path.join(unitDir, "contract.json");
    if (!fs.existsSync(contractPath)) continue;
    const doc = readJson(contractPath);
    const label = rel(unitDir);
    const depsCount = (doc.deps ?? []).length;
    const effectsCount = (doc.effects ?? []).length;
    if (depsCount > MAX_DEPS) {
      pushAdv("ADV_CONTRACT_CAP", `High deps count: ${label} declares ${depsCount} deps (recommended <= ${MAX_DEPS})`);
    }
    if (effectsCount > MAX_EFFECTS) {
      pushAdv("ADV_CONTRACT_CAP", `High effects count: ${label} declares ${effectsCount} effects (recommended <= ${MAX_EFFECTS})`);
    }
    if (Number.isInteger(doc.version) && doc.version > 1 && getHistoricalFixtures(unitDir, doc.version).length === 0) {
      pushAdv("ADV_MISSING_HIST_FIXTURE", `Missing historical fixture: ${label} is at v${doc.version} without any fixture carrying schemaVersion < ${doc.version}`);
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
      pushAdv(
        "ADV_DEPRECATED_CELL",
        `Deprecated cell: ${doc.id} (since ${dep.date}${until}) — ${dep.reason}${formatDeprecationSuffix(dep)}`,
        dep.date,
      );
    }
  }

  for (const candidate of splitCandidates) pushAdv("ADV_SPLIT_CANDIDATE", candidate);
  if (emptyFixtures.length > 0) {
    pushAdv("ADV_EMPTY_FIXTURES", `Empty fixtures: ${emptyFixtures.join(", ")} (optional: save { state, event, context, expect } snapshots from shell/)`);
  }
  const unwired = cells.filter((name) => !imported.has(path.join(cellsDir, name, "core.js")));
  if (unwired.length > 0) {
    pushAdv("ADV_UNWIRED_CELL", `Unwired cells: ${unwired.join(", ")} (import in shell/server.js when ready)`);
  }
  if (unusedFiles.length > 0) {
    pushAdv("ADV_UNUSED_KERNEL_FILE", `Unused files: ${unusedFiles.join(", ")} (import or delete)`);
  }
  if (todoFiles.length > 0) {
    pushAdv("ADV_STARTER_TODO", `Starter TODOs: ${todoFiles.join(", ")} (remove line 1 once step() matches contract.json)`);
  }

  // Promote expired advisories (aged > ADVISORY_MAX_DAYS without active waiver) to blocking errors.
  const promoted = [];
  const activeAdvisories = [];
  for (const item of items) {
    if (item.since && isValidIsoDate(item.since) && daysBetweenIso(item.since, today) > ADVISORY_MAX_DAYS) {
      const waived = activeWaivers.some((w) => item.message.includes(w.match));
      if (!waived) {
        promoted.push({
          code: "G2_ADVISORY_EXPIRED",
          message: `Expired advisory (since ${item.since}, > ${ADVISORY_MAX_DAYS}d): ${item.message}`,
        });
        continue;
      }
    }
    activeAdvisories.push(item);
  }

  return {
    advisories: activeAdvisories.map((i) => i.message),
    advisoryItems: activeAdvisories,
    promotedErrors: promoted,
  };
}
