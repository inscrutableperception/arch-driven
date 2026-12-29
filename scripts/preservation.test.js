import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalJson } from "../kernel/validate.js";
import {
  exportSchemaRecord,
  replayLog,
  schemaDigestOf,
  sha256Hex,
} from "../kernel/replay.js";
import { createEventStore } from "../shell/event-store.js";
import { isSqliteAvailable } from "../shell/sqlite-store.js";
import { assertStorageAdapter, createStorage, drainOutbox } from "../shell/storage.js";
import {
  exportEnvelopesToBundle,
  importBundleToStore,
  migrateStore,
  pruneOldestSegments,
  verifyBundle,
} from "./archive.js";

test("phase 0: MIT code license, CC0-1.0 specs, and citation metadata are in place", () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8"));
  assert.equal(pkg.license, "MIT");
  assert.deepEqual(pkg.dependencies, {});

  const license = fs.readFileSync(path.resolve("LICENSE"), "utf8");
  assert.match(license, /MIT License/);
  assert.match(license, /inscrutableperception/);
  assert.match(license, /CC0-1\.0/);

  const format = fs.readFileSync(path.resolve("FORMAT.md"), "utf8");
  assert.match(format, /SPDX-License-Identifier: CC0-1\.0/);
  assert.match(format, /anchorPrevHash/);
  assert.match(format, /manifest\.sha256/);

  const preservation = fs.readFileSync(path.resolve("PRESERVATION.md"), "utf8");
  assert.match(preservation, /verify-only/);
  assert.match(preservation, /CC0-1\.0/);

  const citation = fs.readFileSync(path.resolve("CITATION.cff"), "utf8");
  assert.match(citation, /inscrutableperception/);
  assert.match(citation, /license: MIT/);
});

test("phase 1: canonicalJson handles undefined strictly like JSON", () => {
  assert.equal(canonicalJson({ b: 2, a: undefined, c: 1 }), `{"b":2,"c":1}`);
  assert.equal(canonicalJson([1, undefined, () => {}, Symbol("x"), 2]), `[1,null,null,null,2]`);
  assert.equal(canonicalJson({ z: { y: undefined, x: "ok" } }), `{"z":{"x":"ok"}}`);
});

test("phase 1: NDJSON two-phase outbox recovers cleanly from crashes before and after log fsync", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "arch-driven-2pc-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const store = createEventStore(tmp);
  const env1 = store.append({
    unitId: "order",
    schemaVersion: 1,
    schemaHash: "h1",
    timestamp: "2026-12-28T00:00:01Z",
    event: { type: "create" },
    effects: ["notify"],
    state: { status: "ok" },
  });

  // Case A: event committed to events.ndjson, crash happened before staged -> pending promotion.
  // Case B: staged entry written, crash happened BEFORE events.ndjson fsync.
  fs.writeFileSync(
    store.outboxPath,
    JSON.stringify(
      [
        {
          id: "1-0-notify",
          idempotencyKey: "order:1:0:notify",
          seq: 1,
          unitId: "order",
          effectType: "notify",
          payload: "notify",
          status: "staged",
          expectedEntryHash: env1.entryHash,
          attempts: 0,
          lastError: null,
          result: null,
          updatedAt: "2026-12-28T00:00:01Z",
        },
        {
          id: "2-0-orphan",
          idempotencyKey: "order:2:0:orphan",
          seq: 2,
          unitId: "order",
          effectType: "orphan",
          payload: "orphan",
          status: "staged",
          expectedEntryHash: "f".repeat(64),
          attempts: 0,
          lastError: null,
          result: null,
          updatedAt: "2026-12-28T00:00:02Z",
        },
      ],
      null,
      2,
    ),
  );

  // Opening a fresh store instance simulates restart recovery.
  store.close();
  const restarted = createEventStore(tmp);
  const pending = restarted.listOutbox({ status: "pending" });
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, "1-0-notify");
  assert.equal(pending[0].expectedEntryHash, undefined);
  assert.equal(restarted.listOutbox().length, 1, "orphan staged item must be dropped");

  const executed = [];
  const drained = await drainOutbox(restarted, {
    async notify(payload) {
      executed.push(payload);
      return { sent: true };
    },
  });
  assert.equal(drained.completed, 1);
  assert.deepEqual(executed, ["notify"]);
  restarted.close();
});

test("phase 2 & 3: retired-cell verify-only replay, segmented OAIS export, pruning, schema dedup GC, and tamper detection", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "arch-driven-oais-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const legacyContract = {
    id: "legacy",
    version: 1,
    nav: { group: "old", order: 1, label: "Should be stripped" },
    deprecated: { date: "2026-12-01", reason: "Retiring" },
    in: {
      type: "object",
      additionalProperties: false,
      required: ["type", "note"],
      properties: { type: { const: "log" }, note: { type: "string" } },
    },
    out: {
      type: "object",
      additionalProperties: false,
      required: ["status", "count"],
      properties: { status: { const: "ok" }, count: { type: "integer" } },
    },
    effects: [],
    deps: [],
  };

  const activeContract = {
    id: "counter",
    version: 1,
    nav: { group: "main", order: 2, label: "Counter" },
    in: {
      type: "object",
      additionalProperties: false,
      required: ["type", "delta"],
      properties: { type: { const: "add" }, delta: { type: "integer" } },
    },
    out: {
      type: "object",
      additionalProperties: false,
      required: ["status", "total"],
      properties: { status: { const: "ok" }, total: { type: "integer" } },
    },
    effects: [],
    deps: [],
  };

  const legacyDigest = schemaDigestOf(legacyContract);
  const activeDigest = schemaDigestOf(activeContract);
  assert.equal(legacyDigest.length, 64);
  assert.equal(activeDigest.length, 64);
  assert.equal(exportSchemaRecord(legacyContract).nav, undefined, "nav must be stripped from exported schema");
  assert.equal(exportSchemaRecord(legacyContract).license, "CC0-1.0");

  const legacyUnit = {
    ...legacyContract,
    schemaHash: sha256Hex({ in: legacyContract.in, out: legacyContract.out }).slice(0, 16),
    schemaDigest: legacyDigest,
    step(state) {
      return { state: { status: "ok", count: (state.count ?? 0) + 1 }, effects: [] };
    },
  };
  const counterUnit = {
    ...activeContract,
    schemaHash: sha256Hex({ in: activeContract.in, out: activeContract.out }).slice(0, 16),
    schemaDigest: activeDigest,
    step(state, event) {
      return { state: { status: "ok", total: (state.total ?? 0) + event.delta }, effects: [] };
    },
  };

  const dataDir = path.join(tmp, "data");
  const store = createEventStore(dataDir);
  // Segment 1 (seq 1..2): only legacy events (legacy schema should be GC'd after seg-0001 is pruned).
  store.append({
    unitId: "legacy",
    schemaVersion: 1,
    schemaHash: legacyUnit.schemaHash,
    schemaDigest: legacyDigest,
    timestamp: "2026-12-28T00:00:01Z",
    event: { type: "log", note: "first" },
    effects: [],
    state: { status: "ok", count: 1 },
  });
  store.append({
    unitId: "legacy",
    schemaVersion: 1,
    schemaHash: legacyUnit.schemaHash,
    schemaDigest: legacyDigest,
    timestamp: "2026-12-28T00:00:02Z",
    event: { type: "log", note: "second" },
    effects: [],
    state: { status: "ok", count: 2 },
  });
  // Segment 2 (seq 3..4): active counter events.
  store.append({
    unitId: "counter",
    schemaVersion: 1,
    schemaHash: counterUnit.schemaHash,
    schemaDigest: activeDigest,
    timestamp: "2026-12-28T00:00:03Z",
    event: { type: "add", delta: 5 },
    effects: [],
    state: { status: "ok", total: 5 },
  });
  store.append({
    unitId: "counter",
    schemaVersion: 1,
    schemaHash: counterUnit.schemaHash,
    schemaDigest: activeDigest,
    timestamp: "2026-12-28T00:00:04Z",
    event: { type: "add", delta: 7 },
    effects: [],
    state: { status: "ok", total: 12 },
  });
  // Segment 3 (seq 5..6): active counter events continuing anchored state from seg-0002.
  store.append({
    unitId: "counter",
    schemaVersion: 1,
    schemaHash: counterUnit.schemaHash,
    schemaDigest: activeDigest,
    timestamp: "2026-12-28T00:00:05Z",
    event: { type: "add", delta: 3 },
    effects: [],
    state: { status: "ok", total: 15 },
  });
  store.append({
    unitId: "counter",
    schemaVersion: 1,
    schemaHash: counterUnit.schemaHash,
    schemaDigest: activeDigest,
    timestamp: "2026-12-28T00:00:06Z",
    event: { type: "add", delta: 5 },
    effects: [],
    state: { status: "ok", total: 20 },
  });

  const envelopes = store.readAll();
  store.close();

  // Live replay fails if legacy is deleted without retiredUnits / verify-only.
  const failedLive = replayLog(envelopes, { counter: counterUnit });
  assert.equal(failedLive.ok, false);
  assert.match(failedLive.error, /unknown unit "legacy"/);

  // Live replay WITH retiredUnits verifies legacy events in verify-only mode and replays counter live!
  const schemasMap = {
    [legacyDigest]: exportSchemaRecord(legacyContract),
    [activeDigest]: exportSchemaRecord(activeContract),
  };
  const retiredLive = replayLog(envelopes, { counter: counterUnit }, {
    mode: "live",
    retiredUnits: ["legacy"],
    schemas: schemasMap,
  });
  assert.equal(retiredLive.ok, true, retiredLive.error);
  assert.equal(retiredLive.retiredVerified, 2);
  assert.equal(retiredLive.liveReplayed, 4);
  assert.deepEqual(retiredLive.states.counter, { status: "ok", total: 20 });

  // Export into 3 anchored segments (2 events each) and verify clean-room.
  const bundleDir = path.join(tmp, "bundle");
  const exported = exportEnvelopesToBundle({
    envelopes,
    contracts: [legacyContract, activeContract],
    units: { legacy: legacyUnit, counter: counterUnit },
    bundleDir,
    segmentSize: 2,
    retiredUnits: ["legacy"],
  });
  assert.equal(exported.index.segments.length, 3);
  assert.equal(exported.index.schemaCount, 2);

  // Exported schemas must NOT contain UI nav metadata.
  const exportedLegacySchema = JSON.parse(
    fs.readFileSync(path.join(bundleDir, "schemas", `${legacyDigest}.json`), "utf8"),
  );
  assert.equal(exportedLegacySchema.nav, undefined);
  assert.equal(exportedLegacySchema.deprecated, undefined);
  assert.equal(exportedLegacySchema.license, "CC0-1.0");

  // Dry-run prune previews deleting seg-0001 and orphaned legacy schema without touching disk.
  const dryPrune = pruneOldestSegments(bundleDir, { keep: 2, apply: false });
  assert.equal(dryPrune.dryRun, true);
  assert.deepEqual(dryPrune.prunedSegments, ["seg-0001"]);
  assert.deepEqual(dryPrune.orphanedSchemas, [`${legacyDigest}.json`]);
  assert.ok(fs.existsSync(path.join(bundleDir, "segments", "seg-0001")));

  // Apply prune: seg-0001 & unreferenced legacy schema removed; active schema kept because seg-0002 & seg-0003 reference it.
  const applied = pruneOldestSegments(bundleDir, { keep: 2, apply: true });
  assert.equal(applied.dryRun, false);
  assert.equal(fs.existsSync(path.join(bundleDir, "segments", "seg-0001")), false);
  assert.equal(fs.existsSync(path.join(bundleDir, "schemas", `${legacyDigest}.json`)), false);
  assert.equal(fs.existsSync(path.join(bundleDir, "schemas", `${activeDigest}.json`)), true);

  // Verify remaining segments with ZERO app units (clean-room verify-only) AND live counter replay from anchor snapshot!
  const verifiedOnly = verifyBundle(bundleDir, { mode: "verify-only" });
  assert.equal(verifiedOnly.ok, true, verifiedOnly.error);
  assert.equal(verifiedOnly.segmentsVerified, 2);
  assert.equal(verifiedOnly.earliestRetainedSeq, 3);
  assert.equal(verifiedOnly.prunedThroughSeq, 2);
  assert.equal(verifiedOnly.count, 4);

  const verifiedLive = verifyBundle(bundleDir, { units: { counter: counterUnit }, mode: "live" });
  assert.equal(verifiedLive.ok, true, verifiedLive.error);
  assert.equal(verifiedLive.liveReplayed, 4);

  // Verify standalone POSIX sha256sum -c works inside remaining segment directory with zero repo code.
  const seg2Dir = path.join(bundleDir, "segments", "seg-0002");
  try {
    execFileSync("sha256sum", ["-c", "manifest.sha256"], { cwd: seg2Dir, stdio: "pipe" });
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }

  // Tamper rejection: flipping 1 byte inside remaining schema must fail verification loudly.
  const activeSchemaPath = path.join(bundleDir, "schemas", `${activeDigest}.json`);
  const origSchema = fs.readFileSync(activeSchemaPath, "utf8");
  fs.writeFileSync(activeSchemaPath, `${origSchema}\n`);
  const tamperedSchema = verifyBundle(bundleDir, { mode: "verify-only" });
  assert.equal(tamperedSchema.ok, false);
  assert.match(tamperedSchema.error, /checksum mismatch/);
  fs.writeFileSync(activeSchemaPath, origSchema);

  // Tamper rejection: modifying anchor snapshot hash fails verification loudly.
  const seg3AnchorPath = path.join(bundleDir, "segments", "seg-0003", "anchor.json");
  const origAnchor = fs.readFileSync(seg3AnchorPath, "utf8");
  const badAnchor = JSON.parse(origAnchor);
  badAnchor.snapshot.counter.total = 999;
  fs.writeFileSync(seg3AnchorPath, `${JSON.stringify(badAnchor, null, 2)}\n`);
  const tamperedAnchor = verifyBundle(bundleDir, { mode: "verify-only" });
  assert.equal(tamperedAnchor.ok, false);
  assert.match(tamperedAnchor.error, /checksum mismatch/);
  fs.writeFileSync(seg3AnchorPath, origAnchor);
});

test("phase 4: built-in node:sqlite adapter preserves ACID outbox, single-file portability, and identical headHash", async (t) => {
  assert.equal(isSqliteAvailable(), true, `expected built-in node:sqlite on Node ${process.version}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "arch-driven-sqlite-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const ndjsonStore = createStorage({ backend: "ndjson", dataDir: path.join(tmp, "ndjson") });
  const sqliteStore = createStorage({ backend: "sqlite", dataDir: path.join(tmp, "sqlite") });
  assertStorageAdapter(ndjsonStore);
  assertStorageAdapter(sqliteStore);

  const contract = {
    id: "counter",
    version: 1,
    in: { type: "object", required: ["type", "n"], properties: { type: { const: "inc" }, n: { type: "integer" } }, additionalProperties: false },
    out: { type: "object", required: ["status", "total"], properties: { status: { const: "ok" }, total: { type: "integer" } }, additionalProperties: false },
    effects: ["audit"],
    deps: [],
  };
  const digest = schemaDigestOf(contract);
  const hash = sha256Hex({ in: contract.in, out: contract.out }).slice(0, 16);

  ndjsonStore.appendWithOutbox({
    unitId: "counter",
    schemaVersion: 1,
    schemaHash: hash,
    schemaDigest: digest,
    timestamp: "2026-12-28T00:00:01Z",
    event: { type: "inc", n: 2 },
    effects: ["audit"],
    state: { status: "ok", total: 2 },
  });
  ndjsonStore.append({
    unitId: "counter",
    schemaVersion: 1,
    schemaHash: hash,
    schemaDigest: digest,
    timestamp: "2026-12-28T00:00:02Z",
    event: { type: "inc", n: 3 },
    effects: [],
    state: { status: "ok", total: 5 },
  });

  // Migrate NDJSON -> SQLite preserving verbatim headHash and deduplicated CC0-1.0 schemas.
  const mig = migrateStore({ fromStore: ndjsonStore, toStore: sqliteStore, contracts: [contract] });
  assert.equal(mig.count, 2);
  assert.equal(sqliteStore.listSchemas().length, 1);
  assert.equal(sqliteStore.listSchemas()[0].license, "CC0-1.0");
  assert.equal(sqliteStore.readPage({ afterSeq: 0, limit: 1 }).nextCursor, 1);

  sqliteStore.writeSnapshot({ total: 5 });
  assert.deepEqual(sqliteStore.readSnapshot(), { total: 5 });

  // Export SQLite -> OAIS bundle -> fresh NDJSON store and prove identical headHash!
  const bundleDir = path.join(tmp, "bundle-from-sqlite");
  exportEnvelopesToBundle({
    envelopes: sqliteStore.readAll(),
    contracts: [contract],
    bundleDir,
    segmentSize: 1,
  });
  const roundTripNdjson = createStorage({ backend: "ndjson", dataDir: path.join(tmp, "ndjson-roundtrip") });
  const imported = importBundleToStore({ bundleDir, store: roundTripNdjson });
  assert.equal(imported.headHash, mig.headHash);
  assert.equal(roundTripNdjson.readAll().at(-1).entryHash, mig.headHash);

  // Confirm ACID appendWithOutbox & drainOutbox on SQLite directly.
  const sql2 = createStorage({ backend: "sqlite", dataDir: path.join(tmp, "sqlite-outbox") });
  sql2.appendWithOutbox({
    unitId: "counter",
    schemaVersion: 1,
    schemaHash: hash,
    schemaDigest: digest,
    timestamp: "2026-12-28T00:00:03Z",
    event: { type: "inc", n: 1 },
    effects: ["audit"],
    state: { status: "ok", total: 1 },
  });
  const drained = await drainOutbox(sql2, { async audit() { return { ok: true }; } });
  assert.equal(drained.completed, 1);
  assert.equal(sql2.listOutbox({ status: "completed" }).length, 1);

  sql2.close();
  ndjsonStore.close();
  sqliteStore.close();
  roundTripNdjson.close();

  // Single portable file: no WAL/SHM sidecars left after close.
  const files = fs.readdirSync(path.join(tmp, "sqlite")).sort();
  assert.deepEqual(files, ["archive.sqlite"]);
});
