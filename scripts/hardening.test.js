import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkSafePattern, validateSchema } from "../kernel/validate.js";
import { ENV_KEYS, loadEnv } from "../shell/env.js";
import { createEventStore } from "../shell/event-store.js";
import { DEFAULT_OUTBOX_MAX_ATTEMPTS, assertStorageAdapter, createStorage, drainOutbox } from "../shell/storage.js";
import { runCheck } from "./check.js";
import { domainOf, findSplitClusters, flagCombos } from "./explore.js";
import { classifyGlobal } from "./gates/gate1.js";
import { extractExportedHandlers, findProcessEnvReads, tokenize } from "./tokenize.js";
import { baseCell, makeRepo } from "./qa-tmp-repo.js";

test("tokenizer handles strings with //, templates, regexes, bracket env reads, and all export styles", () => {
  const src = [
    `const url = "https://example.com/a//b";`,
    `const re = /https:\\/\\/test/gi;`,
    `const tpl = \`prefix \${url} // not a comment\`;`,
    `// real comment process.env.IGNORED`,
    `const x = process["env"];`,
    `export async function alpha() {}`,
    `export const beta = () => {};`,
    `const gamma = () => {}; export { gamma as gamma_out };`,
    `void re; void tpl; void x;`,
  ].join("\n");

  const tokens = tokenize(src);
  assert.ok(tokens.some((t) => t.kind === "string" && t.value === "https://example.com/a//b"));
  assert.ok(tokens.some((t) => t.kind === "regex" && t.raw === "/https:\\/\\/test/gi"));

  const envReads = findProcessEnvReads(src);
  assert.equal(envReads.length, 1);
  assert.equal(envReads[0].prop, "env");

  const handlers = extractExportedHandlers(src);
  assert.deepEqual([...handlers].sort(), ["alpha", "beta", "gamma_out"]);
});

test("gate 1 enforces 3-tier global classifier, read-only VM auto-allow, crypto allowlist, and bracket bypasses", async (t) => {
  // Real bare node:vm contains Date/eval/Intl/Atomics, yet explicit deny MUST still block them.
  assert.equal(classifyGlobal("Date").status, "deny");
  assert.equal(classifyGlobal("eval").status, "deny");
  assert.equal(classifyGlobal("Intl").status, "deny");
  assert.equal(classifyGlobal("Atomics").status, "deny");
  assert.equal(classifyGlobal("Map").status, "allow");
  assert.equal(classifyGlobal("FuturePureIntrinsic", { vmGlobals: new Set(["FuturePureIntrinsic"]) }).status, "vm-advisory");
  assert.equal(classifyGlobal("MysteryHostApi", { vmGlobals: new Set() }).status, "unknown");

  const dir = makeRepo(t, {
    ...baseCell("bypass", {
      core: [
        `export function step() {`,
        `  const r = Math["random"]();`,
        `  const m = process["getBuiltinModule"]("node:fs");`,
        `  const u = MysteryHostApi();`,
        `  void r; void m; void u;`,
        `  return { state: { status: "ok" }, effects: [] };`,
        `}`,
        "",
      ].join("\n"),
    }),
    ...baseCell("vmcell", {
      core: [
        `export function step() {`,
        `  const v = FuturePureIntrinsic();`,
        `  void v;`,
        `  return { state: { status: "ok" }, effects: [] };`,
        `}`,
        "",
      ].join("\n"),
    }),
    "kernel/bad-crypto.js": [
      `import { randomBytes } from "node:crypto";`,
      `export const bad = () => randomBytes(4);`,
      "",
    ].join("\n"),
  });

  const pkgPath = path.join(dir, "package.json");
  const pkgBefore = fs.readFileSync(pkgPath, "utf8");

  const res = await runCheck(dir, { vmGlobals: new Set(["FuturePureIntrinsic"]) });
  const pkgAfter = fs.readFileSync(pkgPath, "utf8");
  assert.equal(pkgAfter, pkgBefore, "read-only node:vm auto-allow must never edit package.json");

  const err = res.errors.join("\n");
  assert.equal(res.ok, false);
  assert.match(err, /forbidden "Math\.random"/);
  assert.match(err, /forbidden "process\.getBuiltinModule"/);
  assert.match(err, /bypass\/core\.js: unknown global "MysteryHostApi"/);
  assert.match(err, /forbidden "non-deterministic crypto" import "randomBytes"/);
  assert.ok(
    res.advisories.some((a) => a.includes(`Auto-allowed VM intrinsic (read-only): cells/vmcell/core.js uses "FuturePureIntrinsic"`)),
    `expected VM advisory in: ${JSON.stringify(res.advisories)}`,
  );
});

test("validateSchema enforces oneOf/anyOf sibling keywords, schema-valued additionalProperties, and regex safety", () => {
  const unionWithSibling = {
    type: "object",
    required: ["kind", "meta"],
    properties: { meta: { type: "string", minLength: 1 } },
    oneOf: [
      { type: "object", required: ["a"], properties: { a: { type: "integer" } } },
      { type: "object", required: ["b"], properties: { b: { type: "boolean" } } },
    ],
  };
  assert.deepEqual(validateSchema(unionWithSibling, { kind: "x", meta: "ok", a: 1 }), []);
  assert.match(validateSchema(unionWithSibling, { kind: "x", a: 1 }).join("; "), /missing key "meta"/);

  const mapSchema = {
    type: "object",
    properties: { fixed: { type: "string" } },
    additionalProperties: { type: "integer", minimum: 0 },
  };
  assert.deepEqual(validateSchema(mapSchema, { fixed: "yes", extra: 5 }), []);
  assert.match(validateSchema(mapSchema, { fixed: "yes", extra: -1 }).join("; "), /expected >= 0/);
  assert.match(validateSchema(mapSchema, { fixed: "yes", extra: "bad" }).join("; "), /expected integer/);

  assert.equal(checkSafePattern("(a+)+$").ok, false);
  assert.equal(checkSafePattern("[unclosed").ok, false);
  assert.equal(checkSafePattern("^[a-z0-9-]+$").ok, true);
});

test("gate 2 catches PII values in fixture strings and event/context mutations", async (t) => {
  const fakeJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
  const dir = makeRepo(t, {
    ...baseCell("pii", {
      fixture: {
        state: {},
        event: { type: "note", body: `reach alice@example.com or ${fakeJwt}` },
        context: {},
      },
    }),
    ...baseCell("mut-event", {
      core: `export function step(_s, event) { event.type = "hacked"; return { state: { status: "ok" }, effects: [] }; }\n`,
      fixture: { state: {}, event: { type: "ping" }, context: { available: {} } },
    }),
  });

  const res = await runCheck(dir);
  const err = res.errors.join("\n");
  assert.equal(res.ok, false);
  assert.match(err, /sensitive value\(s\) in fixture.*email/);
  assert.match(err, /mut-event.*mutated event or context in place/);
});

test("explore upgrades domains, pairwise dep combos, truncation signaling, and baseline-status cluster filtering", () => {
  assert.deepEqual(domainOf({ type: "null" }), [null]);
  const nums = domainOf({ type: "number", minimum: 0, maximum: 1 });
  assert.deepEqual(nums, [0, 0.5, 1]);

  const arrs = domainOf({ type: "array", minItems: 2, maxItems: 2, uniqueItems: true, items: { type: "string", enum: ["x", "y"] } });
  assert.deepEqual(arrs, [["x", "y"]]);

  const patStrs = domainOf({ type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" });
  assert.ok(patStrs.includes("2026-01-01"));

  const combos6 = flagCombos(["d1", "d2", "d3", "d4", "d5", "d6"]);
  // Verify every pair of deps covers all 4 (true/false x true/false) combinations.
  for (let i = 0; i < 6; i++) {
    for (let j = i + 1; j < 6; j++) {
      const seen = new Set(combos6.map((c) => `${c[`d${i + 1}`]}|${c[`d${j + 1}`]}`));
      assert.equal(seen.size, 4, `pair d${i + 1}/d${j + 1} missing combo`);
    }
  }

  // Two unrelated events that both share "ok" must still be detected as separate clusters.
  const trace = new Map([
    ["ev_a", { effects: new Set(["ef_a"]), depsUsed: new Set(), statuses: new Set(["ok"]) }],
    ["ev_b", { effects: new Set(["ef_b"]), depsUsed: new Set(), statuses: new Set(["ok"]) }],
  ]);
  const clusters = findSplitClusters(trace);
  assert.equal(clusters.length, 2);
});

test("pluggable storage adapter enforces contract, O(1) appends, paged reads, concurrent snapshots, and outbox recovery", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "arch-driven-outbox-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  assert.throws(() => assertStorageAdapter({ append() {} }), /missing required method/);
  const store = createStorage({ backend: "ndjson", dataDir: tmp });

  // Append multiple envelopes and verify pagination.
  for (let i = 1; i <= 5; i++) {
    store.append({
      unitId: "counter",
      schemaVersion: 1,
      schemaHash: "h1",
      timestamp: `2026-12-28T00:00:0${i}Z`,
      event: { type: "inc", n: i },
      effects: [],
      state: { status: "ok", total: i },
    });
  }
  const page1 = store.readPage({ afterSeq: 0, limit: 2 });
  assert.equal(page1.items.length, 2);
  assert.equal(page1.total, 5);
  assert.equal(page1.nextCursor, 2);

  // Concurrent snapshot writes must succeed without temp filename collisions.
  await Promise.all(
    Array.from({ length: 10 }, (_, i) => Promise.resolve().then(() => store.writeSnapshot({ version: i }))),
  );
  assert.equal(typeof store.readSnapshot().version, "number");

  // Outbox persist-before-effects + partial failure + restart recovery (effect #2 fails first time, succeeds on retry).
  const store2 = createEventStore(path.join(tmp, "outbox-run"));
  store2.appendWithOutbox({
    unitId: "order",
    schemaVersion: 1,
    schemaHash: "h2",
    timestamp: "2026-12-28T01:00:00Z",
    event: { type: "create" },
    effects: ["ef_one", "ef_two"],
    state: { status: "ok" },
  });

  const executed = [];
  let failTwo = true;
  const handlers = {
    async ef_one(_payload, meta) {
      executed.push({ name: "ef_one", key: meta.idempotencyKey });
      return { ok: true };
    },
    async ef_two(_payload, meta) {
      executed.push({ name: "ef_two", key: meta.idempotencyKey });
      if (failTwo) throw new Error("transient network failure");
      return { ok: true };
    },
  };

  const firstRun = await drainOutbox(store2, handlers, { maxAttempts: 3 });
  assert.equal(firstRun.completed, 1);
  assert.equal(firstRun.failed, 1);
  assert.equal(store2.listOutbox({ status: "completed" }).length, 1);
  assert.equal(store2.listOutbox({ status: "pending" }).length, 1);

  // Simulate restart recovery: ef_one must NOT run a second time; only pending ef_two runs.
  failTwo = false;
  const secondRun = await drainOutbox(store2, handlers, { maxAttempts: 3 });
  assert.equal(secondRun.processed, 1);
  assert.equal(secondRun.completed, 1);
  assert.equal(executed.filter((e) => e.name === "ef_one").length, 1);
  assert.equal(executed.filter((e) => e.name === "ef_two").length, 2);
  assert.equal(store2.listOutbox({ status: "pending" }).length, 0);
  store2.close();
  store.close();
});

test("shell/server.js starts via symlinked path on 127.0.0.1:0 and handles query-string routes cleanly", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "arch-driven-symlink-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dataDir = path.join(tmp, "data");
  const linkDir = path.join(tmp, "current");
  fs.symlinkSync(process.cwd(), linkDir, "dir");

  const child = spawn(process.execPath, [path.join(linkDir, "shell/server.js")], {
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: "0",
      EVENT_LOG_ENABLED: "1",
      DATA_DIR: dataDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    child.kill("SIGTERM");
  });

  const baseUrl = await new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`Server did not start in time. stderr=${stderr}`)), 5000);
    child.stdout.on("data", (chunk) => {
      const m = chunk.toString("utf8").match(/http:\/\/127\.0\.0\.1:\d+/);
      if (m) {
        clearTimeout(timer);
        resolve(m[0]);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early with code ${code}: ${stderr}`));
    });
  });

  const health = await fetch(`${baseUrl}/health?probe=1`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: "ok" });

  const events = await fetch(`${baseUrl}/events?after=0&limit=10`);
  assert.equal(events.status, 200);
  assert.deepEqual(await events.json(), { count: 0, total: 0, nextCursor: null, events: [] });
});

test("env registry stays <= 7 deployment vars, derives captureDir, defaults single-attempt outbox, and advises past cap", async (t) => {
  assert.equal(ENV_KEYS.length, 7);
  assert.ok(!ENV_KEYS.includes("CAPTURE_DIR"));
  assert.ok(!ENV_KEYS.includes("OUTBOX_MAX_ATTEMPTS"));
  assert.equal(DEFAULT_OUTBOX_MAX_ATTEMPTS, 1);

  const localEnv = loadEnv({});
  assert.equal(localEnv.host, "127.0.0.1");
  assert.equal(localEnv.port, 3000);
  assert.equal(localEnv.nodeEnv, "development");
  assert.equal(localEnv.eventLogEnabled, false);
  assert.equal(localEnv.storageBackend, "ndjson");
  assert.equal(localEnv.captureFixtures, false);
  assert.equal(localEnv.captureDir, path.join(localEnv.dataDir, "captures"));
  assert.equal("outboxMaxAttempts" in localEnv, false);

  // Default drainOutbox runs once deterministically: failure moves straight to failed with lastError recorded.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "arch-driven-single-attempt-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const store = createEventStore(tmp);
  store.appendWithOutbox({
    unitId: "demo",
    schemaVersion: 1,
    schemaHash: "h1",
    timestamp: "2026-12-28T02:00:00Z",
    event: { type: "run" },
    effects: ["ef_fail"],
    state: { status: "ok" },
  });
  let calls = 0;
  const run = await drainOutbox(store, {
    async ef_fail() {
      calls++;
      throw new Error("boom");
    },
  });
  assert.equal(calls, 1);
  assert.equal(run.completed, 0);
  assert.equal(run.failed, 1);
  assert.equal(store.listOutbox({ status: "pending" }).length, 0);
  const [failedItem] = store.listOutbox({ status: "failed" });
  assert.equal(failedItem.attempts, 1);
  assert.equal(failedItem.lastError, "boom");
  store.close();

  // Gate 5 emits a non-blocking advisory when shell/env.js registers > 7 entries.
  const dir = makeRepo(t, {
    "shell/env.js": [
      `export const ENV_KEYS = Object.freeze(["A","B","C","D","E","F","G","H"]);`,
      `export const env = {};`,
      "",
    ].join("\n"),
    "shell/server.js": [
      `import { assertSchema, canonicalJson, checkSafePattern, deepFreeze, validateSchema } from "../kernel/validate.js";`,
      `import { UNITS } from "./wiring.gen.js";`,
      `import { append_event } from "./effects.js";`,
      `import { ENV_KEYS, env } from "./env.js";`,
      `import { step as catalogStep } from "../cells/catalog/core.js";`,
      `void assertSchema; void canonicalJson; void checkSafePattern; void deepFreeze; void validateSchema;`,
      `void UNITS; void append_event; void ENV_KEYS; void env; void catalogStep;`,
      "",
    ].join("\n"),
  });
  const res = await runCheck(dir);
  assert.equal(res.ok, true, res.errors.join("\n"));
  assert.ok(
    res.advisories.some((a) => a.startsWith("Too many env vars: shell/env.js registers 8 entries")),
    `expected Too many env vars advisory in: ${JSON.stringify(res.advisories)}`,
  );
});
