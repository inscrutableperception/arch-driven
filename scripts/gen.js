import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalJson } from "../kernel/validate.js";
import { schemaDigestOf } from "../kernel/replay.js";
import { tokenize } from "./tokenize.js";

export { schemaDigestOf };

export function schemaHashOf(doc) {
  return createHash("sha256")
    .update(canonicalJson({
      in: doc.in ?? {},
      out: doc.out ?? {},
      ...(doc.effectSchemas ? { effectSchemas: doc.effectSchemas } : {}),
    }))
    .digest("hex")
    .slice(0, 16);
}

export function listUnitDirs(targetRoot = process.cwd()) {
  const cDir = path.join(targetRoot, "cells");
  return fs.existsSync(cDir)
    ? fs
        .readdirSync(cDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => path.join(cDir, d.name))
        .sort()
    : [];
}

function parseUnitsFromWiringTokens(source) {
  const units = {};
  const tokens = tokenize(source);
  const isBrace = (t, v) => t?.kind === "punct" && t.value === v;

  for (let i = 0; i < tokens.length; i++) {
    if (!(tokens[i].kind === "ident" && tokens[i].value === "UNITS")) continue;
    let j = i + 1;
    while (j < tokens.length && !isBrace(tokens[j], "{")) j++;
    if (j >= tokens.length) break;

    let depth = 0;
    let k = j;
    while (k < tokens.length) {
      const tok = tokens[k];
      if (isBrace(tok, "{")) {
        depth++;
        k++;
        continue;
      }
      if (isBrace(tok, "}")) {
        depth--;
        k++;
        if (depth === 0) break;
        continue;
      }
      // Top-level property inside UNITS: "<id>": Object.freeze({ ... })
      if (depth === 1 && tok.kind === "string" && tokens[k + 1]?.value === ":") {
        const unitId = tok.value;
        let objStart = k + 2;
        while (objStart < tokens.length && !isBrace(tokens[objStart], "{")) objStart++;
        if (objStart >= tokens.length) break;

        let innerDepth = 0;
        let m = objStart;
        let version = null;
        let schemaHash = null;
        while (m < tokens.length) {
          const mt = tokens[m];
          if (isBrace(mt, "{")) {
            innerDepth++;
            m++;
            continue;
          }
          if (isBrace(mt, "}")) {
            innerDepth--;
            m++;
            if (innerDepth === 0) break;
            continue;
          }
          if (innerDepth === 1 && (mt.kind === "string" || mt.kind === "ident") && tokens[m + 1]?.value === ":") {
            const valTok = tokens[m + 2];
            if (mt.value === "version" && valTok?.kind === "number") {
              version = Number(valTok.value);
            } else if (mt.value === "schemaHash" && valTok?.kind === "string") {
              schemaHash = valTok.value;
            }
          }
          m++;
        }
        if (Number.isInteger(version) && typeof schemaHash === "string") {
          units[unitId] = { version, schemaHash };
        }
        k = m;
        continue;
      }
      k++;
    }
    break;
  }
  return units;
}

export function readBaselineUnits(targetRoot = process.cwd(), baseRef = "HEAD") {
  let source = "";
  try {
    source = execFileSync("git", ["show", `${baseRef}:shell/wiring.gen.js`], {
      cwd: targetRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    if (baseRef && baseRef !== "HEAD") {
      try {
        execFileSync("git", ["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`], {
          cwd: targetRoot,
          stdio: ["ignore", "pipe", "ignore"],
        });
        return {};
      } catch {
        throw new Error(`Cannot resolve baseline ref "${baseRef}"`);
      }
    }
    const localWiring = path.join(targetRoot, "shell", "wiring.gen.js");
    if (fs.existsSync(localWiring)) {
      source = fs.readFileSync(localWiring, "utf8");
    }
  }
  if (!source) return {};
  return parseUnitsFromWiringTokens(source);
}

export function planWiring(targetRoot = process.cwd()) {
  const shellDir = path.join(targetRoot, "shell");
  const imports = [];
  const unitLines = [];
  const effects = new Set();
  const navGroups = {};
  const routes = [];
  const bumps = [];
  let stepIndex = 0;

  const baseline = readBaselineUnits(targetRoot);

  for (const dir of listUnitDirs(targetRoot)) {
    const cp = path.join(dir, "contract.json");
    if (!fs.existsSync(cp)) continue;
    const doc = JSON.parse(fs.readFileSync(cp, "utf8"));
    const nextHash = schemaHashOf(doc);
    const prev = baseline[doc.id];
    const resolvedVersion =
      prev && prev.schemaHash !== nextHash
        ? Math.max(doc.version, prev.version + 1)
        : doc.version;

    if (resolvedVersion !== doc.version) {
      bumps.push({
        id: doc.id,
        from: doc.version,
        to: resolvedVersion,
        contractPath: cp,
        nextDoc: { ...doc, version: resolvedVersion },
      });
    }

    const meta = {
      version: resolvedVersion,
      schemaHash: nextHash,
      schemaDigest: schemaDigestOf({ ...doc, version: resolvedVersion }),
      ...(doc.nav ? { nav: doc.nav } : {}),
      ...(doc.deprecated ? { deprecated: doc.deprecated } : {}),
      in: doc.in,
      out: doc.out,
      effects: doc.effects ?? [],
      ...(doc.effectSchemas ? { effectSchemas: doc.effectSchemas } : {}),
      deps: doc.deps ?? [],
      ...(doc.degradedWhenAbsent ? { degradedWhenAbsent: doc.degradedWhenAbsent } : {}),
      ...(doc.routes ? { routes: doc.routes } : {}),
    };

    for (const ef of doc.effects ?? []) effects.add(ef);
    for (const rt of doc.routes ?? []) {
      routes.push({ unitId: doc.id, method: rt.method, path: rt.path, eventType: rt.eventType });
    }
    if (doc.nav?.group) {
      (navGroups[doc.nav.group] ??= []).push({
        id: doc.id,
        order: doc.nav.order ?? Number.MAX_SAFE_INTEGER,
        label: doc.nav.label ?? doc.id,
      });
    }

    const corePath = path.join(dir, "core.js");
    let stepProp = "";
    if (fs.existsSync(corePath)) {
      const alias = `step_${stepIndex++}`;
      const relCore = path.relative(shellDir, corePath).replaceAll("\\", "/");
      const spec = relCore.startsWith(".") ? relCore : `./${relCore}`;
      imports.push(`import { step as ${alias} } from ${JSON.stringify(spec)};`);
      stepProp = `, step: ${alias}`;
    }

    const metaJson = JSON.stringify(meta, null, 2).slice(0, -1).trimEnd();
    unitLines.push(`  ${JSON.stringify(doc.id)}: Object.freeze(${metaJson}${stepProp}\n  }),`);
  }

  const handlersRoot = path.join(shellDir, "handlers");
  const handlerSpreads = [];
  if (fs.existsSync(handlersRoot)) {
    const handlerDirs = fs
      .readdirSync(handlersRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    handlerDirs.forEach((handlerId, idx) => {
      const indexFile = path.join(handlersRoot, handlerId, "index.js");
      if (!fs.existsSync(indexFile)) return;
      const alias = `handlers_${idx}`;
      imports.push(`import * as ${alias} from "./handlers/${handlerId}/index.js";`);
      handlerSpreads.push(`...${alias}`);
    });
  }

  let retiredUnits = [];
  const pkgPath = path.join(targetRoot, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      if (Array.isArray(pkg.charter?.retiredUnits)) {
        retiredUnits = [...new Set(pkg.charter.retiredUnits.filter((id) => typeof id === "string" && id.trim().length > 0))].sort();
      }
    } catch {
      // Invalid package.json is reported by gate checks.
    }
  }

  for (const list of Object.values(navGroups)) {
    list.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  }
  routes.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));

  const source = [
    `// GENERATED by scripts/gen.js — do not edit by hand.`,
    ...imports,
    ...(imports.length > 0 ? [``] : []),
    `export const UNITS = Object.freeze({`,
    ...unitLines,
    `});`,
    `export const ALL_EFFECTS = Object.freeze(${JSON.stringify([...effects])});`,
    `export const HANDLERS = Object.freeze({ ${handlerSpreads.join(", ")} });`,
    `export const RETIRED_UNITS = Object.freeze(${JSON.stringify(retiredUnits)});`,
    `export const NAV = Object.freeze(${JSON.stringify(navGroups, null, 2)});`,
    `export const ROUTES = Object.freeze(${JSON.stringify(routes, null, 2)});`,
    ``,
  ].join("\n");

  const outPath = path.join(targetRoot, "shell", "wiring.gen.js");
  const prevSource = fs.existsSync(outPath) ? fs.readFileSync(outPath, "utf8") : null;
  return { outPath, source, changed: prevSource !== source, bumps };
}

export function buildWiringSource(targetRoot = process.cwd()) {
  return planWiring(targetRoot).source;
}

export function parseEnvKeysFromSource(src) {
  const tokens = tokenize(src);
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].kind !== "ident" || tokens[i].value !== "ENV_KEYS") continue;
    let j = i + 1;
    while (j < tokens.length && tokens[j].value !== "[" && tokens[j].value !== ";") j++;
    if (tokens[j]?.value !== "[") continue;
    const keys = [];
    for (let k = j + 1; k < tokens.length && tokens[k].value !== "]"; k++) {
      if (tokens[k].kind === "string") keys.push(tokens[k].value);
    }
    return keys;
  }
  return null;
}

export function parseEnvExampleKeys(src) {
  return src
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => line.match(/^([A-Z0-9_]+)=/)?.[1])
    .filter(Boolean);
}

export function syncEnvExampleContent(src, expectedKeys) {
  const expectedSet = new Set(expectedKeys);
  const kept = [];
  const seen = new Set();
  for (const line of src.split(/\r?\n/)) {
    const m = line.trim().match(/^([A-Z0-9_]+)=/);
    if (!m) {
      kept.push(line);
      continue;
    }
    const key = m[1];
    if (!expectedSet.has(key) || seen.has(key)) continue;
    seen.add(key);
    kept.push(line);
  }
  // Remove trailing empty lines before appending missing keys cleanly.
  while (kept.length > 0 && kept[kept.length - 1] === "") kept.pop();
  for (const key of expectedKeys) {
    if (!seen.has(key)) kept.push(`${key}=`);
  }
  return `${kept.join("\n")}\n`;
}

export function generateAll(targetRoot = process.cwd(), { dryRun = false } = {}) {
  const plan = planWiring(targetRoot);
  if (!dryRun) {
    for (const bump of plan.bumps) {
      fs.writeFileSync(bump.contractPath, `${JSON.stringify(bump.nextDoc, null, 2)}\n`);
    }
    fs.mkdirSync(path.dirname(plan.outPath), { recursive: true });
    fs.writeFileSync(plan.outPath, plan.source);
  }
  return { ...plan, dryRun };
}

function isMainModule(metaUrl, argv1) {
  if (!argv1) return false;
  try {
    return metaUrl === pathToFileURL(fs.realpathSync(argv1)).href;
  } catch {
    return metaUrl === pathToFileURL(path.resolve(argv1)).href;
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const dryRun = process.argv.includes("--dry-run") || process.argv.includes("-n");
  const res = generateAll(process.cwd(), { dryRun });
  const rel = (p) => path.relative(process.cwd(), p).replaceAll("\\", "/");
  if (dryRun) {
    if (res.bumps.length === 0 && !res.changed) {
      console.log("Dry run: no changes needed (shell/wiring.gen.js is in sync).");
    } else {
      console.log("Dry run — would write:");
      for (const b of res.bumps) console.log(`  - ${rel(b.contractPath)} (version ${b.from} → ${b.to})`);
      if (res.changed) console.log(`  - ${rel(res.outPath)}`);
    }
  } else {
    for (const b of res.bumps) console.log(`Bumped ${b.id}: v${b.from} → v${b.to}`);
    console.log(res.changed ? "Generated shell/wiring.gen.js." : "shell/wiring.gen.js already up to date.");
  }
}
