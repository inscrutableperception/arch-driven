import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createServer } from "node:http";
import { assertSchema } from "../kernel/validate.js";
import { createEventStore } from "./event-store.js";
import { UNITS, ALL_EFFECTS } from "./wiring.gen.js";
import * as effects from "./effects.js";
import { env } from "./env.js";

const ALLOWED_EFFECTS = new Set(ALL_EFFECTS);
const defaultStore = env.eventLogEnabled ? createEventStore(env.dataDir) : null;

export function dispatch(
  unitId,
  event,
  { prevState = {}, available = {}, store = defaultStore, timestamp = new Date().toISOString() } = {},
) {
  const unit = UNITS[unitId];
  if (!Object.hasOwn(UNITS, unitId)) throw new Error(`Unknown unit: ${unitId}`);

  const context = { available };
  assertSchema(unit.in, event, `${unitId}.in`);
  const res = unit.step(structuredClone(prevState), event, context);
  assertSchema(unit.out, res.state, `${unitId}.out`);
  maybeCapture(path.resolve("cells", unitId), prevState, event, context, res);

  const unitEffects = new Set(unit.effects);
  const emitted = res.effects ?? [];
  for (const ef of emitted) {
    const name = typeof ef === "string" ? ef : ef.type;
    if (!unitEffects.has(name)) throw new Error(`Cell "${unitId}" emitted undeclared effect: ${name}`);
    if (!ALLOWED_EFFECTS.has(name) || !Object.hasOwn(effects, name)) {
      throw new Error(`Missing or undeclared effect handler: ${name}`);
    }
    effects[name](ef);
  }

  if (store) {
    store.append({
      unitId,
      schemaVersion: unit.version,
      schemaHash: unit.schemaHash,
      timestamp,
      event,
      effects: emitted,
      state: res.state,
    });
  }
  return res.state;
}

function sendJson(res, statusCode, body) {
  res.writeHead(statusCode, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const GET_ROUTES = {
  "/health": () => [200, { status: "ok" }],
  "/events/verify": () => {
    if (!defaultStore) return [200, { ok: true, count: 0, migrated: 0, headHash: null, states: {} }];
    const result = defaultStore.verify(UNITS);
    return [result.ok ? 200 : 500, result];
  },
  "/events": () => {
    if (!defaultStore) return [200, { count: 0, events: [] }];
    const envelopes = defaultStore.readAll();
    return [200, { count: envelopes.length, events: envelopes }];
  },
};

function handleRequest(req, res) {
  const handler = req.method === "GET" ? GET_ROUTES[req.url] : undefined;
  if (!handler) return sendJson(res, 404, { status: "not_found" });
  try {
    const [status, body] = handler();
    return sendJson(res, status, body);
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message });
  }
}

const server = createServer(handleRequest);
const { host, port } = env;

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  server.listen(port, host, () => console.log(`Listening on http://${host}:${port}`));
}

function maybeCapture(unitDir, state, event, context, expect) {
  if (!env.captureFixtures) return;
  const dir = path.join(unitDir, "fixtures");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${event.type}-${Date.now()}.json`);
  fs.writeFileSync(file, `${JSON.stringify({ state, event, context, expect }, null, 2)}\n`);
}

let shuttingDown = false;
function shutdown(signal) {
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
    clearTimeout(forceTimer);
  });
  server.closeIdleConnections?.();
}

process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));
