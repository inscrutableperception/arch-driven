import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { schemaDigestOf, sha256Hex } from "../kernel/replay.js";
import { createStorage } from "../shell/storage.js";
import {
  exportEnvelopesToBundle,
  importBundleToStore,
  migrateStore,
  parseFlags,
  pruneOldestSegments,
  verifyBundle,
} from "./archive.js";

test("phase 3: strict parseFlags rejects unknown flags, boolean values, and supports --key=value", () => {
  assert.deepEqual(parseFlags("export", ["--data-dir=./d", "--segment-size", "10"]), {
    "data-dir": "./d",
    "segment-size": "10",
  });
  assert.deepEqual(parseFlags("prune", ["--bundle", "b", "--apply"]), { bundle: "b", apply: true });
  assert.throws(() => parseFlags("prune", ["--apply", "false"]), /does not accept a value/);
  assert.throws(() => parseFlags("prune", ["--apply=false"]), /does not accept a value/);
  assert.throws(() => parseFlags("verify", ["--bogus"]), /Unknown flag/);
  assert.throws(() => parseFlags("export", ["positional"]), /Unexpected positional/);
});

test("phase 3: resumable export, pruned-bundle import refusal, unindexed segment detection, and resumable migration", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "arch-p3-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const contract = {
    id: "counter",
    version: 1,
    in: { type: "object", additionalProperties: false, required: ["type", "n"], properties: { type: { const: "add" }, n: { type: "integer" } } },
    out: { type: "object", additionalProperties: false, required: ["status", "total"], properties: { status: { const: "ok" }, total: { type: "integer" } } },
    effects: [],
    deps: [],
  };
  const digest = schemaDigestOf(contract);
  const hash = sha256Hex({ in: contract.in, out: contract.out }).slice(0, 16);

  const srcDir = path.join(tmp, "src");
  const srcStore = createStorage({ backend: "ndjson", dataDir: srcDir });
  srcStore.append({ unitId: "counter", schemaVersion: 1, schemaHash: hash, schemaDigest: digest, timestamp: "2026-01-01T00:00:01.000Z", event: { type: "add", n: 1 }, effects: [], state: { status: "ok", total: 1 } });
  srcStore.append({ unitId: "counter", schemaVersion: 1, schemaHash: hash, schemaDigest: digest, timestamp: "2026-01-01T00:00:02.000Z", event: { type: "add", n: 2 }, effects: [], state: { status: "ok", total: 3 } });
  srcStore.writeSnapshot({ total: 3 });

  const bundleDir = path.join(tmp, "bundle");
  exportEnvelopesToBundle({ envelopes: srcStore.readAll().slice(0, 1), contracts: [contract], bundleDir, segmentSize: 1 });
  const resumed = exportEnvelopesToBundle({ envelopes: srcStore.readAll(), contracts: [contract], bundleDir, segmentSize: 1 });
  assert.equal(resumed.index.segments.length, 2);
  assert.equal(verifyBundle(bundleDir).ok, true);

  // Detect unindexed segment directory on disk.
  const ghostDir = path.join(bundleDir, "segments", "seg-9999");
  fs.mkdirSync(ghostDir, { recursive: true });
  const withGhost = verifyBundle(bundleDir);
  assert.equal(withGhost.ok, false);
  assert.match(withGhost.error, /unindexed segment/);
  fs.rmSync(ghostDir, { recursive: true, force: true });

  // Prune oldest segment and confirm import refuses silent zero-event import without allowPartial.
  pruneOldestSegments(bundleDir, { keep: 1, apply: true });
  const dstImport = createStorage({ backend: "sqlite", dataDir: path.join(tmp, "imp") });
  assert.throws(() => importBundleToStore({ bundleDir, store: dstImport }), /pruned bundle/i);
  importBundleToStore({ bundleDir, store: dstImport, allowPartial: true });
  assert.equal(dstImport.listSchemas().length, 1);
  dstImport.close();

  // Resumable migration preserves snapshot and avoids duplicating existing envelopes.
  const dstMig = createStorage({ backend: "sqlite", dataDir: path.join(tmp, "mig") });
  dstMig.appendEnvelope(srcStore.readAll()[0]);
  const migRes = migrateStore({ fromStore: srcStore, toStore: dstMig, contracts: [contract] });
  assert.equal(migRes.count, 2);
  assert.equal(migRes.resumedFromSeq, 1);
  assert.deepEqual(dstMig.readSnapshot(), { total: 3 });

  srcStore.close();
  dstMig.close();
});
