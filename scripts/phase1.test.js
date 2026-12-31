import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createEventStore } from "../shell/event-store.js";
import { createSqliteStore } from "../shell/sqlite-store.js";
import { withFileLock } from "../shell/fs-durability.js";
import {
  DEFAULT_OUTBOX_MAX_ATTEMPTS,
  assertStorageAdapter,
  createStorage,
  drainOutbox,
} from "../shell/storage.js";
import { createShutdownHandler, loadUnitState, runRecoverOutbox } from "../shell/runtime.js";

function spawnServer(dataDir, backend = "ndjson", extraEnv = {}) {
  const child = spawn(process.execPath, [path.resolve("shell/server.js")], {
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: "0",
      EVENT_LOG_ENABLED: "1",
      STORAGE_BACKEND: backend,
      DATA_DIR: dataDir,
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`Server boot timeout: ${stderr}`)), 5000);
    child.stdout.on("data", (chunk) => {
      const m = chunk.toString("utf8").match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve({ child, baseUrl: m[0], port: Number(m[1]) });
      }
    });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early (${code}): ${stderr}`));
    });
  });
}

function rawGet(port, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: reqPath, method: "GET" }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c.toString("utf8"); });
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("phase 1: malformed GET // returns 400 without crashing, invalid schema returns 400, and concurrent submits serialize", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "arch-p1-http-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const { child, baseUrl, port } = await spawnServer(dataDir, "ndjson");
  t.after(() => child.kill("SIGTERM"));

  const badUrl = await rawGet(port, "//");
  assert.equal(badUrl.status, 400);

  const health = await fetch(`${baseUrl}/health`);
  assert.equal(health.status, 200);

  const badSchema = await fetch(`${baseUrl}/transcript/submit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ artifactId: "q1", choice: 5 }),
  });
  assert.equal(badSchema.status, 400);

  const submits = await Promise.all(
    Array.from({ length: 5 }, () =>
      fetch(`${baseUrl}/transcript/submit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ artifactId: "q1", choice: "b" }),
      }).then((r) => r.json()),
    ),
  );
  const attempts = submits.map((r) => r.state.attempts).sort((a, b) => a - b);
  assert.deepEqual(attempts, [1, 2, 3, 3, 3]);

  const verified = await (await fetch(`${baseUrl}/events/verify`)).json();
  assert.equal(verified.ok, true, verified.error);
  assert.equal(verified.count, 8);
});

test("phase 1: concurrent drains run each effect once and lease recovery refunds interrupted attempts on both backends", async (t) => {
  assert.equal(DEFAULT_OUTBOX_MAX_ATTEMPTS, 1);

  for (const backend of ["ndjson", "sqlite"]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `arch-p1-outbox-${backend}-`));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = createStorage({ backend, dataDir: dir });
    assertStorageAdapter(store);

    store.appendWithOutbox({
      unitId: "demo",
      schemaVersion: 1,
      schemaHash: "h1",
      timestamp: "2026-01-01T00:00:00.000Z",
      event: { type: "go" },
      effects: [
        { type: "ef_a", payload: { n: 1 } },
        { type: "ef_b", payload: { n: 2 } },
      ],
      state: { status: "ok" },
    });

    const runs = [];
    const handlers = {
      async ef_a(payload) {
        await new Promise((r) => setTimeout(r, 15));
        runs.push({ type: "ef_a", payload });
        return { ok: true };
      },
      async ef_b(payload) {
        await new Promise((r) => setTimeout(r, 15));
        runs.push({ type: "ef_b", payload });
        return { ok: true };
      },
    };

    const [d1, d2] = await Promise.all([
      drainOutbox(store, handlers),
      drainOutbox(store, handlers),
    ]);
    assert.equal(d1.completed + d2.completed, 2, `${backend}: expected exactly 2 completed runs`);
    assert.equal(runs.length, 2, `${backend}: overlapping drains must not execute an effect twice`);
    assert.deepEqual(runs.find((r) => r.type === "ef_a").payload, { n: 1 });

    // Simulate a crash leaving an item running with an expired lease.
    store.appendWithOutbox({
      unitId: "demo",
      schemaVersion: 1,
      schemaHash: "h1",
      timestamp: "2026-01-01T00:01:00.000Z",
      event: { type: "crash" },
      effects: [{ type: "ef_crash", payload: { id: 9 } }],
      state: { status: "ok" },
    });
    const [crashItem] = store.listOutbox({ status: "pending" });
    const claimed = store.claimOutbox(crashItem.id, { leaseMs: 1000, now: "2026-01-01T00:01:00.000Z" });
    assert.equal(claimed.status, "running");
    assert.equal(claimed.attempts, 1);

    // Before lease expiry: recovery does not touch it.
    assert.equal(store.recoverStaleOutbox({ now: "2026-01-01T00:01:00.500Z" }).length, 0);

    // After lease expiry: requeued to pending with interrupted attempt refunded (attempts: 0, recoveryCount: 1).
    const requeued = store.recoverStaleOutbox({ now: "2026-01-01T00:01:05.000Z" });
    assert.equal(requeued.length, 1);
    assert.equal(requeued[0].status, "pending");
    assert.equal(requeued[0].attempts, 0);
    assert.equal(requeued[0].recoveryCount, 1);

    // Second crash past maxRecoveries=1 marks item failed instead of infinite looping.
    store.claimOutbox(crashItem.id, { leaseMs: 1000, now: "2026-01-01T00:01:10.000Z" });
    const exhausted = store.recoverStaleOutbox({ now: "2026-01-01T00:01:20.000Z", maxRecoveries: 1 });
    assert.equal(exhausted[0].status, "failed");
    assert.match(exhausted[0].lastError, /max crash recoveries/i);

    store.close();
  }
});

test("phase 1: NDJSON stale lock recovery, torn-tail quarantine, corrupt outbox rejection, and fail-closed loadUnitState", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arch-p1-ndjson-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Dead PID lock file is recovered automatically.
  const lockPath = path.join(dir, ".events.lock");
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, createdAt: Date.now(), token: "dead" }));
  const val = withFileLock(lockPath, () => 42);
  assert.equal(val, 42);
  assert.equal(fs.existsSync(lockPath), false);

  // Torn trailing line is quarantined aside and valid history remains readable & appendable.
  const store = createEventStore(dir);
  const env1 = store.append({
    unitId: "transcript",
    schemaVersion: 2,
    schemaHash: "d22370b868fc50c4",
    timestamp: "2026-01-01T00:00:00.000Z",
    event: { type: "reset" },
    effects: [],
    state: { status: "ok", attempts: 0, grade: "idle", passed: false, lastScore: 0 },
  });
  fs.appendFileSync(store.logPath, '{"seq":2,"broken');
  const env2 = store.append({
    unitId: "transcript",
    schemaVersion: 2,
    schemaHash: "d22370b868fc50c4",
    timestamp: "2026-01-01T00:00:01.000Z",
    event: { type: "reset" },
    effects: [],
    state: { status: "ok", attempts: 0, grade: "idle", passed: false, lastScore: 0 },
  });
  assert.equal(env2.seq, 2);
  assert.equal(env2.prevHash, env1.entryHash);
  const tails = fs.readdirSync(dir).filter((f) => f.endsWith(".tail"));
  assert.equal(tails.length, 1);

  // Non-array outbox JSON throws loudly instead of silently overwriting with [].
  fs.writeFileSync(store.outboxPath, '{"not":"an-array"}');
  assert.throws(() => store.listOutbox(), /expected JSON array/);

  // loadUnitState fails closed on corrupt event log.
  fs.writeFileSync(store.logPath, "not json\n");
  assert.throws(() => loadUnitState(store, "transcript"), (err) => err.statusCode === 500);
  store.close();
});

test("phase 1: SQLite enforces synchronous=EXTRA, rejects unknown meta.format, and migrates legacy outbox table", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arch-p1-sqlite-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const legacyDbPath = path.join(dir, "archive.sqlite");
  const rawDb = new DatabaseSync(legacyDbPath);
  rawDb.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta (key, value) VALUES ('format', 'arch-driven-sqlite-v1');
    CREATE TABLE events (
      seq INTEGER PRIMARY KEY, unit_id TEXT NOT NULL, schema_version INTEGER NOT NULL,
      schema_hash TEXT NOT NULL, schema_digest TEXT, timestamp TEXT NOT NULL,
      event_json TEXT NOT NULL, effects_json TEXT NOT NULL, prev_hash TEXT,
      state_hash TEXT NOT NULL, entry_hash TEXT NOT NULL
    );
    CREATE TABLE outbox (
      id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE,
      seq INTEGER NOT NULL REFERENCES events(seq) ON DELETE CASCADE,
      unit_id TEXT NOT NULL, effect_type TEXT NOT NULL, payload_json TEXT NOT NULL,
      status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT, result_json TEXT, updated_at TEXT NOT NULL
    );
  `);
  rawDb.close();

  const migrated = createSqliteStore(dir);
  migrated.appendWithOutbox({
    unitId: "demo",
    schemaVersion: 1,
    schemaHash: "h1",
    timestamp: "2026-01-01T00:00:00.000Z",
    event: { type: "x" },
    effects: [{ type: "ef", payload: {} }],
    state: { status: "ok" },
  });
  const [item] = migrated.listOutbox({ status: "pending" });
  assert.equal(item.recoveryCount, 0);
  assert.equal(item.leaseUntil, null);
  migrated.close();

  const inspectDb = new DatabaseSync(legacyDbPath);
  assert.equal(inspectDb.prepare("PRAGMA journal_mode").get().journal_mode.toLowerCase(), "delete");
  inspectDb.exec("PRAGMA synchronous = EXTRA;");
  assert.equal(inspectDb.prepare("PRAGMA synchronous").get().synchronous, 3);
  inspectDb.prepare("UPDATE meta SET value = 'wrong-format-v99' WHERE key = 'format'").run();
  inspectDb.close();

  assert.throws(() => createSqliteStore(dir), /Unsupported SQLite archive format/);
});

test("phase 1: shutdown waits for in-flight drain before closing store", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arch-p1-shutdown-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStorage({ backend: "sqlite", dataDir: dir });

  let storeClosedAt = null;
  let drainFinishedAt = null;
  let closeResolve;
  const closedPromise = new Promise((r) => { closeResolve = r; });
  const wrappedStore = {
    close() {
      storeClosedAt = Date.now();
      store.close();
      closeResolve();
    },
  };
  const fakeServer = {
    close(cb) {
      Promise.resolve().then(() => cb());
    },
    closeIdleConnections() {},
  };

  const shutdown = createShutdownHandler(fakeServer, wrappedStore, {
    waitForDrain: async () => {
      await new Promise((r) => setTimeout(r, 30));
      drainFinishedAt = Date.now();
    },
  });
  shutdown("SIGTERM");
  await closedPromise;
  assert.ok(drainFinishedAt !== null && storeClosedAt !== null);
  assert.ok(storeClosedAt >= drainFinishedAt, "store must close only after in-flight drains complete");

  // Also verify runRecoverOutbox handles null store cleanly.
  const empty = await runRecoverOutbox(null);
  assert.equal(empty.recovered, 0);
  assert.equal(empty.processed, 0);
});
