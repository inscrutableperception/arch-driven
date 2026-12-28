// Gate 2 (Contracts & Fixtures): Validates contract.json, core.js presence, and any saved fixture snapshots.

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

export async function runGate2(ctx) {
  const { root, units, emptyFixtures, readJson, rel, fail } = ctx;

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
        mod = await import(pathToFileURL(core).href);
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

      if (fx.event !== undefined) validateSchema(doc.in, fx.event, `${rel(fp)}.event`, fail);
      if (step && fx.event !== undefined) {
        const res = step(fx.state ?? {}, fx.event, fx.context ?? {});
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
