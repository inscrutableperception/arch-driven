// Zero-dependency segmented OAIS archive exporter, clean-room verifier, safe pruner, and migrator.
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
import { fsyncDir, writeFileAtomic } from "../shell/fs-durability.js";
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

const HEX64_FILE_RE = /^[0-9a-f]{64}\.json$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
let tmpCounter = 0;

function writeDurableRaw(filePath, contents) {
  const fd = fs.openSync(filePath, "w");
  try {
    fs.writeFileSync(fd, contents, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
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
  if (!fs.existsSync(dstFormat)) {
    if (!fs.existsSync(srcFormat)) throw new Error(`Missing required FORMAT.md specification: ${srcFormat}`);
    writeFileAtomic(dstFormat, fs.readFileSync(srcFormat, "utf8"));
  }
  fsyncDir(schemasDir);
  fsyncDir(segmentsDir);
  fsyncDir(bundleDir);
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
    ? fs.readdirSync(schemasDir).filter((f) => HEX64_FILE_RE.test(f))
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
  if (fs.existsSync(target)) {
    const existing = JSON.parse(fs.readFileSync(target, "utf8"));
    const actualDigest = schemaDigestOf(existing);
    if (actualDigest !== digest) {
      throw new Error(`Existing schema file ${digest}.json is corrupt (computed digest ${actualDigest})`);
    }
    return record;
  }
  writeFileAtomic(target, `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

function segmentMetaFromAnchor(anchor) {
  return {
    id: anchor.segmentId,
    startSeq: anchor.startSeq,
    endSeq: anchor.endSeq,
    anchorPrevHash: anchor.anchorPrevHash,
    endHeadHash: anchor.endHeadHash,
    snapshotHash: anchor.snapshotHash,
    eventCount: anchor.endSeq >= anchor.startSeq ? anchor.endSeq - anchor.startSeq + 1 : 0,
    retiredUnits: anchor.retiredUnits,
    schemaRefs: anchor.schemaRefs,
  };
}

function loadSegmentSchemas(bundleDir, anchor) {
  const schemas = {};
  for (const digest of anchor.schemaRefs ?? []) {
    const schemaPath = path.join(bundleDir, "schemas", `${digest}.json`);
    if (fs.existsSync(schemaPath)) schemas[digest] = JSON.parse(fs.readFileSync(schemaPath, "utf8"));
  }
  return schemas;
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
  const segmentsDir = path.join(resolvedBundle, "segments");
  const finalSegDir = path.join(segmentsDir, segId);

  if (fs.existsSync(finalSegDir)) {
    const alreadyIndexed = index.segments.some((s) => s.id === segId);
    if (alreadyIndexed) throw new Error(`Refusing to overwrite existing immutable segment: ${segId}`);
    const manifest = verifyManifestFile(resolvedBundle, finalSegDir);
    if (!manifest.ok) throw new Error(`Unindexed corrupt segment ${segId}: ${manifest.error}`);
    const existingAnchor = JSON.parse(fs.readFileSync(path.join(finalSegDir, "anchor.json"), "utf8"));
    const nextSegments = [...index.segments, segmentMetaFromAnchor(existingAnchor)].sort((a, b) => a.startSeq - b.startSeq);
    const recoveredIndex = writeIndex(resolvedBundle, { ...index, segments: nextSegments });
    return { segmentId: segId, anchor: existingAnchor, index: recoveredIndex, recovered: true };
  }

  for (const contract of contracts) writeDeduplicatedSchema(resolvedBundle, contract);

  const schemaRefs = [...new Set(envelopes.map((e) => e.schemaDigest).filter((d) => typeof d === "string" && HEX64_RE.test(d)))].sort();
  for (const digest of schemaRefs) {
    if (!fs.existsSync(path.join(resolvedBundle, "schemas", `${digest}.json`))) {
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

  const nonce = randomBytes(4).toString("hex");
  const tmpSegDir = path.join(segmentsDir, `.${segId}.${process.pid}.${++tmpCounter}.${nonce}.tmp`);
  fs.mkdirSync(tmpSegDir, { recursive: true });
  try {
    const anchorPath = path.join(tmpSegDir, "anchor.json");
    const eventsPath = path.join(tmpSegDir, "events.ndjson");
    writeDurableRaw(anchorPath, `${JSON.stringify(anchor, null, 2)}\n`);
    writeDurableRaw(eventsPath, envelopes.map((e) => `${canonicalJson(e)}\n`).join(""));

    const manifestLines = [
      `${sha256File(anchorPath)}  anchor.json`,
      `${sha256File(eventsPath)}  events.ndjson`,
      ...schemaRefs.map((digest) => `${sha256File(path.join(resolvedBundle, "schemas", `${digest}.json`))}  ../../schemas/${digest}.json`),
    ];
    writeDurableRaw(path.join(tmpSegDir, "manifest.sha256"), `${manifestLines.join("\n")}\n`);
    fsyncDir(tmpSegDir);
    fs.renameSync(tmpSegDir, finalSegDir);
    fsyncDir(segmentsDir);
  } catch (err) {
    fs.rmSync(tmpSegDir, { recursive: true, force: true });
    throw err;
  }

  const nextSegments = [...index.segments, segmentMetaFromAnchor(anchor)].sort((a, b) => a.startSeq - b.startSeq);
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

  const existingIndex = readIndex(resolvedBundle);
  const schemaMap = {};
  for (const c of contracts) {
    const rec = writeDeduplicatedSchema(resolvedBundle, c);
    schemaMap[rec.schemaDigest] = rec;
  }

  let toExport = envelopes;
  let cursorStates = structuredClone(initialSnapshot);
  let anchorPrevHash = null;
  let startSeq = envelopes.length > 0 ? envelopes[0].seq : 1;

  if (existingIndex.segments.length > 0) {
    const check = verifyBundle(resolvedBundle, { units, mode: "verify-only" });
    if (!check.ok) throw new Error(`Refusing to resume into invalid bundle: ${check.error}`);
    const lastSeg = [...existingIndex.segments].sort((a, b) => a.startSeq - b.startSeq).at(-1);
    const resumeIdx = envelopes.findIndex((e) => e.seq === lastSeg.endSeq);
    if (resumeIdx === -1 || envelopes[resumeIdx].entryHash !== lastSeg.endHeadHash) {
      throw new Error(`Refusing to overwrite non-empty bundle: input does not continue from ${lastSeg.id} (seq ${lastSeg.endSeq})`);
    }
    toExport = envelopes.slice(resumeIdx + 1);
    if (toExport.length === 0) return { index: existingIndex, segments: [], resumed: true };
    const lastAnchor = JSON.parse(fs.readFileSync(path.join(resolvedBundle, "segments", lastSeg.id, "anchor.json"), "utf8"));
    const lastEvents = readSegmentEvents(path.join(resolvedBundle, "segments", lastSeg.id, "events.ndjson"));
    const lastReplay = verifySegment({
      anchor: lastAnchor,
      envelopes: lastEvents,
      schemas: loadSegmentSchemas(resolvedBundle, lastAnchor),
      units,
      mode: Object.keys(units).length > 0 ? "live" : "verify-only",
    });
    if (!lastReplay.ok) throw new Error(`Cannot compute resume snapshot from ${lastSeg.id}: ${lastReplay.error}`);
    cursorStates = lastReplay.states;
    anchorPrevHash = lastSeg.endHeadHash;
    startSeq = lastSeg.endSeq + 1;
  }

  const size = Number.isInteger(segmentSize) && segmentSize > 0 ? segmentSize : Math.max(toExport.length, 1);
  if (toExport.length === 0) {
    const sealed = sealSegment({
      bundleDir: resolvedBundle,
      envelopes: [],
      contracts,
      startSeq: 1,
      anchorPrevHash: null,
      snapshot: cursorStates,
      retiredUnits,
      formatDocPath,
    });
    return { index: sealed.index, segments: [sealed] };
  }

  const sealedSegments = [];
  for (let i = 0; i < toExport.length; i += size) {
    const chunk = toExport.slice(i, i + size);
    const mode = Object.keys(units).length > 0 ? "live" : "verify-only";
    const res = replayLog(chunk, units, { startSeq, anchorPrevHash, initialStates: cursorStates, mode, retiredUnits, schemas: schemaMap });
    if (!res.ok) throw new Error(`Cannot export corrupt event log at seq ${res.seq}: ${res.error}`);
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

function verifyManifestFile(bundleDir, segDir) {
  const manifestPath = path.join(segDir, "manifest.sha256");
  if (!fs.existsSync(manifestPath)) return { ok: false, error: `missing manifest.sha256 in ${segDir}` };
  const lines = fs.readFileSync(manifestPath, "utf8").split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return { ok: false, error: `empty manifest.sha256 in ${segDir}` };

  const seenPaths = new Set();
  for (const line of lines) {
    const match = line.match(/^([0-9a-f]{64})  (.+)$/);
    if (!match) return { ok: false, error: `malformed manifest line: "${line}"` };
    const [, expectedHash, relPath] = match;
    const target = path.resolve(segDir, relPath);
    const relToBundle = path.relative(bundleDir, target);
    if (relToBundle.startsWith("..") || path.isAbsolute(relToBundle)) {
      return { ok: false, error: `manifest path escapes bundle root: ${relPath}` };
    }
    if (!fs.existsSync(target)) return { ok: false, error: `manifest target missing: ${relPath}` };
    const actualHash = sha256File(target);
    if (actualHash !== expectedHash) {
      return { ok: false, error: `checksum mismatch for ${relPath} (expected ${expectedHash}, got ${actualHash})` };
    }
    seenPaths.add(relPath);
  }
  for (const req of ["anchor.json", "events.ndjson"]) {
    if (!seenPaths.has(req)) return { ok: false, error: `manifest.sha256 missing required entry: ${req}` };
  }
  return { ok: true, fileCount: lines.length };
}

function readSegmentEvents(eventsPath) {
  const raw = fs.readFileSync(eventsPath, "utf8");
  if (raw.length === 0) return [];
  if (!raw.endsWith("\n")) throw new Error("truncated trailing line in segment events.ndjson");
  return raw.slice(0, -1).split("\n").map((line, i) => {
    try {
      return JSON.parse(line);
    } catch (err) {
      throw new Error(`invalid JSON at segment line ${i + 1}: ${err.message}`);
    }
  });
}

function checkIndexMatchesAnchor(meta, anchor, eventCount) {
  if (anchor.segmentId !== meta.id) return `anchor.segmentId "${anchor.segmentId}" != index "${meta.id}"`;
  if (anchor.startSeq !== meta.startSeq) return `anchor.startSeq ${anchor.startSeq} != index ${meta.startSeq}`;
  if (anchor.endSeq !== meta.endSeq) return `anchor.endSeq ${anchor.endSeq} != index ${meta.endSeq}`;
  if (anchor.anchorPrevHash !== meta.anchorPrevHash) return "anchorPrevHash mismatch between index and anchor";
  if (anchor.endHeadHash !== meta.endHeadHash) return "endHeadHash mismatch between index and anchor";
  if (anchor.snapshotHash !== meta.snapshotHash) return "snapshotHash mismatch between index and anchor";
  if (meta.eventCount !== undefined && meta.eventCount !== eventCount) {
    return `eventCount mismatch (index=${meta.eventCount}, actual=${eventCount})`;
  }
  if (canonicalJson(anchor.retiredUnits ?? []) !== canonicalJson(meta.retiredUnits ?? [])) {
    return "retiredUnits mismatch between index and anchor";
  }
  if (canonicalJson(anchor.schemaRefs ?? []) !== canonicalJson(meta.schemaRefs ?? [])) {
    return "schemaRefs mismatch between index and anchor";
  }
  return null;
}

export function verifyBundle(bundleDir, { units = {}, mode = "verify-only", requireSchemas = true } = {}) {
  const resolvedBundle = path.resolve(bundleDir);
  const indexPath = path.join(resolvedBundle, "archive-index.json");
  if (!fs.existsSync(indexPath)) return { ok: false, error: `missing archive-index.json in ${resolvedBundle}` };

  const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  const segmentsMeta = [...(index.segments ?? [])].sort((a, b) => a.startSeq - b.startSeq);
  const segmentsDir = path.join(resolvedBundle, "segments");
  const indexedIds = new Set(segmentsMeta.map((s) => s.id));
  if (indexedIds.size !== segmentsMeta.length) return { ok: false, error: "duplicate segment id in archive-index.json" };

  if (fs.existsSync(segmentsDir)) {
    const diskSegs = fs.readdirSync(segmentsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith("."))
      .map((d) => d.name);
    const unindexed = diskSegs.filter((name) => !indexedIds.has(name)).sort();
    if (unindexed.length > 0) return { ok: false, error: `unindexed segment directory(ies) on disk: ${unindexed.join(", ")}` };
  }

  if (segmentsMeta.length === 0) {
    return {
      ok: true, segmentsVerified: 0, count: 0, liveReplayed: 0, retiredVerified: 0, migrated: 0,
      earliestRetainedSeq: null, prunedThroughSeq: index.prunedThroughSeq ?? 0,
      headHash: index.prunedThroughHash ?? null, segments: [],
    };
  }

  const prunedSeq = index.prunedThroughSeq ?? 0;
  const prunedHash = index.prunedThroughHash ?? null;
  let totalEvents = 0, totalLive = 0, totalRetired = 0, totalMigrated = 0;
  let prevMeta = null;
  let prevStates = null;
  const segmentResults = [];

  for (const meta of segmentsMeta) {
    const segDir = path.join(segmentsDir, meta.id);
    if (!fs.existsSync(segDir)) return { ok: false, segmentId: meta.id, error: `missing segment directory: ${meta.id}` };

    const manifest = verifyManifestFile(resolvedBundle, segDir);
    if (!manifest.ok) return { ok: false, segmentId: meta.id, error: `${meta.id}: ${manifest.error}` };

    const anchor = JSON.parse(fs.readFileSync(path.join(segDir, "anchor.json"), "utf8"));
    let envelopes;
    try {
      envelopes = readSegmentEvents(path.join(segDir, "events.ndjson"));
    } catch (err) {
      return { ok: false, segmentId: meta.id, error: `${meta.id}: ${err.message}` };
    }

    const metaErr = checkIndexMatchesAnchor(meta, anchor, envelopes.length);
    if (metaErr) return { ok: false, segmentId: meta.id, error: `${meta.id}: ${metaErr}` };

    if (!prevMeta) {
      if (anchor.startSeq !== prunedSeq + 1) {
        return { ok: false, segmentId: meta.id, error: `${meta.id}: startSeq ${anchor.startSeq} does not follow prunedThroughSeq ${prunedSeq}` };
      }
      if (anchor.anchorPrevHash !== prunedHash) {
        return { ok: false, segmentId: meta.id, error: `${meta.id}: anchorPrevHash does not link to prunedThroughHash` };
      }
    } else {
      if (anchor.startSeq !== prevMeta.endSeq + 1) {
        return { ok: false, segmentId: meta.id, error: `${meta.id}: discontinuity — expected startSeq ${prevMeta.endSeq + 1}, got ${anchor.startSeq}` };
      }
      if (anchor.anchorPrevHash !== prevMeta.endHeadHash) {
        return { ok: false, segmentId: meta.id, error: `${meta.id}: anchorPrevHash does not link to ${prevMeta.id}.endHeadHash` };
      }
      if (mode === "live" && prevStates !== null && sha256Hex(prevStates) !== anchor.snapshotHash) {
        return { ok: false, segmentId: meta.id, error: `${meta.id}: anchor snapshot does not match prior segment final state` };
      }
    }

    const schemas = loadSegmentSchemas(resolvedBundle, anchor);
    const res = verifySegment({ anchor, envelopes, schemas, units, mode, requireSchemas });
    if (!res.ok) return { ok: false, segmentId: meta.id, seq: res.seq ?? null, error: `${meta.id}: ${res.error}` };

    totalEvents += res.count;
    totalLive += res.liveReplayed;
    totalRetired += res.retiredVerified;
    totalMigrated += res.migrated;
    segmentResults.push({
      id: meta.id, startSeq: anchor.startSeq, endSeq: anchor.endSeq, count: res.count,
      liveReplayed: res.liveReplayed, retiredVerified: res.retiredVerified, headHash: res.headHash,
    });
    prevMeta = anchor;
    prevStates = mode === "live" ? res.states : null;
  }

  return {
    ok: true, segmentsVerified: segmentResults.length, count: totalEvents,
    liveReplayed: totalLive, retiredVerified: totalRetired, migrated: totalMigrated,
    earliestRetainedSeq: segmentsMeta[0].startSeq, prunedThroughSeq: prunedSeq,
    headHash: prevMeta.endHeadHash, segments: segmentResults,
  };
}

export function pruneOldestSegments(bundleDir, { keep = 1, apply = false } = {}) {
  if (!Number.isInteger(keep) || keep < 1) {
    throw new Error("pruneOldestSegments requires keep >= 1 (cannot prune final segment)");
  }
  const resolvedBundle = path.resolve(bundleDir);
  const precheck = verifyBundle(resolvedBundle, { mode: "verify-only" });
  if (!precheck.ok) throw new Error(`Refusing to prune invalid bundle: ${precheck.error}`);

  const index = readIndex(resolvedBundle);
  const ordered = [...index.segments].sort((a, b) => a.startSeq - b.startSeq);
  const dropCount = Math.max(0, ordered.length - keep);
  const toPrune = ordered.slice(0, dropCount);
  const toKeep = ordered.slice(dropCount);

  // Derive retained schemaRefs from each kept segment's verified anchor.json.
  const retainedRefs = new Set();
  for (const seg of toKeep) {
    const anchor = JSON.parse(fs.readFileSync(path.join(resolvedBundle, "segments", seg.id, "anchor.json"), "utf8"));
    for (const digest of anchor.schemaRefs ?? []) retainedRefs.add(digest);
  }

  const schemasDir = path.join(resolvedBundle, "schemas");
  const allSchemaFiles = fs.existsSync(schemasDir) ? fs.readdirSync(schemasDir).filter((f) => HEX64_FILE_RE.test(f)) : [];
  const orphanedSchemas = allSchemaFiles.filter((file) => !retainedRefs.has(file.slice(0, 64))).sort();

  const lastPruned = toPrune[toPrune.length - 1] ?? null;
  const nextPrunedThroughSeq = lastPruned ? lastPruned.endSeq : (index.prunedThroughSeq ?? 0);
  const nextPrunedThroughHash = lastPruned ? lastPruned.endHeadHash : (index.prunedThroughHash ?? null);

  if (apply && toPrune.length > 0) {
    // Commit updated index durably BEFORE deleting pruned segments/schemas so crashes leave a consistent index.
    writeIndex(resolvedBundle, { ...index, prunedThroughSeq: nextPrunedThroughSeq, prunedThroughHash: nextPrunedThroughHash, segments: toKeep });
    const segmentsDir = path.join(resolvedBundle, "segments");
    for (const seg of toPrune) fs.rmSync(path.join(segmentsDir, seg.id), { recursive: true, force: true });
    fsyncDir(segmentsDir);
    for (const file of orphanedSchemas) fs.rmSync(path.join(schemasDir, file), { force: true });
    fsyncDir(schemasDir);
  }

  return {
    dryRun: !apply, prunedSegments: toPrune.map((s) => s.id), keptSegments: toKeep.map((s) => s.id),
    orphanedSchemas, retainedSchemaCount: retainedRefs.size,
    nextEarliestRetainedSeq: toKeep.length > 0 ? toKeep[0].startSeq : null,
    nextPrunedThroughSeq, nextPrunedThroughHash,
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
  if (!integrity.ok) throw new Error(`Refusing to migrate corrupt source store: ${integrity.error}`);
  if (typeof toStore.putSchema === "function") {
    if (typeof fromStore.listSchemas === "function") {
      for (const rec of fromStore.listSchemas()) toStore.putSchema(rec);
    }
    for (const c of contracts) toStore.putSchema(exportSchemaRecord(c));
  }
  if (typeof toStore.appendEnvelope !== "function") {
    throw new Error("Target storage adapter does not support verbatim appendEnvelope()");
  }
  const existing = toStore.readAll();
  let startIndex = 0;
  if (existing.length > 0) {
    const tail = existing.at(-1);
    const match = envelopes.findIndex((e) => e.seq === tail.seq && e.entryHash === tail.entryHash);
    if (match === -1) throw new Error(`Target store diverges from source at seq ${tail.seq}`);
    startIndex = match + 1;
  }
  for (let i = startIndex; i < envelopes.length; i++) toStore.appendEnvelope(envelopes[i]);
  const snapshot = typeof fromStore.readSnapshot === "function" ? fromStore.readSnapshot() : null;
  if (snapshot !== null && typeof toStore.writeSnapshot === "function") toStore.writeSnapshot(snapshot);
  const migrated = toStore.readAll();
  const targetHeadHash = migrated.at(-1)?.entryHash ?? null;
  if (targetHeadHash !== integrity.headHash) {
    throw new Error(`Migration headHash mismatch (expected ${integrity.headHash}, got ${targetHeadHash})`);
  }
  return { count: envelopes.length, headHash: targetHeadHash, resumedFromSeq: startIndex > 0 ? existing.at(-1).seq : 0 };
}

export function importBundleToStore({ bundleDir, store, units = {}, allowPartial = false }) {
  const verified = verifyBundle(bundleDir, { units, mode: "verify-only" });
  if (!verified.ok) throw new Error(`Refusing to import invalid bundle: ${verified.error}`);

  const resolvedBundle = path.resolve(bundleDir);
  const index = readIndex(resolvedBundle);
  const segmentsMeta = [...(index.segments ?? [])].sort((a, b) => a.startSeq - b.startSeq);
  if (segmentsMeta.length > 0 && segmentsMeta[0].startSeq !== 1 && !allowPartial) {
    throw new Error(
      `Refusing to import pruned bundle starting at seq ${segmentsMeta[0].startSeq} into store (pass allowPartial: true to import schemas only)`,
    );
  }
  const schemasDir = path.join(resolvedBundle, "schemas");
  if (typeof store.putSchema === "function" && fs.existsSync(schemasDir)) {
    for (const file of fs.readdirSync(schemasDir).filter((f) => HEX64_FILE_RE.test(f))) {
      store.putSchema(JSON.parse(fs.readFileSync(path.join(schemasDir, file), "utf8")));
    }
  }
  if (segmentsMeta.length > 0 && segmentsMeta[0].startSeq === 1 && typeof store.appendEnvelope === "function") {
    for (const meta of segmentsMeta) {
      for (const env of readSegmentEvents(path.join(resolvedBundle, "segments", meta.id, "events.ndjson"))) {
        store.appendEnvelope(env);
      }
    }
    const targetHead = store.readAll().at(-1)?.entryHash ?? null;
    if (targetHead !== verified.headHash) {
      throw new Error(`Imported store headHash mismatch (expected ${verified.headHash}, got ${targetHead})`);
    }
  }
  return verified;
}

const CMD_FLAGS = Object.freeze({
  export: { value: new Set(["data-dir", "backend", "out", "segment-size"]), bool: new Set() },
  verify: { value: new Set(["bundle", "mode"]), bool: new Set() },
  prune: { value: new Set(["bundle", "keep"]), bool: new Set(["apply"]) },
});

export function parseFlags(cmd, args) {
  const spec = Object.hasOwn(CMD_FLAGS, cmd) ? CMD_FLAGS[cmd] : null;
  if (!spec) throw new Error(`Unknown command: ${cmd}`);
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!token.startsWith("--")) throw new Error(`Unexpected positional argument: ${token}`);
    const eq = token.indexOf("=");
    const key = eq === -1 ? token.slice(2) : token.slice(2, eq);
    const hasInlineVal = eq !== -1;
    const inlineVal = hasInlineVal ? token.slice(eq + 1) : undefined;
    if (spec.bool.has(key)) {
      if (hasInlineVal) throw new Error(`Boolean flag --${key} does not accept a value`);
      const next = args[i + 1];
      if (next && !next.startsWith("--")) throw new Error(`Boolean flag --${key} does not accept a value ("${next}")`);
      flags[key] = true;
    } else if (spec.value.has(key)) {
      const val = hasInlineVal ? inlineVal : args[++i];
      if (val === undefined || val.length === 0 || (!hasInlineVal && val.startsWith("--"))) {
        throw new Error(`Flag --${key} requires a value`);
      }
      flags[key] = val;
    } else {
      throw new Error(`Unknown flag for ${cmd}: --${key}`);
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
  let flags;
  try {
    flags = parseFlags(cmd, rest);
  } catch (err) {
    console.error(`${err.message}\nUsage: node scripts/archive.js <export|verify|prune> [options]`);
    process.exit(1);
  }

  const wiringPath = path.resolve(process.cwd(), "shell", "wiring.gen.js");
  const wiring = fs.existsSync(wiringPath) ? await import(pathToFileURL(wiringPath).href) : {};

  if (cmd === "export") {
    const dataDir = flags["data-dir"] ?? "data";
    if (!fs.existsSync(dataDir)) {
      console.error(`Export failed: data directory does not exist: ${dataDir}`);
      process.exit(1);
    }
    const backend = flags.backend ?? "ndjson";
    const outDir = flags.out ?? "archive-bundle";
    const segmentSize = flags["segment-size"] ? Number.parseInt(flags["segment-size"], 10) : 0;
    const store = createStorage({ backend, dataDir });
    try {
      const envelopes = store.readAll();
      const historical = typeof store.listSchemas === "function" ? store.listSchemas() : [];
      const contracts = [...historical, ...loadContracts(process.cwd())];
      const res = exportEnvelopesToBundle({
        envelopes, contracts, units: wiring.UNITS ?? {}, retiredUnits: wiring.RETIRED_UNITS ?? [],
        bundleDir: outDir, segmentSize,
      });
      console.log(`Exported ${res.index.segments.length} segment(s) and ${res.index.schemaCount} CC0-1.0 schema(s) to ${outDir}`);
    } finally {
      store.close();
    }
  } else if (cmd === "verify") {
    const bundleDir = flags.bundle ?? "archive-bundle";
    const mode = flags.mode ?? "verify-only";
    const res = verifyBundle(bundleDir, { units: mode === "live" ? (wiring.UNITS ?? {}) : {}, mode });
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
  }
}

export { schemaDigestOf };
