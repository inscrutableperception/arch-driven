import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalJson } from "../../kernel/validate.js";
import { isValidIsoDate } from "../contract.js";
import { ADVISORY_MAX_DAYS, daysBetweenIso } from "../diagnostics.js";
import { listUnitDirs, readBaselineUnits, schemaHashOf } from "../gen.js";
import { countCodeBranches, countCodeLines, tokenize } from "../tokenize.js";

const MAX_DEPS = 4;
const MAX_EFFECTS = 6;
const MAX_CELL_LINES = 150;
const MAX_CELL_BRANCHES = 20;
const MAX_SHELL_LINES = 200;
const MAX_SHELL_BRANCHES = 20;
const MAX_SHELL_MODULE_LINES = 350;
const MAX_SHELL_MODULE_BRANCHES = 45;
const MAX_ENV_VARS = 7;
const MAX_HARNESS_FILE_LINES = 650;
const MAX_WAIVER_DAYS = 180;
const SHELL_STRICT_FILES = new Set(["shell/server.js", "shell/effects.js"]);
const VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function resolveDiffBaseline(root, baseRef) {
  if (!baseRef || baseRef === "HEAD") return "HEAD";
  try {
    const out = execFileSync("git", ["merge-base", baseRef, "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (out) return out;
  } catch {
    // Fallback for detached/single-parent refs (e.g. push before-SHA).
  }
  try {
    const out = execFileSync("git", ["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (out) return out;
  } catch {
    // Invalid explicit ref handled below.
  }
  throw new Error(`Cannot resolve --base ref "${baseRef}" against HEAD`);
}

function gitShowAtRef(root, ref, relPath) {
  try {
    return execFileSync("git", ["show", `${ref}:${relPath}`], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

function diffSchemaLoosening(prevSchema, nextSchema, where, findings) {
  if (!prevSchema || typeof prevSchema !== "object") return;
  if (!nextSchema || typeof nextSchema !== "object") {
    findings.push(`${where}: schema removed or replaced with non-object`);
    return;
  }

  if (prevSchema.type !== undefined && nextSchema.type === undefined) {
    findings.push(`${where}: removed type constraint "${prevSchema.type}"`);
  } else if (prevSchema.type === "integer" && nextSchema.type === "number") {
    findings.push(`${where}: loosened type constraint from "integer" to "number"`);
  }
  if ("const" in prevSchema && (!("const" in nextSchema) || nextSchema.const !== prevSchema.const)) {
    findings.push(`${where}: changed/removed const constraint (${JSON.stringify(prevSchema.const)})`);
  }
  if (prevSchema.additionalProperties === false && nextSchema.additionalProperties !== false) {
    findings.push(`${where}: loosened additionalProperties: false`);
  } else if (prevSchema.additionalProperties && typeof prevSchema.additionalProperties === "object" &&
      (nextSchema.additionalProperties === true || nextSchema.additionalProperties === undefined)) {
    findings.push(`${where}: loosened additionalProperties schema to unrestricted`);
  }
  if (prevSchema.uniqueItems === true && nextSchema.uniqueItems !== true) {
    findings.push(`${where}: removed uniqueItems: true`);
  }
  if (prevSchema.pattern !== undefined && nextSchema.pattern === undefined) {
    findings.push(`${where}: removed pattern constraint`);
  } else if (prevSchema.pattern !== undefined && nextSchema.pattern !== prevSchema.pattern) {
    findings.push(`${where}: changed pattern constraint (${prevSchema.pattern} → ${nextSchema.pattern})`);
  }

  for (const key of ["minLength", "minItems", "minimum"]) {
    if (typeof prevSchema[key] === "number") {
      if (typeof nextSchema[key] !== "number" || nextSchema[key] < prevSchema[key]) {
        findings.push(`${where}: lowered/removed ${key} (${prevSchema[key]} → ${nextSchema[key] ?? "none"})`);
      }
    }
  }
  for (const key of ["maxLength", "maxItems", "maximum"]) {
    if (typeof prevSchema[key] === "number") {
      if (typeof nextSchema[key] !== "number" || nextSchema[key] > prevSchema[key]) {
        findings.push(`${where}: raised/removed ${key} (${prevSchema[key]} → ${nextSchema[key] ?? "none"})`);
      }
    }
  }

  if (Array.isArray(prevSchema.required)) {
    const nextReq = new Set(Array.isArray(nextSchema.required) ? nextSchema.required : []);
    for (const reqKey of prevSchema.required) {
      if (!nextReq.has(reqKey)) {
        findings.push(`${where}: removed required property "${reqKey}"`);
      }
    }
  }

  if (Array.isArray(prevSchema.enum)) {
    if (!Array.isArray(nextSchema.enum)) {
      findings.push(`${where}: removed enum constraint`);
    } else {
      const prevSet = new Set(prevSchema.enum.map((v) => canonicalJson(v)));
      const added = nextSchema.enum.filter((v) => !prevSet.has(canonicalJson(v)));
      if (added.length > 0) {
        findings.push(`${where}: widened enum with ${added.map((v) => JSON.stringify(v)).join(", ")}`);
      }
    }
  }

  for (const unionKey of ["oneOf", "anyOf"]) {
    if (Array.isArray(prevSchema[unionKey])) {
      if (!Array.isArray(nextSchema[unionKey]) || nextSchema[unionKey].length > prevSchema[unionKey].length) {
        findings.push(`${where}: widened/removed ${unionKey} constraint`);
      } else if (nextSchema[unionKey].length === prevSchema[unionKey].length) {
        for (let i = 0; i < prevSchema[unionKey].length; i++) {
          diffSchemaLoosening(prevSchema[unionKey][i], nextSchema[unionKey][i], `${where}.${unionKey}[${i}]`, findings);
        }
      }
    }
  }

  if (prevSchema.properties && typeof prevSchema.properties === "object") {
    const nextProps = nextSchema.properties && typeof nextSchema.properties === "object" ? nextSchema.properties : {};
    for (const [propKey, prevSub] of Object.entries(prevSchema.properties)) {
      if (Object.hasOwn(nextProps, propKey)) {
        diffSchemaLoosening(prevSub, nextProps[propKey], `${where}.properties.${propKey}`, findings);
      } else {
        findings.push(`${where}.properties.${propKey}: removed property definition`);
      }
    }
  }
  if (prevSchema.items && typeof prevSchema.items === "object") {
    if (!nextSchema.items || typeof nextSchema.items !== "object") {
      findings.push(`${where}.items: removed items schema`);
    } else {
      diffSchemaLoosening(prevSchema.items, nextSchema.items, `${where}.items`, findings);
    }
  }
}

export function detectContractLoosening(prevDoc, nextDoc, label = nextDoc?.id ?? "cell") {
  const findings = [];
  if (!prevDoc || typeof prevDoc !== "object" || !nextDoc || typeof nextDoc !== "object") {
    return findings;
  }

  diffSchemaLoosening(prevDoc.in, nextDoc.in, `${label}.in`, findings);
  diffSchemaLoosening(prevDoc.out, nextDoc.out, `${label}.out`, findings);

  if (prevDoc.effectSchemas && typeof prevDoc.effectSchemas === "object") {
    const nextEs = nextDoc.effectSchemas && typeof nextDoc.effectSchemas === "object" ? nextDoc.effectSchemas : {};
    for (const [efName, prevSub] of Object.entries(prevDoc.effectSchemas)) {
      if (!Object.hasOwn(nextEs, efName)) {
        findings.push(`${label}.effectSchemas.${efName}: dropped effect payload schema`);
      } else {
        diffSchemaLoosening(prevSub, nextEs[efName], `${label}.effectSchemas.${efName}`, findings);
      }
    }
  }

  if (prevDoc.degradedWhenAbsent && typeof prevDoc.degradedWhenAbsent === "object") {
    const nextDeg = nextDoc.degradedWhenAbsent && typeof nextDoc.degradedWhenAbsent === "object" ? nextDoc.degradedWhenAbsent : {};
    for (const [depId, prevStatus] of Object.entries(prevDoc.degradedWhenAbsent)) {
      if (!Object.hasOwn(nextDeg, depId)) {
        findings.push(`${label}.degradedWhenAbsent.${depId}: dropped degradation requirement`);
      } else if (nextDeg[depId] !== prevStatus) {
        findings.push(`${label}.degradedWhenAbsent.${depId}: changed degradation status (${prevStatus} → ${nextDeg[depId]})`);
      }
    }
  }

  return findings;
}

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

const VALID_UNIT_ID_RE = /^[a-z][a-z0-9-]*$/;

function validateRetiredUnits(charter, unitDirs, fail) {
  const retired = charter?.retiredUnits;
  if (retired === undefined) return;
  if (!Array.isArray(retired) || !retired.every((id) => typeof id === "string" && VALID_UNIT_ID_RE.test(id))) {
    fail(2, "package.json charter.retiredUnits must be an array of valid cell ID strings", "G2_CONTRACT_SCHEMA");
    return;
  }
  const liveIds = new Set(unitDirs.map((d) => path.basename(d)));
  for (const id of retired) {
    if (liveIds.has(id)) {
      fail(2, `package.json charter.retiredUnits lists active cell "${id}" (delete cells/${id}/ before retiring it)`, "G2_CONTRACT_SCHEMA");
    }
  }
}

export async function runGate5Evolution(ctx, today = new Date().toISOString().slice(0, 10)) {
  const { root, charter = {}, fail, baseRef = "HEAD" } = ctx;
  const diffBaseline = resolveDiffBaseline(root, baseRef);
  const unitDirs = listUnitDirs(root);
  validateGlobalLists(charter, fail);
  validateRetiredUnits(charter, unitDirs, fail);

  const prevUnits = readBaselineUnits(root, diffBaseline);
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

    // Human-approval gate: detect contract loosening against baseline ref (merge-base when --base is passed) even after a version bump.
    const headContractRaw = gitShowAtRef(root, diffBaseline, `cells/${doc.id}/contract.json`);
    let headContract = null;
    if (headContractRaw) {
      try {
        headContract = JSON.parse(headContractRaw);
        const loosening = detectContractLoosening(headContract, doc, `cells/${doc.id}/contract.json`);
        for (const msg of loosening) {
          fail(
            5,
            `Contract loosening (human review required; cannot auto-clear via version bump or waiver): ${msg}`,
            "G5_CONTRACT_LOOSENING",
          );
        }
      } catch {
        // Ignore unparseable historical contract JSON.
      }
    }

    // Fixture-shift check: flag existing fixture expect edits paired with core.js changes at same version.
    if (headContract && headContract.version === doc.version) {
      const headCore = gitShowAtRef(root, diffBaseline, `cells/${doc.id}/core.js`);
      const corePath = path.join(unitDir, "core.js");
      const currCore = fs.existsSync(corePath) ? fs.readFileSync(corePath, "utf8") : null;
      if (headCore !== null && currCore !== null && headCore !== currCore) {
        const fxDir = path.join(unitDir, "fixtures");
        const currFxSet = new Set(fs.existsSync(fxDir) ? fs.readdirSync(fxDir).filter((n) => n.endsWith(".json")) : []);
        let baseFxNames = [];
        try {
          baseFxNames = execFileSync("git", ["ls-tree", "--name-only", diffBaseline, `cells/${doc.id}/fixtures/`], {
            cwd: root,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
          }).split(/\r?\n/).filter((p) => p.endsWith(".json")).map((p) => path.basename(p));
        } catch {
          baseFxNames = [];
        }
        for (const baseName of baseFxNames) {
          if (!currFxSet.has(baseName)) {
            fail(
              5,
              `Fixture deleted or renamed alongside core.js change at v${doc.version}: cells/${doc.id}/fixtures/${baseName} — review intentional removal`,
              "G5_FIXTURE_SHIFT",
            );
          }
        }
        if (fs.existsSync(fxDir)) {
          for (const fxName of [...currFxSet].sort()) {
            const headFxRaw = gitShowAtRef(root, diffBaseline, `cells/${doc.id}/fixtures/${fxName}`);
            if (!headFxRaw) continue;
            try {
              const prevFx = JSON.parse(headFxRaw);
              const currFx = JSON.parse(fs.readFileSync(path.join(fxDir, fxName), "utf8"));
              if (
                prevFx?.expect !== undefined &&
                currFx?.expect !== undefined &&
                canonicalJson(prevFx.expect) !== canonicalJson(currFx.expect)
              ) {
                fail(
                  5,
                  `Fixture expect shifted alongside core.js change at v${doc.version}: cells/${doc.id}/fixtures/${fxName} — fix root cause or review intentional bump`,
                  "G5_FIXTURE_SHIFT",
                );
              }
            } catch {
              // Invalid JSON reported by Gate 2.
            }
          }
        }
      }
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
    if (daysBetweenIso(today, w.expires) > MAX_WAIVER_DAYS) {
      fail(2, `${label}: waiver expiry (${w.expires}) exceeds max window of ${MAX_WAIVER_DAYS} days`, "G2_WAIVER_INVALID");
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

  const shellDir = path.join(root, "shell");
  if (fs.existsSync(shellDir) && walkJs) {
    for (const full of walkJs(shellDir)) {
      const relFile = rel(full);
      if (relFile === "shell/wiring.gen.js" || full.endsWith(".test.js")) continue;
      const raw = fs.readFileSync(full, "utf8");
      const lineCount = countCodeLines(raw);
      const branchCount = countCodeBranches(raw);
      const isStrict = SHELL_STRICT_FILES.has(relFile);
      const maxLines = isStrict ? MAX_SHELL_LINES : MAX_SHELL_MODULE_LINES;
      const maxBranches = isStrict ? MAX_SHELL_BRANCHES : MAX_SHELL_MODULE_BRANCHES;
      if (lineCount > maxLines) {
        pushAdv("ADV_SHELL_COMPLEXITY", `Large shell file: ${relFile} has ${lineCount} code lines (recommended <= ${maxLines}; move pure logic into cells/)`);
      }
      if (branchCount > maxBranches) {
        pushAdv("ADV_SHELL_COMPLEXITY", `High shell branching: ${relFile} has ${branchCount} branches (recommended <= ${maxBranches}; move decisions into cells/ or adapters/)`);
      }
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
    const corePath = path.join(unitDir, "core.js");
    if (fs.existsSync(corePath)) {
      const coreRaw = fs.readFileSync(corePath, "utf8");
      const coreLines = countCodeLines(coreRaw);
      const coreBranches = countCodeBranches(coreRaw);
      if (coreLines > MAX_CELL_LINES) {
        pushAdv("ADV_CELL_COMPLEXITY", `Large cell core: ${label}/core.js has ${coreLines} code lines (recommended <= ${MAX_CELL_LINES})`);
      }
      if (coreBranches > MAX_CELL_BRANCHES) {
        pushAdv("ADV_CELL_COMPLEXITY", `High cell branching: ${label}/core.js has ${coreBranches} branches (recommended <= ${MAX_CELL_BRANCHES})`);
      }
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
