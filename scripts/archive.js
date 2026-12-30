// Zero-dependency segmented OAIS archive exporter, clean-room verifier, and safe pruner.
// Format specification lives in FORMAT.md (CC0-1.0 for exported schemas and OAIS metadata).

import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalJson } from "../kernel/validate.js";
import {
  exportSchemaRecord,
  replayLog,
  schemaDigestOf,
  sha256Hex,
  verifyLogIntegrity,
  verifySegment,
} from "../kernel/replay.js";
import { createStorage } from "../shell/storage.js";
import { listUnitDirs } from "./gen.js";

const CC0_NOTICE = [
  "CC0 1.0 Universal (SPDX-License-Identifier: CC0-1.0)",
  "",
  "To the extent possible under law, inscrutableperception has waived all",
  "copyright and related or neighboring rights to the JSON schemas and OAIS",
  "format/archive metadata in this bundle. This work is published for",
  "unrestricted long-term digital preservation, verification, and migration.",
  "",
].join("\n");

let tmpCounter = 0;

function writeFileAtomic(targetPath, contents) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const nonce = randomBytes(4).toString("hex");
  const tmpPath = `${targetPath}.${process.pid}.${++tmpCounter}.${nonce}.tmp`;
  const fd = fs.openSync(tmpPath, "w");
  try {
    fs.writeFileSync(fd, contents, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, targetPath);
}

function sha256File(filePath) {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function formatSegmentId(number) {
  return `seg-${String(number).padStart(4, "0")}`;
}

function ensureBundleMeta(bundleDir, formatDocPath) {
  const schemasDir = path.join(bundleDir, "schemas");
  const segmentsDir = path.join(bundleDir, "segments");
  fs.mkdirSync(schemasDir, { recursive: true });
  fs.mkdirSync(segmentsDir, { recursive: true });

  const cc0Path = path.join(schemasDir, "LICENSE-CC0-1.0.txt");
  if (!fs.existsSync(cc0Path)) writeFileAtomic(cc0Path, CC0_NOTICE);

  const srcFormat = formatDocPath ?? path.resolve(process.cwd(), "FORMAT.md");
  const dstFormat = path.join(bundleDir, "FORMAT.md");
  if (fs.existsSync(srcFormat) && !fs.existsSync(dstFormat)) {
    writeFileAtomic(dstFormat, fs.readFileSync(srcFormat, "utf8"));
  }
}

function readIndex(bundleDir) {
  const indexPath = path.join(bundleDir, "archive-index.json");
  if (!fs.existsSync(indexPath)) {
    return {
      format: "arch-driven-oais-bundle-v1",
      license: "CC0-1.0",
      earliestRetainedSeq: null,
      prunedThroughSeq: 0,
      prunedThroughHash: null,
      segments: [],
      schemaCount: 0,
    };
  }
  return JSON.parse(fs.readFileSync(indexPath, "utf8"));
}

function writeIndex(bundleDir, index) {
  const schemasDir = path.join(bundleDir, "schemas");
  const schemaFiles = fs.existsSync(schemasDir)
    ? fs.readdirSync(schemasDir).filter((f) => /^[0-9a-f]{64}\.json$/.test(f))
    : [];
  const next = {
    ...index,
    format: "arch-driven-oais-bundle-v1",
    license: "CC0-1.0",
    earliestRetainedSeq: index.segments.length > 0 ? index.segments[0].startSeq : null,
    schemaCount: schemaFiles.length,
  };
  writeFileAtomic(path.join(bundleDir, "archive-index.json"), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export function writeDeduplicatedSchema(bundleDir, contract) {
  const record = exportSchemaRecord(contract);
  const digest = record.schemaDigest;
  const target = path.join(bundleDir, "schemas", `${digest}.json`);
  if (!fs.existsSync(target)) {
    writeFileAtomic(target, `${JSON.stringify(record, null, 2)}\n`);
  }
  return record;
}

export function sealSegment({
  bundleDir,
  envelopes,
  contracts = [],
  startSeq = 1,
  anchorPrevHash = null,
  snapshot = {},
  retiredUnits = [],
  segmentId,
  formatDocPath,
} = {}) {
  if (!bundleDir) throw new Error("sealSegment requires bundleDir");
  if (!Array.isArray(envelopes)) throw new Error("sealSegment requires envelopes array");
  const resolvedBundle = path.resolve(bundleDir);
  ensureBundleMeta(resolvedBundle, formatDocPath);

  const index = readIndex(resolvedBundle);
  const nextNum = index.segments.length > 0
    ? Math.max(...index.segments.map((s) => Number.parseInt(s.id.replace(/^seg-/, ""), 10) || 0)) + 1
    : 1;
  const segId = segmentId ?? formatSegmentId(nextNum);
  const finalSegDir = path.join(resolvedBundle, "segments", segId);
  if (fs.existsSync(finalSegDir)) {
    throw new Error(`Refusing to overwrite existing immutable segment: ${segId}`);
  }

  // Deduplicate CC0-1.0 schemas (presentation metadata stripped).
  for (const contract of contracts) {
    writeDeduplicatedSchema(resolvedBundle, contract);
  }

  const schemaRefs = [
    ...new Set(
      envelopes
        .map((e) => e.schemaDigest)
        .filter((d) => typeof d === "string" && /^[0-9a-f]{64}$/.test(d)),
    ),
  ].sort();

  for (const digest of schemaRefs) {
    const schemaPath = path.join(resolvedBundle, "schemas", `${digest}.json`);
    if (!fs.existsSync(schemaPath)) {
      throw new Error(`Missing schema record ${digest} required by segment ${segId}`);
    }
  }

  const endSeq = envelopes.length > 0 ? startSeq + envelopes.length - 1 : startSeq - 1;
  const endHeadHash = envelopes.length > 0 ? envelopes[envelopes.length - 1].entryHash : anchorPrevHash;
  const anchor = {
    format: "arch-driven-anchor-v1",
    license: "CC0-1.0",
    segmentId: segId,
    startSeq,
    anchorPrevHash,
    endSeq,
    endHeadHash,
    snapshot,
    snapshotHash: sha256Hex(snapshot),
    retiredUnits: [...new Set(retiredUnits)].sort(),
    schemaRefs,
  };

  // Write segment atomically into temp dir, then rename into segments/<segId>.
  const nonce = randomBytes(4).toString("hex");
  const tmpSegDir = path.join(resolvedBundle, "segments", `.${segId}.${process.pid}.${++tmpCounter}.${nonce}.tmp`);
  fs.mkdirSync(tmpSegDir, { recursive: true });
  try {
    const anchorPath = path.join(tmpSegDir, "anchor.json");
    const eventsPath = path.join(tmpSegDir, "events.ndjson");
    fs.writeFileSync(anchorPath, `${JSON.stringify(anchor, null, 2)}\n`, "utf8");
    const ndjson = envelopes.map((e) => `${canonicalJson(e)}\n`).join("");
    fs.writeFileSync(eventsPath, ndjson, "utf8");

    const manifestLines = [
      `${sha256File(anchorPath)}  anchor.json`,
      `${sha256File(eventsPath)}  events.ndjson`,
      ...schemaRefs.map((digest) => {
        const schemaPath = path.join(resolvedBundle, "schemas", `${digest}.json`);
        return `${sha256File(schemaPath)}  ../../schemas/${digest}.json`;
      }),
    ];
    fs.writeFileSync(path.join(tmpSegDir, "manifest.sha256"), `${manifestLines.join("\n")}\n`, "utf8");
    fs.renameSync(tmpSegDir, finalSegDir);
  } catch (err) {
    fs.rmSync(tmpSegDir, { recursive: true, force: true });
    throw err;
  }

  const nextSegments = [
    ...index.segments,
    {
      id: segId,
      startSeq,
      endSeq,
      anchorPrevHash,
      endHeadHash,
      snapshotHash: anchor.snapshotHash,
      eventCount: envelopes.length,
      retiredUnits: anchor.retiredUnits,
      schemaRefs,
    },
  ].sort((a, b) => a.startSeq - b.startSeq);

  const nextIndex = writeIndex(resolvedBundle, { ...index, segments: nextSegments });
  return { segmentId: segId, anchor, index: nextIndex };
}

export function exportEnvelopesToBundle({
  envelopes,
  contracts = [],
  units = {},
  bundleDir,
  segmentSize = 0,
  initialSnapshot = {},
  retiredUnits = [],
  formatDocPath,
} = {}) {
  if (!Array.isArray(envelopes)) throw new Error("exportEnvelopesToBundle requires envelopes array");
  const resolvedBundle = path.resolve(bundleDir);
  ensureBundleMeta(resolvedBundle, formatDocPath);

  const schemaMap = {};
  for (const c of contracts) {
    const rec = writeDeduplicatedSchema(resolvedBundle, c);
    schemaMap[rec.schemaDigest] = rec;
  }

  const size = Number.isInteger(segmentSize) && segmentSize > 0 ? segmentSize : Math.max(envelopes.length, 1);
  if (envelopes.length === 0) {
    const sealed = sealSegment({
      bundleDir: resolvedBundle,
      envelopes: [],
      contracts,
      startSeq: 1,
      anchorPrevHash: null,
      snapshot: initialSnapshot,
      retiredUnits,
      formatDocPath,
    });
    return { index: sealed.index, segments: [sealed] };
  }

  const chunks = [];
  for (let i = 0; i < envelopes.length; i += size) {
    chunks.push(envelopes.slice(i, i + size));
  }

  let cursorStates = structuredClone(initialSnapshot);
  let anchorPrevHash = null;
  let startSeq = envelopes[0].seq;
  const sealedSegments = [];

  for (const chunk of chunks) {
    const mode = Object.keys(units).length > 0 ? "live" : "verify-only";
    const res = replayLog(chunk, units, {
      startSeq,
      anchorPrevHash,
      initialStates: cursorStates,
      mode,
      retiredUnits,
      schemas: schemaMap,
    });
    if (!res.ok) {
      throw new Error(`Cannot export corrupt event log at seq ${res.seq}: ${res.error}`);
    }

    const sealed = sealSegment({
      bundleDir: resolvedBundle,
      envelopes: chunk,
      contracts: [],
      startSeq,
      anchorPrevHash,
      snapshot: cursorStates,
      retiredUnits,
      formatDocPath,
    });
    sealedSegments.push(sealed);

    cursorStates = res.states;
    anchorPrevHash = res.headHash;
    startSeq = res.endSeq + 1;
  }

  return { index: sealedSegments[sealedSegments.length - 1].index, segments: sealedSegments };
}

function verifyManifestFile(segDir) {
  const manifestPath = path.join(segDir, "manifest.sha256");
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, error: `missing manifest.sha256 in ${segDir}` };
  }
  const lines = fs.readFileSync(manifestPath, "utf8").split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return { ok: false, error: `empty manifest.sha256 in ${segDir}` };

  for (const line of lines) {
    const match = line.match(/^([0-9a-f]{64})  (.+)$/);
    if (!match) return { ok: false, error: `malformed manifest line: "${line}"` };
    const [, expectedHash, relPath] = match;
    const target = path.resolve(segDir, relPath);
    if (!fs.existsSync(target)) {
      return { ok: false, error: `manifest target missing: ${relPath}` };
    }
    const actualHash = sha256File(target);
    if (actualHash !== expectedHash) {
      return { ok: false, error: `checksum mismatch for ${relPath} (expected ${expectedHash}, got ${actualHash})` };
    }
  }
  return { ok: true, fileCount: lines.length };
}

function readSegmentEvents(eventsPath) {
  const raw = fs.readFileSync(eventsPath, "utf8");
  if (raw.length === 0) return [];
  if (!raw.endsWith("\n")) {
    throw new Error("truncated trailing line in segment events.ndjson");
  }
  return raw.slice(0, -1).split("\n").map((line, i) => {
    try {
      return JSON.parse(line);
    } catch (err) {
      throw new Error(`invalid JSON at segment line ${i + 1}: ${err.message}`);
    }
  });
}

export function verifyBundle(bundleDir, { units = {}, mode = "verify-only", requireSchemas = true } = {}) {
  const resolvedBundle = path.resolve(bundleDir);
  const indexPath = path.join(resolvedBundle, "archive-index.json");
  if (!fs.existsSync(indexPath)) {
    return { ok: false, error: `missing archive-index.json in ${resolvedBundle}` };
  }

  const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  const segmentsMeta = [...(index.segments ?? [])].sort((a, b) => a.startSeq - b.startSeq);
  if (segmentsMeta.length === 0) {
    return {
      ok: true,
      segmentsVerified: 0,
      count: 0,
      liveReplayed: 0,
      retiredVerified: 0,
      migrated: 0,
      earliestRetainedSeq: null,
      prunedThroughSeq: index.prunedThroughSeq ?? 0,
      headHash: index.prunedThroughHash ?? null,
      segments: [],
    };
  }

  let totalEvents = 0;
  let totalLive = 0;
  let totalRetired = 0;
  let totalMigrated = 0;
  let prevMeta = null;
  const segmentResults = [];

  for (const meta of segmentsMeta) {
    const segDir = path.join(resolvedBundle, "segments", meta.id);
    if (!fs.existsSync(segDir)) {
      return { ok: false, segmentId: meta.id, error: `missing segment directory: ${meta.id}` };
    }

    const manifest = verifyManifestFile(segDir);
    if (!manifest.ok) {
      return { ok: false, segmentId: meta.id, error: `${meta.id}: ${manifest.error}` };
    }

    const anchor = JSON.parse(fs.readFileSync(path.join(segDir, "anchor.json"), "utf8"));
    let envelopes;
    try {
      envelopes = readSegmentEvents(path.join(segDir, "events.ndjson"));
    } catch (err) {
      return { ok: false, segmentId: meta.id, error: `${meta.id}: ${err.message}` };
    }

    if (prevMeta) {
      if (anchor.startSeq !== prevMeta.endSeq + 1) {
        return {
          ok: false,
          segmentId: meta.id,
          error: `${meta.id}: discontinuity — expected startSeq ${prevMeta.endSeq + 1}, got ${anchor.startSeq}`,
        };
      }
      if (anchor.anchorPrevHash !== prevMeta.endHeadHash) {
        return {
          ok: false,
          segmentId: meta.id,
          error: `${meta.id}: anchorPrevHash does not link to ${prevMeta.id}.endHeadHash`,
        };
      }
    }

    const schemas = {};
    for (const digest of anchor.schemaRefs ?? []) {
      const schemaPath = path.join(resolvedBundle, "schemas", `${digest}.json`);
      if (fs.existsSync(schemaPath)) {
        schemas[digest] = JSON.parse(fs.readFileSync(schemaPath, "utf8"));
      }
    }

    const res = verifySegment({ anchor, envelopes, schemas, units, mode, requireSchemas });
    if (!res.ok) {
      return { ok: false, segmentId: meta.id, seq: res.seq ?? null, error: `${meta.id}: ${res.error}` };
    }

    totalEvents += res.count;
    totalLive += res.liveReplayed;
    totalRetired += res.retiredVerified;
    totalMigrated += res.migrated;
    segmentResults.push({
      id: meta.id,
      startSeq: anchor.startSeq,
      endSeq: anchor.endSeq,
      count: res.count,
      liveReplayed: res.liveReplayed,
      retiredVerified: res.retiredVerified,
      headHash: res.headHash,
    });
    prevMeta = anchor;
  }

  return {
    ok: true,
    segmentsVerified: segmentResults.length,
    count: totalEvents,
    liveReplayed: totalLive,
    retiredVerified: totalRetired,
    migrated: totalMigrated,
    earliestRetainedSeq: segmentsMeta[0].startSeq,
    prunedThroughSeq: index.prunedThroughSeq ?? 0,
    headHash: prevMeta.endHeadHash,
    segments: segmentResults,
  };
}

export function pruneOldestSegments(bundleDir, { keep = 1, apply = false } = {}) {
  if (!Number.isInteger(keep) || keep < 1) {
    throw new Error("pruneOldestSegments requires keep >= 1 (cannot prune final segment)");
  }
  const resolvedBundle = path.resolve(bundleDir);
  const precheck = verifyBundle(resolvedBundle, { mode: "verify-only" });
  if (!precheck.ok) {
    throw new Error(`Refusing to prune invalid bundle: ${precheck.error}`);
  }

  const index = readIndex(resolvedBundle);
  const ordered = [...index.segments].sort((a, b) => a.startSeq - b.startSeq);
  const dropCount = Math.max(0, ordered.length - keep);
  const toPrune = ordered.slice(0, dropCount);
  const toKeep = ordered.slice(dropCount);

  const retainedRefs = new Set();
  for (const seg of toKeep) {
    for (const digest of seg.schemaRefs ?? []) retainedRefs.add(digest);
  }

  const schemasDir = path.join(resolvedBundle, "schemas");
  const allSchemaFiles = fs.existsSync(schemasDir)
    ? fs.readdirSync(schemasDir).filter((f) => /^[0-9a-f]{64}\.json$/.test(f))
    : [];
  const orphanedSchemas = allSchemaFiles
    .filter((file) => !retainedRefs.has(file.slice(0, 64)))
    .sort();

  const lastPruned = toPrune[toPrune.length - 1] ?? null;
  const nextPrunedThroughSeq = lastPruned ? lastPruned.endSeq : (index.prunedThroughSeq ?? 0);
  const nextPrunedThroughHash = lastPruned ? lastPruned.endHeadHash : (index.prunedThroughHash ?? null);

  if (apply && toPrune.length > 0) {
    for (const seg of toPrune) {
      fs.rmSync(path.join(resolvedBundle, "segments", seg.id), { recursive: true, force: true });
    }
    for (const file of orphanedSchemas) {
      fs.rmSync(path.join(schemasDir, file), { force: true });
    }
    writeIndex(resolvedBundle, {
      ...index,
      prunedThroughSeq: nextPrunedThroughSeq,
      prunedThroughHash: nextPrunedThroughHash,
      segments: toKeep,
    });
  }

  return {
    dryRun: !apply,
    prunedSegments: toPrune.map((s) => s.id),
    keptSegments: toKeep.map((s) => s.id),
    orphanedSchemas,
    retainedSchemaCount: retainedRefs.size,
    nextEarliestRetainedSeq: toKeep.length > 0 ? toKeep[0].startSeq : null,
    nextPrunedThroughSeq,
    nextPrunedThroughHash,
  };
}

export function loadContracts(root = process.cwd()) {
  const contracts = [];
  for (const dir of listUnitDirs(root)) {
    const cp = path.join(dir, "contract.json");
    if (fs.existsSync(cp)) contracts.push(JSON.parse(fs.readFileSync(cp, "utf8")));
  }
  return contracts;
}

export function migrateStore({ fromStore, toStore, contracts = [] }) {
  const envelopes = fromStore.readAll();
  const integrity = verifyLogIntegrity(envelopes);
  if (!integrity.ok) {
    throw new Error(`Refusing to migrate corrupt source store: ${integrity.error}`);
  }
  if (typeof toStore.putSchema === "function") {
    for (const c of contracts) toStore.putSchema(exportSchemaRecord(c));
  }
  if (typeof toStore.appendEnvelope !== "function") {
    throw new Error("Target storage adapter does not support verbatim appendEnvelope()");
  }
  for (const env of envelopes) {
    toStore.appendEnvelope(env);
  }
  const migrated = toStore.readAll();
  const targetHeadHash = migrated.at(-1)?.entryHash ?? null;
  if (targetHeadHash !== integrity.headHash) {
    throw new Error(`Migration headHash mismatch (expected ${integrity.headHash}, got ${targetHeadHash})`);
  }
  return { count: envelopes.length, headHash: targetHeadHash };
}

export function importBundleToStore({ bundleDir, store, units = {} }) {
  const verified = verifyBundle(bundleDir, { units, mode: "verify-only" });
  if (!verified.ok) throw new Error(`Refusing to import invalid bundle: ${verified.error}`);

  const resolvedBundle = path.resolve(bundleDir);
  const index = readIndex(resolvedBundle);
  const schemasDir = path.join(resolvedBundle, "schemas");
  if (typeof store.putSchema === "function" && fs.existsSync(schemasDir)) {
    for (const file of fs.readdirSync(schemasDir).filter((f) => /^[0-9a-f]{64}\.json$/.test(f))) {
      store.putSchema(JSON.parse(fs.readFileSync(path.join(schemasDir, file), "utf8")));
    }
  }
  const segmentsMeta = [...(index.segments ?? [])].sort((a, b) => a.startSeq - b.startSeq);
  if (segmentsMeta.length > 0 && segmentsMeta[0].startSeq === 1 && typeof store.appendEnvelope === "function") {
    for (const meta of segmentsMeta) {
      const segEvents = readSegmentEvents(path.join(resolvedBundle, "segments", meta.id, "events.ndjson"));
      for (const env of segEvents) store.appendEnvelope(env);
    }
    const targetHead = store.readAll().at(-1)?.entryHash ?? null;
    if (targetHead !== verified.headHash) {
      throw new Error(`Imported store headHash mismatch (expected ${verified.headHash}, got ${targetHead})`);
    }
  }
  return verified;
}

function parseFlags(args) {
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = args[i + 1];
    if (next && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return flags;
}

function isMainModule(metaUrl, argv1) {
  if (!argv1) return false;
  try {
    return metaUrl === pathToFileURL(fs.realpathSync(argv1)).href;
  } catch {
    return metaUrl === pathToFileURL(path.resolve(argv1)).href;
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const [cmd, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);

  if (cmd === "export") {
    const dataDir = flags["data-dir"] ?? "data";
    const backend = flags.backend ?? "ndjson";
    const outDir = flags.out ?? "archive-bundle";
    const segmentSize = flags["segment-size"] ? Number.parseInt(flags["segment-size"], 10) : 0;
    const store = createStorage({ backend, dataDir });
    try {
      const envelopes = store.readAll();
      const contracts = loadContracts(process.cwd());
      const wiringPath = path.resolve(process.cwd(), "shell", "wiring.gen.js");
      const wiring = fs.existsSync(wiringPath) ? await import(pathToFileURL(wiringPath).href) : {};
      const res = exportEnvelopesToBundle({
        envelopes,
        contracts,
        units: wiring.UNITS ?? {},
        bundleDir: outDir,
        segmentSize,
      });
      console.log(`Exported ${res.index.segments.length} segment(s) and ${res.index.schemaCount} CC0-1.0 schema(s) to ${outDir}`);
    } finally {
      store.close();
    }
  } else if (cmd === "verify") {
    const bundleDir = flags.bundle ?? "archive-bundle";
    const mode = flags.mode ?? "verify-only";
    const res = verifyBundle(bundleDir, { mode });
    if (!res.ok) {
      console.error(`Archive verification FAILED: ${res.error}`);
      process.exit(1);
    }
    console.log(
      `Archive OK: ${res.segmentsVerified} segment(s), ${res.count} event(s) (liveReplayed=${res.liveReplayed}, retiredVerified=${res.retiredVerified}, prunedThroughSeq=${res.prunedThroughSeq}, headHash=${res.headHash ?? "null"})`,
    );
  } else if (cmd === "prune") {
    const bundleDir = flags.bundle ?? "archive-bundle";
    const keep = flags.keep ? Number.parseInt(flags.keep, 10) : 1;
    const apply = Boolean(flags.apply);
    const res = pruneOldestSegments(bundleDir, { keep, apply });
    const verb = res.dryRun ? "Dry run — would prune" : "Pruned";
    console.log(
      `${verb} ${res.prunedSegments.length} segment(s) [${res.prunedSegments.join(", ")}] and ${res.orphanedSchemas.length} unreferenced schema(s); keeping ${res.keptSegments.length} segment(s) from seq ${res.nextEarliestRetainedSeq ?? "none"}.`,
    );
  } else {
    console.error("Usage: node scripts/archive.js <export|verify|prune> [options]");
    process.exit(1);
  }
}

export { schemaDigestOf };
