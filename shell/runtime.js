// Shell dispatch, live boolean sibling availability, typed effect validation,
// runtime seam option checks, unified handler metadata, async safe fixture capture, and state hydration.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { assertSchema, deepFreeze } from "../kernel/validate.js";
import { DEFAULT_OUTBOX_MAX_ATTEMPTS, assertEffectMetaShape, drainOutbox } from "./storage.js";
import { UNITS, ALL_EFFECTS, HANDLERS, RETIRED_UNITS } from "./wiring.gen.js";
import * as flatEffects from "./effects.js";
import { env } from "./env.js";

const EFFECT_HANDLERS = Object.freeze({ ...flatEffects, ...HANDLERS });
const ALLOWED_EFFECTS = new Set(ALL_EFFECTS);
const DISPATCH_OPTS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    prevState: { type: "object" },
    available: { type: "object" },
    store: { anyOf: [{ type: "null" }, { type: "object" }] },
    timestamp: { type: "string", minLength: 1 },
    captureDir: { type: "string", minLength: 1 },
    maxAttempts: { type: "integer", minimum: 1 },
  },
};

function assertDispatchOpts(opts) {
  assertSchema(DISPATCH_OPTS_SCHEMA, opts, "runDispatch.opts");
}

export function isMainModule(metaUrl, argv1) {
  if (!argv1) return false;
  try {
    return metaUrl === pathToFileURL(fs.realpathSync(argv1)).href;
  } catch {
    return metaUrl === pathToFileURL(path.resolve(argv1)).href;
  }
}

export function buildAvailableMap(unitId, overrides = {}, units = UNITS) {
  const unit = Object.hasOwn(units, unitId) ? units[unitId] : null;
  const map = {};
  for (const dep of unit?.deps ?? []) {
    map[dep] = Object.hasOwn(overrides, dep) ? Boolean(overrides[dep]) : Object.hasOwn(units, dep);
  }
  for (const [key, val] of Object.entries(overrides)) {
    map[key] = Boolean(val);
  }
  return Object.freeze(map);
}

export function loadUnitState(store, unitId) {
  if (!store) return {};
  const verified = store.verify(UNITS, { retiredUnits: RETIRED_UNITS });
  return verified.ok && verified.states && Object.hasOwn(verified.states, unitId)
    ? verified.states[unitId]
    : {};
}

let captureSeq = 0;
async function maybeCapture(unitId, state, event, context, expect, captureDir = env.captureDir) {
  if (!env.captureFixtures) return;
  const slug = String(event?.type ?? "event").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
  const dir = path.join(captureDir, unitId);
  await fs.promises.mkdir(dir, { recursive: true });
  const name = `${slug}-${Date.now()}-${++captureSeq}-${randomBytes(3).toString("hex")}.json`;
  await fs.promises.writeFile(path.join(dir, name), `${JSON.stringify({ state, event, context, expect }, null, 2)}\n`);
}

let directSeq = 0;
export async function runDispatch(unitId, event, opts = {}) {
  assertDispatchOpts(opts);
  const {
    prevState = {},
    available = {},
    store = null,
    timestamp = new Date().toISOString(),
    captureDir = env.captureDir,
    maxAttempts = DEFAULT_OUTBOX_MAX_ATTEMPTS,
  } = opts;
  if (!Object.hasOwn(UNITS, unitId)) throw new Error(`Unknown unit: ${unitId}`);
  const unit = UNITS[unitId];
  const resolvedAvailable = buildAvailableMap(unitId, available, UNITS);
  const frozenEvent = deepFreeze(structuredClone(event));
  const frozenState = deepFreeze(structuredClone(prevState));
  const frozenContext = deepFreeze({ available: resolvedAvailable });

  assertSchema(unit.in, frozenEvent, `${unitId}.in`);
  const res = unit.step(frozenState, frozenEvent, frozenContext);
  assertSchema(unit.out, res.state, `${unitId}.out`);
  await maybeCapture(unitId, prevState, event, { available: resolvedAvailable }, res, captureDir);

  const unitEffects = new Set(unit.effects);
  const emitted = res.effects ?? [];
  for (const ef of emitted) {
    if (!ef || typeof ef !== "object" || Array.isArray(ef) || typeof ef.type !== "string") {
      throw new Error(`Cell "${unitId}" emitted invalid effect shape; expected { type, payload }`);
    }
    const name = ef.type;
    if (!unitEffects.has(name)) throw new Error(`Cell "${unitId}" emitted undeclared effect: ${name}`);
    if (!ALLOWED_EFFECTS.has(name) || !Object.hasOwn(EFFECT_HANDLERS, name)) {
      throw new Error(`Missing or undeclared effect handler: ${name}`);
    }
    const payloadSchema = unit.effectSchemas?.[name];
    if (payloadSchema) {
      assertSchema(payloadSchema, ef.payload, `${unitId}.effects.${name}.payload`);
    }
  }

  // Persist event and pending outbox items BEFORE running side effects.
  if (store) {
    const saved = store.appendWithOutbox({
      unitId,
      schemaVersion: unit.version,
      schemaHash: unit.schemaHash,
      ...(unit.schemaDigest ? { schemaDigest: unit.schemaDigest } : {}),
      timestamp,
      event,
      effects: emitted,
      state: res.state,
    });
    const outboxResult = await drainOutbox(store, EFFECT_HANDLERS, {
      allowedEffects: ALLOWED_EFFECTS,
      maxAttempts,
      now: () => timestamp,
    });
    return { state: res.state, envelope: saved.envelope, outbox: outboxResult };
  }

  // Unified handler signature parity when store === null (same meta shape as drainOutbox).
  const seq = ++directSeq;
  for (let idx = 0; idx < emitted.length; idx++) {
    const ef = emitted[idx];
    const meta = assertEffectMetaShape({
      idempotencyKey: `direct:${unitId}:${seq}:${idx}:${ef.type}`,
      seq,
      unitId,
      attempt: 1,
    });
    await EFFECT_HANDLERS[ef.type](ef.payload, meta);
  }
  return res.state;
}

export function runRecoverOutbox(store, opts = {}) {
  if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
    throw new Error("runRecoverOutbox options must be a plain object");
  }
  const { maxAttempts = DEFAULT_OUTBOX_MAX_ATTEMPTS } = opts;
  return drainOutbox(store, EFFECT_HANDLERS, {
    allowedEffects: ALLOWED_EFFECTS,
    maxAttempts,
  });
}

export function createShutdownHandler(server, store) {
  let shuttingDown = false;
  return function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received; draining HTTP server...`);
    const forceTimer = setTimeout(() => {
      console.error("Shutdown timed out; forcing exit.");
      process.exit(1);
    }, 10_000);
    forceTimer.unref();
    server.close((err) => {
      if (err) {
        console.error("HTTP server close error:", err);
        process.exitCode = 1;
      }
      store?.close();
      clearTimeout(forceTimer);
    });
    server.closeIdleConnections?.();
  };
}
