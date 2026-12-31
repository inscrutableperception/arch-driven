// Shell dispatch, per-unit serialization, in-flight tracking, graceful shutdown,
// live boolean sibling availability, typed effect validation, async safe capture, and state hydration.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { assertSchema, deepFreeze } from "../kernel/validate.js";
import {
  DEFAULT_OUTBOX_LEASE_MS,
  DEFAULT_OUTBOX_MAX_ATTEMPTS,
  DEFAULT_OUTBOX_MAX_RECOVERIES,
  assertEffectMetaShape,
  drainOutbox,
} from "./storage.js";
import {
  extractNextEvents,
  isValidNextEvent,
  mergeOutboxResults,
  resolveAvailableMap,
  validateEmittedEffects,
} from "./dispatch-helpers.js";
import { UNITS, ALL_EFFECTS, HANDLERS, RETIRED_UNITS } from "./wiring.gen.js";
import * as flatEffects from "./effects.js";
import { env } from "./env.js";

const EFFECT_HANDLERS = Object.freeze({ ...flatEffects, ...HANDLERS });
const ALLOWED_EFFECTS = new Set(ALL_EFFECTS);
const RUN_NONCE = randomBytes(4).toString("hex");
const MAX_FOLLOW_UP_DEPTH = 4;
const unitQueues = new Map();
const inFlight = new Set();

const DISPATCH_OPTS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    prevState: { type: "object" },
    loadState: { type: "boolean" },
    available: { type: "object" },
    store: { anyOf: [{ type: "null" }, { type: "object" }] },
    timestamp: { type: "string", minLength: 1 },
    captureDir: { type: "string", minLength: 1 },
    maxAttempts: { type: "integer", minimum: 1 },
    leaseMs: { type: "integer", minimum: 1 },
  },
};

function trackInFlight(promise) {
  inFlight.add(promise);
  const done = () => inFlight.delete(promise);
  promise.then(done, done);
  return promise;
}

function waitForInFlight() {
  return Promise.allSettled([...inFlight]);
}

function withUnitLock(unitId, fn) {
  const prev = unitQueues.get(unitId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const clear = () => {
    if (unitQueues.get(unitId) === tail) unitQueues.delete(unitId);
  };
  const tail = next.then(clear, clear);
  unitQueues.set(unitId, tail);
  return next;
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
  return resolveAvailableMap(unitId, overrides, units);
}

export function loadUnitState(store, unitId) {
  if (!store) return {};
  const available = buildAvailableMap(unitId, {}, UNITS);
  const verified = store.verify(UNITS, { retiredUnits: RETIRED_UNITS, available });
  if (!verified.ok) {
    throw Object.assign(
      new Error(`Refusing to load state for "${unitId}": event log verification failed (${verified.error})`),
      { statusCode: 500 },
    );
  }
  return verified.states && Object.hasOwn(verified.states, unitId) ? verified.states[unitId] : {};
}

let captureSeq = 0;
async function maybeCapture(unitId, state, event, context, expect, captureDir = env.captureDir) {
  if (!env.captureFixtures) return;
  try {
    const slug = String(event?.type ?? "event").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
    const dir = path.join(captureDir, unitId);
    await fs.promises.mkdir(dir, { recursive: true });
    const name = `${slug}-${Date.now()}-${++captureSeq}-${randomBytes(3).toString("hex")}.json`;
    await fs.promises.writeFile(path.join(dir, name), `${JSON.stringify({ state, event, context, expect }, null, 2)}\n`);
  } catch (err) {
    console.warn(`Fixture capture failed for "${unitId}": ${err instanceof Error ? err.message : String(err)}`);
  }
}

let directSeq = 0;
async function executeDirectEffects(unitId, emitted) {
  const seq = ++directSeq;
  const followUps = [];
  for (let idx = 0; idx < emitted.length; idx++) {
    const ef = emitted[idx];
    const meta = assertEffectMetaShape({
      idempotencyKey: `direct:${RUN_NONCE}:${unitId}:${seq}:${idx}:${ef.type}`,
      seq,
      unitId,
      attempt: 1,
    });
    const handlerRes = await EFFECT_HANDLERS[ef.type](ef.payload, meta);
    if (isValidNextEvent(handlerRes?.nextEvent)) followUps.push(handlerRes.nextEvent);
  }
  return followUps;
}

async function dispatchLocked(unitId, event, opts, depth) {
  if (depth > MAX_FOLLOW_UP_DEPTH) {
    throw new Error(`Exceeded max follow-up event depth (${MAX_FOLLOW_UP_DEPTH}) for "${unitId}"`);
  }
  const {
    loadState = false,
    available = {},
    store = null,
    timestamp = new Date().toISOString(),
    captureDir = env.captureDir,
    maxAttempts = DEFAULT_OUTBOX_MAX_ATTEMPTS,
    leaseMs = DEFAULT_OUTBOX_LEASE_MS,
  } = opts;
  const unit = UNITS[unitId];
  const resolvedAvailable = buildAvailableMap(unitId, available, UNITS);

  const prevState = loadState && store ? loadUnitState(store, unitId) : (opts.prevState ?? {});
  const frozenEvent = deepFreeze(structuredClone(event));
  const frozenState = deepFreeze(structuredClone(prevState));
  const frozenContext = deepFreeze({ available: resolvedAvailable });

  try {
    assertSchema(unit.in, frozenEvent, `${unitId}.in`);
  } catch (err) {
    throw Object.assign(err, { statusCode: 400 });
  }
  const res = unit.step(frozenState, frozenEvent, frozenContext);
  assertSchema(unit.out, res.state, `${unitId}.out`);
  const emitted = res.effects ?? [];
  validateEmittedEffects(unitId, unit, emitted, ALLOWED_EFFECTS, EFFECT_HANDLERS);

  let response;
  let followUps;
  if (store) {
    const digestField = unit.schemaDigest ? { schemaDigest: unit.schemaDigest } : {};
    const saved = store.appendWithOutbox({
      unitId,
      schemaVersion: unit.version,
      schemaHash: unit.schemaHash,
      ...digestField,
      timestamp,
      event,
      effects: emitted,
      state: res.state,
    });
    await maybeCapture(unitId, prevState, event, { available: resolvedAvailable }, res, captureDir);
    const outboxResult = await drainOutbox(store, EFFECT_HANDLERS, {
      allowedEffects: ALLOWED_EFFECTS,
      maxAttempts,
      leaseMs,
      now: () => timestamp,
    });
    response = { state: res.state, envelope: saved.envelope, outbox: outboxResult };
    followUps = extractNextEvents(outboxResult.outcomes);
  } else {
    await maybeCapture(unitId, prevState, event, { available: resolvedAvailable }, res, captureDir);
    response = res.state;
    followUps = await executeDirectEffects(unitId, emitted);
  }

  if (followUps.length === 0) return response;
  const followResponses = [];
  let latestState = store ? response.state : response;
  for (const nextEv of followUps) {
    const nextRes = await dispatchLocked(unitId, nextEv, { ...opts, prevState: latestState, loadState: Boolean(store) }, depth + 1);
    followResponses.push(nextRes);
    latestState = store ? nextRes.state : nextRes;
  }
  if (!store) return latestState;
  const last = followResponses.at(-1);
  return { state: last.state, envelope: last.envelope, outbox: mergeOutboxResults(response.outbox, followResponses) };
}

export async function runDispatch(unitId, event, opts = {}) {
  assertSchema(DISPATCH_OPTS_SCHEMA, opts, "runDispatch.opts");
  if (!Object.hasOwn(UNITS, unitId)) throw Object.assign(new Error(`Unknown unit: ${unitId}`), { statusCode: 404 });
  return trackInFlight(withUnitLock(unitId, () => dispatchLocked(unitId, event, opts, 0)));
}

export function runRecoverOutbox(store, opts = {}) {
  if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
    throw new Error("runRecoverOutbox options must be a plain object");
  }
  const {
    maxAttempts = DEFAULT_OUTBOX_MAX_ATTEMPTS,
    leaseMs = DEFAULT_OUTBOX_LEASE_MS,
    maxRecoveries = DEFAULT_OUTBOX_MAX_RECOVERIES,
    now = () => new Date().toISOString(),
  } = opts;
  if (!store) return Promise.resolve({ recovered: 0, processed: 0, completed: 0, failed: 0, outcomes: [] });
  return trackInFlight((async () => {
    const recovered = store.recoverStaleOutbox({ now: now(), maxRecoveries });
    const drained = await drainOutbox(store, EFFECT_HANDLERS, {
      allowedEffects: ALLOWED_EFFECTS,
      maxAttempts,
      leaseMs,
      now,
    });
    return { recovered: recovered.length, ...drained };
  })());
}

export function httpErrorStatus(err) {
  if (typeof err?.statusCode === "number") return err.statusCode;
  return err?.code === "ERR_INVALID_URL" ? 400 : 500;
}

export function createShutdownHandler(server, store, { waitForDrain = waitForInFlight } = {}) {
  let shuttingDown = false;
  return function shutdown(signal) {
    if (shuttingDown) {
      console.error(`${signal} received again during shutdown; forcing exit.`);
      process.exit(1);
    }
    shuttingDown = true;
    console.log(`${signal} received; draining HTTP server and in-flight work...`);
    const forceTimer = setTimeout(() => {
      console.error("Shutdown timed out; forcing exit.");
      process.exit(1);
    }, 10_000);
    forceTimer.unref();
    server.close(async (err) => {
      if (err) {
        console.error("HTTP server close error:", err);
        process.exitCode = 1;
      }
      await waitForDrain();
      store?.close();
      clearTimeout(forceTimer);
    });
    server.closeIdleConnections?.();
  };
}
