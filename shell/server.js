import fs from "node:fs";
import path from "node:path";
import { createServer } from "node:http";
import { assertSchema } from "../kernel/validate.js";
import { UNITS, ALL_EFFECTS } from "./wiring.gen.js";
import * as effects from "./effects.js";

const ALLOWED_EFFECTS = new Set(ALL_EFFECTS);

export function dispatch(
  unitId,
  event,
  { prevState = {}, available = { transcript: true } } = {},
) {
  const unit = Object.hasOwn(UNITS, unitId) ? UNITS[unitId] : null;
  if (!unit || typeof unit.step !== "function") {
    throw new Error(`Unknown unit: ${unitId}`);
  }

  const context = { available };
  assertSchema(unit.in, event, `${unitId}.in`);
  const res = unit.step(prevState, event, context);
  assertSchema(unit.out, res.state, `${unitId}.out`);
  maybeCapture(path.resolve("cells", unitId), prevState, event, context, res);
  const unitEffects = new Set(unit.effects ?? []);

  for (const ef of res.effects ?? []) {
    const name = typeof ef === "string" ? ef : ef.type;
    if (!unitEffects.has(name)) {
      throw new Error(`Cell "${unitId}" emitted undeclared effect: ${name}`);
    }
    if (!ALLOWED_EFFECTS.has(name) || !Object.hasOwn(effects, name)) {
      throw new Error(`Missing or undeclared effect handler: ${name}`);
    }
    effects[name](ef);
  }
  return res.state;
}

const server = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
    return;
  }

  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ status: "not_found" }));
});

const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 3000);

if (import.meta.url === `file://${process.argv[1]}`) {
  server.listen(port, host, () => {
    console.log(`Listening on http://${host}:${port}`);
  });
}

function maybeCapture(unitDir, state, event, context, expect) {
  if (process.env.NODE_ENV === "production" || process.env.CAPTURE_FIXTURES !== "1") return;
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
