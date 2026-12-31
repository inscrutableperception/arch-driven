// Gate 2 (Contracts & Fixtures): Validates contract.json, effectSchemas, degradedWhenAbsent,
// typed { type, payload } effects, input immutability, PII keys + values, upcasts,
// absent-dep fixture sweeps, unreferenced fixtures, and saved fixture effect/dep coverage.

import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import { checkSafePattern, deepFreeze } from "../../kernel/validate.js";
import { validateContract, validateSchema } from "../contract.js";

const SENSITIVE_KEY_RE = /^(?:email|e_mail|password|passwd|pwd|secret|token|access_token|refresh_token|id_token|api_key|apikey|authorization|cookie|set_cookie)$/i;

const SENSITIVE_VALUE_PATTERNS = [
  { label: "email", re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/ },
  { label: "jwt", re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { label: "bearer_token", re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i },
  { label: "api_key", re: /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/ },
  { label: "private_key", re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  { label: "ssn", re: /\b\d{3}-\d{2}-\d{4}\b/ },
];

function normalizeKey(key) {
  return key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replaceAll("-", "_").toLowerCase();
}

function findSensitiveKeys(value, prefix = "", hits = []) {
  if (Array.isArray(value)) {
    value.forEach((item, i) => findSensitiveKeys(item, `${prefix}[${i}]`, hits));
    return hits;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      const nextPath = prefix ? `${prefix}.${key}` : key;
      if (SENSITIVE_KEY_RE.test(normalizeKey(key))) hits.push(nextPath);
      findSensitiveKeys(nested, nextPath, hits);
    }
  }
  return hits;
}

function findSensitiveValues(value, prefix = "", hits = []) {
  if (typeof value === "string") {
    for (const { label, re } of SENSITIVE_VALUE_PATTERNS) {
      if (re.test(value)) {
        hits.push(`${prefix || "value"} (${label})`);
        break;
      }
    }
    return hits;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => findSensitiveValues(item, `${prefix}[${i}]`, hits));
    return hits;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      findSensitiveValues(nested, prefix ? `${prefix}.${key}` : key, hits);
    }
  }
  return hits;
}

function checkSchemaPatterns(schema, where, fail) {
  if (!schema || typeof schema !== "object") return;
  if (typeof schema.pattern === "string") {
    const res = checkSafePattern(schema.pattern);
    if (!res.ok) fail(2, `${where}: ${res.error}`, "G2_CONTRACT_SCHEMA");
  }
  if (schema.items && typeof schema.items === "object") checkSchemaPatterns(schema.items, `${where}.items`, fail);
  if (schema.properties && typeof schema.properties === "object") {
    for (const [k, sub] of Object.entries(schema.properties)) checkSchemaPatterns(sub, `${where}.properties.${k}`, fail);
  }
  if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
    checkSchemaPatterns(schema.additionalProperties, `${where}.additionalProperties`, fail);
  }
  for (const key of ["oneOf", "anyOf"]) {
    if (Array.isArray(schema[key])) {
      schema[key].forEach((branch, i) => checkSchemaPatterns(branch, `${where}.${key}[${i}]`, fail));
    }
  }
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
  const typedFail = (gate, msg, code = "G2_CONTRACT_SCHEMA") => fail(gate, msg, code);
  let upcastLoaded = false;
  let upcastMod = null;

  for (const [dir, id, cp] of units) {
    const label = rel(dir);
    if (!fs.existsSync(cp)) {
      fail(2, `${label}: missing contract.json`, "G2_CONTRACT_SCHEMA");
      continue;
    }
    let doc;
    try {
      doc = readJson(cp);
    } catch (e) {
      fail(2, `${rel(cp)}: invalid JSON (${e.message})`, "G2_CONTRACT_SCHEMA");
      continue;
    }
    if (!validateContract(doc, rel(cp), id, typedFail)) continue;

    checkSchemaPatterns(doc.in, `${rel(cp)}.in`, typedFail);
    checkSchemaPatterns(doc.out, `${rel(cp)}.out`, typedFail);
    if (doc.effectSchemas && typeof doc.effectSchemas === "object") {
      for (const [efName, efSchema] of Object.entries(doc.effectSchemas)) {
        if (!doc.effects.includes(efName)) {
          fail(2, `${rel(cp)}.effectSchemas.${efName}: effect not declared in effects[]`, "G2_CONTRACT_SCHEMA");
        }
        checkSchemaPatterns(efSchema, `${rel(cp)}.effectSchemas.${efName}`, typedFail);
      }
    }
    if (doc.degradedWhenAbsent && typeof doc.degradedWhenAbsent === "object") {
      const statusEnum = doc.out?.properties?.status?.enum ?? null;
      for (const [depId, degradedStatus] of Object.entries(doc.degradedWhenAbsent)) {
        if (!doc.deps.includes(depId)) {
          fail(2, `${rel(cp)}.degradedWhenAbsent.${depId}: dep not declared in deps[]`, "G2_CONTRACT_SCHEMA");
        }
        if (Array.isArray(statusEnum) && !statusEnum.includes(degradedStatus)) {
          fail(2, `${rel(cp)}.degradedWhenAbsent.${depId}: "${degradedStatus}" not in out.properties.status.enum`, "G2_DEGRADATION_CONTRACT");
        }
      }
    }

    const dupEffects = findDuplicates(doc.effects);
    if (dupEffects.length > 0) fail(2, `${rel(cp)}: duplicate effects (${dupEffects.join(", ")})`, "G2_CONTRACT_SCHEMA");
    const dupDeps = findDuplicates(doc.deps);
    if (dupDeps.length > 0) fail(2, `${rel(cp)}: duplicate deps (${dupDeps.join(", ")})`, "G2_CONTRACT_SCHEMA");
    if (doc.deps.includes(doc.id)) {
      fail(2, `${rel(cp)}: self-dependency forbidden ("${doc.id}" cannot list itself in deps)`, "G2_CONTRACT_SCHEMA");
    }

    const fxDir = path.join(dir, "fixtures");
    const core = path.join(dir, "core.js");
    if (!fs.existsSync(core)) fail(2, `${label}: missing core.js`, "G2_MISSING_CORE");

    const allFxEntries = fs.existsSync(fxDir) ? fs.readdirSync(fxDir).sort() : [];
    for (const entry of allFxEntries) {
      if (!entry.endsWith(".json")) {
        fail(4, `${label}/fixtures/${entry}: non-JSON orphan file inside fixtures/`, "G4_UNUSED_FIXTURE");
      }
    }
    const files = allFxEntries.filter((f) => f.endsWith(".json"));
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
        fail(2, `${rel(core)}: failed to import (${e.message})`, "G2_CORE_CRASH");
      }
    }
    const step = typeof mod?.step === "function" ? mod.step : null;
    if (!ctx.hasGate1Error && mod && !step) {
      fail(2, `${rel(core)}: must export named function step(state, event, context)`, "G2_MISSING_CORE");
    }
    const fxCoveredEffects = new Set();
    const fxCoveredDeps = new Set();

    for (const name of files) {
      const fp = path.join(fxDir, name);
      let fx;
      try {
        fx = readJson(fp);
      } catch (e) {
        fail(2, `${rel(fp)}: invalid JSON (${e.message})`, "G2_FIXTURE_INVALID");
        continue;
      }

      const hasExpectAssertion =
        fx.expect && typeof fx.expect === "object" && !Array.isArray(fx.expect) &&
        (Object.hasOwn(fx.expect, "state") || Object.hasOwn(fx.expect, "effects"));
      if (fx.event === undefined || !hasExpectAssertion) {
        fail(4, `${rel(fp)}: unused/incomplete fixture (must include "event" and non-empty "expect" with "state" or "effects")`, "G4_UNUSED_FIXTURE");
      }

      const keyHits = findSensitiveKeys(fx);
      if (keyHits.length > 0) fail(2, `${rel(fp)}: sensitive key(s) in fixture (${keyHits.join(", ")}) — scrub before committing`, "G2_SENSITIVE_FIXTURE");
      const valHits = findSensitiveValues(fx);
      if (valHits.length > 0) fail(2, `${rel(fp)}: sensitive value(s) in fixture (${valHits.join(", ")}) — scrub before committing`, "G2_SENSITIVE_FIXTURE");

      if (fx.context !== undefined && (!fx.context || typeof fx.context !== "object" || Array.isArray(fx.context))) {
        fail(2, `${rel(fp)}.context: expected plain object`, "G2_FIXTURE_INVALID");
      }

      // Enforce boolean values inside context.available.
      if (fx.context?.available && typeof fx.context.available === "object") {
        for (const [depKey, depVal] of Object.entries(fx.context.available)) {
          if (typeof depVal !== "boolean") {
            fail(2, `${rel(fp)}.context.available.${depKey}: expected boolean true/false (got ${typeof depVal})`, "G2_FIXTURE_INVALID");
          } else if (doc.deps.includes(depKey)) {
            fxCoveredDeps.add(depKey);
          }
        }
      }

      let event = fx.event;
      if (event !== undefined && fx.schemaVersion !== undefined) {
        if (!Number.isInteger(fx.schemaVersion) || fx.schemaVersion < 1) {
          fail(2, `${rel(fp)}.schemaVersion: expected integer >= 1`, "G2_FIXTURE_INVALID");
        } else if (fx.schemaVersion > doc.version) {
          fail(2, `${rel(fp)}.schemaVersion: v${fx.schemaVersion} exceeds contract version v${doc.version}`, "G2_FIXTURE_INVALID");
        } else if (fx.schemaVersion < doc.version) {
          if (!upcastLoaded) {
            upcastLoaded = true;
            upcastMod = await loadUpcaster(root);
          }
          if (!upcastMod) {
            fail(2, `${rel(fp)}: schemaVersion v${fx.schemaVersion} requires kernel/upcast.js to migrate to v${doc.version}`, "G2_UPCAST_REQUIRED");
            continue;
          }
          try {
            event = chainUpcast(upcastMod, doc.id, fx.schemaVersion, doc.version, event);
          } catch (e) {
            fail(2, `${rel(fp)}: upcast v${fx.schemaVersion} -> v${doc.version} failed (${e.message})`, "G2_UPCAST_REQUIRED");
            continue;
          }
        }
      }

      if (event !== undefined) validateSchema(doc.in, event, `${rel(fp)}.event`, (g, m) => fail(g, m, "G2_FIXTURE_INVALID"));
      if (step && event !== undefined) {
        const beforeState = structuredClone(fx.state ?? {});
        const stateArg = structuredClone(beforeState);
        const beforeEvent = structuredClone(event);
        const eventArg = deepFreeze(structuredClone(beforeEvent));
        const beforeContext = structuredClone(fx.context ?? { available: {} });
        const contextArg = deepFreeze(structuredClone(beforeContext));

        let res;
        try {
          res = step(stateArg, eventArg, contextArg);
        } catch (err) {
          if (err instanceof TypeError && /read only|not extensible|cannot assign/i.test(err.message)) {
            fail(2, `${rel(fp)}: core.js mutated event or context in place — return new objects without mutating inputs`, "G2_INPUT_MUTATION");
            continue;
          }
          fail(2, `${rel(fp)}: core.js threw (${err.message})`, "G2_CORE_CRASH");
          continue;
        }
        if (!isDeepStrictEqual(stateArg, beforeState)) {
          fail(2, `${rel(fp)}: core.js mutated input state in place — return a new state object`, "G2_INPUT_MUTATION");
        }
        if (!isDeepStrictEqual(eventArg, beforeEvent)) {
          fail(2, `${rel(fp)}: core.js mutated event in place — treat event as read-only`, "G2_INPUT_MUTATION");
        }
        if (!isDeepStrictEqual(contextArg, beforeContext)) {
          fail(2, `${rel(fp)}: core.js mutated context in place — treat context as read-only`, "G2_INPUT_MUTATION");
        }
        if (!res || typeof res !== "object") {
          fail(2, `${rel(fp)}: core.js must return { state, effects }`, "G2_CORE_CRASH");
          continue;
        }

        const actualEffects = res.effects ?? [];
        validateSchema(doc.out, res.state, `${rel(fp)}.out.state`, (g, m) => fail(g, m, "G2_FIXTURE_INVALID"));
        for (const ef of actualEffects) {
          if (!ef || typeof ef !== "object" || Array.isArray(ef) || typeof ef.type !== "string") {
            fail(2, `${rel(fp)}: effect must be a { type, payload } object (got ${JSON.stringify(ef)})`, "G2_EFFECT_SHAPE");
            continue;
          }
          const efName = ef.type;
          if (!doc.effects.includes(efName)) {
            fail(2, `${rel(fp)}: undeclared effect "${efName}"`, "G2_UNDECLARED_EFFECT");
          } else {
            fxCoveredEffects.add(efName);
            const payloadSchema = doc.effectSchemas?.[efName];
            if (payloadSchema) {
              validateSchema(payloadSchema, ef.payload, `${rel(fp)}.effects.${efName}.payload`, (g, m) => fail(g, m, "G2_EFFECT_PAYLOAD"));
            }
          }
        }
        if (fx.expect && typeof fx.expect === "object") {
          if ("state" in fx.expect && !isDeepStrictEqual(res.state, fx.expect.state)) {
            fail(2, `${rel(fp)}: state expected ${JSON.stringify(fx.expect.state)}, got ${JSON.stringify(res.state)}`, "G2_FIXTURE_INVALID");
          }
          if ("effects" in fx.expect && !isDeepStrictEqual(actualEffects, fx.expect.effects)) {
            fail(2, `${rel(fp)}: effects expected ${JSON.stringify(fx.expect.effects)}, got ${JSON.stringify(actualEffects)}`, "G2_FIXTURE_INVALID");
          }
        }

        // Sweep saved fixture with each declared dep explicitly absent (false).
        for (const depId of doc.deps) {
          const baseAvail = typeof beforeContext.available === "object" && beforeContext.available ? beforeContext.available : {};
          const absentCtx = deepFreeze({ ...structuredClone(beforeContext), available: { ...structuredClone(baseAvail), [depId]: false } });
          try {
            const degradedRes = step(structuredClone(beforeState), deepFreeze(structuredClone(beforeEvent)), absentCtx);
            validateSchema(doc.out, degradedRes?.state, `${rel(fp)}.absent(${depId}).out.state`, (g, m) => fail(g, m, "G2_DEGRADATION_CONTRACT"));
          } catch (err) {
            fail(2, `${rel(fp)}: core.js threw when dep "${depId}" was absent (${err.message})`, "G2_DEGRADATION_CONTRACT");
          }
        }
      }
    }

    // Separate from synthetic exploration: assert saved fixtures exercise every declared effect and dep.
    if (files.length > 0) {
      const missingFxEffects = doc.effects.filter((ef) => !fxCoveredEffects.has(ef));
      if (missingFxEffects.length > 0) {
        fail(2, `${label}: declared effect(s) not exercised by saved fixtures/*.json (${missingFxEffects.join(", ")})`, "G2_FIXTURE_COVERAGE");
      }
      const missingFxDeps = doc.deps.filter((dep) => !fxCoveredDeps.has(dep));
      if (missingFxDeps.length > 0) {
        fail(2, `${label}: declared dep(s) not exercised by saved fixtures/*.json (${missingFxDeps.join(", ")})`, "G2_FIXTURE_COVERAGE");
      }
    }
  }
}
