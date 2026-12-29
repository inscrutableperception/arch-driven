// Gate 2 (Contracts & Fixtures): Validates contract.json, core.js presence, immutability, upcast fixtures, and saved snapshots.

import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import { validateContract, validateSchema } from "../contract.js";

const SENSITIVE_KEY_RE = /^(?:email|e_mail|password|passwd|pwd|secret|token|access_token|refresh_token|id_token|api_key|apikey|authorization|cookie|set_cookie)$/i;

function normalizeKey(key) {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replaceAll("-", "_")
    .toLowerCase();
}

function findSensitiveKeys(value, prefix = "", hits = []) {
  if (Array.isArray(value)) {
    value.forEach((item, i) => findSensitiveKeys(item, `${prefix}[${i}]`, hits));
    return hits;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      const nextPath = prefix ? `${prefix}.${key}` : key;
      if (SENSITIVE_KEY_RE.test(normalizeKey(key))) {
        hits.push(nextPath);
      }
      findSensitiveKeys(nested, nextPath, hits);
    }
  }
  return hits;
}

function findDuplicates(list) {
  const seen = new Set();
  const dups = [];
  for (const item of list) {
    if (seen.has(item)) dups.push(item);
    else seen.add(item);
  }
  return [...new Set(dups)];
}

async function loadUpcaster(root) {
  const upcastPath = path.join(root, "kernel", "upcast.js");
  if (!fs.existsSync(upcastPath)) return null;
  const stat = fs.statSync(upcastPath);
  const mod = await import(`${pathToFileURL(upcastPath).href}?m=${stat.mtimeMs}-${stat.size}`);
  return typeof mod.upcast === "function" ? mod : null;
}

function chainUpcast(upcastMod, unitId, fromVersion, targetVersion, event) {
  if (typeof upcastMod.upcastTo === "function") {
    return upcastMod.upcastTo(unitId, fromVersion, targetVersion, event);
  }
  let current = structuredClone(event);
  for (let v = fromVersion; v < targetVersion; v++) {
    const next = upcastMod.upcast(unitId, v, current);
    if (!next || typeof next !== "object" || Array.isArray(next)) {
      throw new Error(`${unitId}: upcast from v${v} must return a plain event object`);
    }
    current = next;
  }
  return current;
}

export async function runGate2(ctx) {
  const { root, units, emptyFixtures, readJson, rel, fail } = ctx;
  let upcastLoaded = false;
  let upcastMod = null;

  for (const [dir, id, cp] of units) {
    const label = rel(dir);
    if (!fs.existsSync(cp)) {
      fail(2, `${label}: missing contract.json`);
      continue;
    }
    let doc;
    try {
      doc = readJson(cp);
    } catch (e) {
      fail(2, `${rel(cp)}: invalid JSON (${e.message})`);
      continue;
    }
    if (!validateContract(doc, rel(cp), id, fail)) continue;

    const dupEffects = findDuplicates(doc.effects);
    if (dupEffects.length > 0) {
      fail(2, `${rel(cp)}: duplicate effects (${dupEffects.join(", ")})`);
    }
    const dupDeps = findDuplicates(doc.deps);
    if (dupDeps.length > 0) {
      fail(2, `${rel(cp)}: duplicate deps (${dupDeps.join(", ")})`);
    }
    if (doc.deps.includes(doc.id)) {
      fail(2, `${rel(cp)}: self-dependency forbidden ("${doc.id}" cannot list itself in deps)`);
    }

    const fxDir = path.join(dir, "fixtures");
    const core = path.join(dir, "core.js");
    if (!fs.existsSync(core)) fail(2, `${label}: missing core.js`);

    const files = fs.existsSync(fxDir)
      ? fs.readdirSync(fxDir).filter((f) => f.endsWith(".json")).sort()
      : [];
    if (files.length === 0) {
      emptyFixtures.push(rel(dir));
      continue;
    }

    let mod = null;
    if (!ctx.hasGate1Error && fs.existsSync(core)) {
      try {
        const stat = fs.statSync(core);
        mod = await import(`${pathToFileURL(core).href}?m=${stat.mtimeMs}-${stat.size}`);
      } catch (e) {
        fail(2, `${rel(core)}: failed to import (${e.message})`);
      }
    }
    const step = mod?.default ?? mod?.step ?? null;

    for (const name of files) {
      const fp = path.join(fxDir, name);
      let fx;
      try {
        fx = readJson(fp);
      } catch (e) {
        fail(2, `${rel(fp)}: invalid JSON (${e.message})`);
        continue;
      }

      const hits = findSensitiveKeys(fx);
      if (hits.length > 0) {
        fail(2, `${rel(fp)}: sensitive key(s) in fixture (${hits.join(", ")}) — scrub before committing`);
      }

      if (fx.context !== undefined && (!fx.context || typeof fx.context !== "object" || Array.isArray(fx.context))) {
        fail(2, `${rel(fp)}.context: expected plain object`);
      }

      let event = fx.event;
      if (event !== undefined && fx.schemaVersion !== undefined) {
        if (!Number.isInteger(fx.schemaVersion) || fx.schemaVersion < 1) {
          fail(2, `${rel(fp)}.schemaVersion: expected integer >= 1`);
        } else if (fx.schemaVersion > doc.version) {
          fail(2, `${rel(fp)}.schemaVersion: v${fx.schemaVersion} exceeds contract version v${doc.version}`);
        } else if (fx.schemaVersion < doc.version) {
          if (!upcastLoaded) {
            upcastLoaded = true;
            upcastMod = await loadUpcaster(root);
          }
          if (!upcastMod) {
            fail(2, `${rel(fp)}: schemaVersion v${fx.schemaVersion} requires kernel/upcast.js to migrate to v${doc.version}`);
            continue;
          }
          try {
            event = chainUpcast(upcastMod, doc.id, fx.schemaVersion, doc.version, event);
          } catch (e) {
            fail(2, `${rel(fp)}: upcast v${fx.schemaVersion} -> v${doc.version} failed (${e.message})`);
            continue;
          }
        }
      }

      if (event !== undefined) validateSchema(doc.in, event, `${rel(fp)}.event`, fail);
      if (step && event !== undefined) {
        const beforeState = structuredClone(fx.state ?? {});
        const stateArg = structuredClone(beforeState);
        const res = step(stateArg, event, fx.context ?? {});
        if (!isDeepStrictEqual(stateArg, beforeState)) {
          fail(2, `${rel(fp)}: core.js mutated input state in place — return a new state object`);
        }
        if (!res || typeof res !== "object") {
          fail(2, `${rel(fp)}: core.js must return { state, effects }`);
          continue;
        }
        const actualEffects = res.effects ?? [];
        validateSchema(doc.out, res.state, `${rel(fp)}.out.state`, fail);
        for (const ef of actualEffects) {
          const efName = typeof ef === "string" ? ef : ef?.type;
          if (!doc.effects.includes(efName)) fail(2, `${rel(fp)}: undeclared effect "${efName}"`);
        }
        if (fx.expect && typeof fx.expect === "object") {
          if ("state" in fx.expect && !isDeepStrictEqual(res.state, fx.expect.state)) {
            fail(2, `${rel(fp)}: state expected ${JSON.stringify(fx.expect.state)}, got ${JSON.stringify(res.state)}`);
          }
          if ("effects" in fx.expect && !isDeepStrictEqual(actualEffects, fx.expect.effects)) {
            fail(2, `${rel(fp)}: effects expected ${JSON.stringify(fx.expect.effects)}, got ${JSON.stringify(actualEffects)}`);
          }
        }
      }
    }
  }
}
