// Zero-dependency NDJSON event-log adapter implementing the shell storage interface.
// Features cached head hash/seq for O(1) steady-state appends, fsync durability,
// collision-free atomic snapshot/outbox writes, paginated reads, and outbox persistence.

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { canonicalJson } from "../kernel/validate.js";
import { createEnvelope, replayLog, verifyLogIntegrity } from "../kernel/replay.js";

const LOG_FILENAME = "events.ndjson";
const SNAPSHOT_FILENAME = "snapshot.json";
const OUTBOX_FILENAME = "outbox.json";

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

function appendLineDurable(targetPath, line) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const fd = fs.openSync(targetPath, "a");
  try {
    fs.writeFileSync(fd, line, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function createEventStore(dataDir) {
  const resolvedDir = path.resolve(dataDir);
  const logPath = path.join(resolvedDir, LOG_FILENAME);
  const snapshotPath = path.join(resolvedDir, SNAPSHOT_FILENAME);
  const outboxPath = path.join(resolvedDir, OUTBOX_FILENAME);

  // Cached log tip for O(1) appends; invalidated whenever file size/mtime differs.
  let cachedTip = null; // { seq, headHash, size, mtimeMs }

  function readAll() {
    if (!fs.existsSync(logPath)) return [];
    const raw = fs.readFileSync(logPath, "utf8");
    if (raw.length === 0) return [];
    if (!raw.endsWith("\n")) {
      const approxSeq = raw.split(/\r?\n/).length;
      throw new Error(`Corrupt event log at seq ${approxSeq}: truncated trailing line (missing newline)`);
    }

    const lines = raw.slice(0, -1).split("\n");
    const envelopes = [];
    for (let i = 0; i < lines.length; i++) {
      const seq = i + 1;
      const line = lines[i];
      if (line.trim().length === 0) {
        throw new Error(`Corrupt event log at seq ${seq}: unexpected blank line`);
      }
      try {
        envelopes.push(JSON.parse(line));
      } catch (err) {
        throw new Error(`Corrupt event log at seq ${seq}: invalid JSON (${err.message})`);
      }
    }
    return envelopes;
  }

  function reconcileOutbox() {
    if (!fs.existsSync(outboxPath)) return [];
    const all = readOutboxAll();
    const staged = all.filter((item) => item.status === "staged");
    if (staged.length === 0) return all;

    let bySeq = new Map();
    if (fs.existsSync(logPath)) {
      const envelopes = readAll();
      bySeq = new Map(envelopes.map((e) => [e.seq, e]));
    }

    const next = [];
    let changed = false;
    for (const item of all) {
      if (item.status !== "staged") {
        next.push(item);
        continue;
      }
      changed = true;
      const env = bySeq.get(item.seq);
      if (env && env.entryHash === item.expectedEntryHash) {
        const { expectedEntryHash: _drop, ...committed } = item;
        next.push({ ...committed, status: "pending" });
      }
      // If event was never fsynced to events.ndjson, drop orphan staged entry cleanly.
    }
    if (changed) writeOutboxAll(next);
    return next;
  }

  function ensureTip() {
    if (!fs.existsSync(logPath)) {
      cachedTip = { seq: 0, headHash: null, size: 0, mtimeMs: 0 };
      reconcileOutbox();
      return cachedTip;
    }
    const stat = fs.statSync(logPath);
    if (cachedTip && cachedTip.size === stat.size && cachedTip.mtimeMs === stat.mtimeMs) {
      return cachedTip;
    }
    const existing = readAll();
    const integrity = verifyLogIntegrity(existing);
    if (!integrity.ok) {
      throw new Error(`Refusing to append to corrupt event log: ${integrity.error}`);
    }
    cachedTip = { seq: integrity.count, headHash: integrity.headHash, size: stat.size, mtimeMs: stat.mtimeMs };
    reconcileOutbox();
    return cachedTip;
  }

  function readOutboxAll() {
    if (!fs.existsSync(outboxPath)) return [];
    const parsed = JSON.parse(fs.readFileSync(outboxPath, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  }

  function writeOutboxAll(items) {
    writeFileAtomic(outboxPath, `${JSON.stringify(items, null, 2)}\n`);
  }

  function append({ unitId, schemaVersion, schemaHash, schemaDigest, timestamp, event, effects, state }) {
    const tip = ensureTip();
    const envelope = createEnvelope({
      seq: tip.seq + 1,
      unitId,
      schemaVersion,
      schemaHash,
      schemaDigest,
      timestamp,
      event,
      effects,
      prevHash: tip.headHash,
      state,
    });
    appendLineDurable(logPath, `${canonicalJson(envelope)}\n`);
    const stat = fs.statSync(logPath);
    cachedTip = { seq: envelope.seq, headHash: envelope.entryHash, size: stat.size, mtimeMs: stat.mtimeMs };
    return envelope;
  }

  function appendWithOutbox({ unitId, schemaVersion, schemaHash, schemaDigest, timestamp, event, effects = [], state, outboxItems }) {
    const tip = ensureTip();
    const rawItems = Array.isArray(outboxItems) ? outboxItems : effects;
    const envelope = createEnvelope({
      seq: tip.seq + 1,
      unitId,
      schemaVersion,
      schemaHash,
      schemaDigest,
      timestamp,
      event,
      effects,
      prevHash: tip.headHash,
      state,
    });

    if (rawItems.length === 0) {
      appendLineDurable(logPath, `${canonicalJson(envelope)}\n`);
      const stat = fs.statSync(logPath);
      cachedTip = { seq: envelope.seq, headHash: envelope.entryHash, size: stat.size, mtimeMs: stat.mtimeMs };
      return { envelope, outbox: [] };
    }

    // Two-phase crash-atomic commit: stage outbox items BEFORE fsyncing the event log,
    // then promote staged -> pending. reconcileOutbox() recovers cleanly from any crash point.
    const existing = readOutboxAll();
    const staged = rawItems.map((ef, index) => {
      const effectType = typeof ef === "string" ? ef : ef.type;
      const effectPayload = typeof ef === "string" ? ef : (ef.payload ?? {});
      return {
        id: `${envelope.seq}-${index}-${effectType}`,
        idempotencyKey: `${unitId}:${envelope.seq}:${index}:${effectType}`,
        seq: envelope.seq,
        unitId,
        effectType,
        payload: effectPayload,
        status: "staged",
        expectedEntryHash: envelope.entryHash,
        attempts: 0,
        lastError: null,
        result: null,
        updatedAt: timestamp,
      };
    });
    writeOutboxAll([...existing, ...staged]);

    appendLineDurable(logPath, `${canonicalJson(envelope)}\n`);
    const stat = fs.statSync(logPath);
    cachedTip = { seq: envelope.seq, headHash: envelope.entryHash, size: stat.size, mtimeMs: stat.mtimeMs };

    const created = staged.map(({ expectedEntryHash: _drop, ...item }) => ({
      ...item,
      status: "pending",
    }));
    writeOutboxAll([...existing, ...created]);
    return { envelope, outbox: created };
  }

  function readPage({ afterSeq = 0, limit = 100 } = {}) {
    const safeAfter = Number.isInteger(afterSeq) && afterSeq >= 0 ? afterSeq : 0;
    const safeLimit = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 500) : 100;
    const all = readAll();
    const filtered = all.filter((e) => e.seq > safeAfter);
    const items = filtered.slice(0, safeLimit);
    const nextCursor = filtered.length > safeLimit && items.length > 0 ? items[items.length - 1].seq : null;
    return { items, total: all.length, nextCursor };
  }

  function listOutbox({ status, limit = 100 } = {}) {
    const safeLimit = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 500) : 100;
    const all = reconcileOutbox();
    const filtered = status
      ? all.filter((item) => item.status === status)
      : all.filter((item) => item.status !== "staged");
    return filtered.slice(0, safeLimit);
  }

  function markOutbox(id, status, { incrementAttempts = false, error, result, updatedAt = new Date().toISOString() } = {}) {
    const all = readOutboxAll();
    const idx = all.findIndex((item) => item.id === id);
    if (idx === -1) throw new Error(`Unknown outbox item: ${id}`);
    const cur = all[idx];
    const next = {
      ...cur,
      status,
      attempts: incrementAttempts ? cur.attempts + 1 : cur.attempts,
      lastError: error !== undefined ? error : cur.lastError,
      result: result !== undefined ? result : cur.result,
      updatedAt,
    };
    all[idx] = next;
    writeOutboxAll(all);
    return next;
  }

  function writeSnapshot(snapshot) {
    writeFileAtomic(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`);
    return snapshotPath;
  }

  function readSnapshot() {
    if (!fs.existsSync(snapshotPath)) return null;
    return JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
  }

  function verify(units, options = {}) {
    try {
      const envelopes = readAll();
      return replayLog(envelopes, units, options);
    } catch (err) {
      return { ok: false, seq: null, error: err.message };
    }
  }

  function appendEnvelope(envelope) {
    const tip = ensureTip();
    const check = verifyLogIntegrity([envelope], { startSeq: tip.seq + 1, anchorPrevHash: tip.headHash });
    if (!check.ok) {
      throw new Error(`Refusing to import invalid envelope: ${check.error}`);
    }
    appendLineDurable(logPath, `${canonicalJson(envelope)}\n`);
    const stat = fs.statSync(logPath);
    cachedTip = { seq: envelope.seq, headHash: envelope.entryHash, size: stat.size, mtimeMs: stat.mtimeMs };
    return envelope;
  }

  function close() {
    cachedTip = null;
  }

  return Object.freeze({
    dataDir: resolvedDir,
    logPath,
    snapshotPath,
    outboxPath,
    append,
    appendEnvelope,
    appendWithOutbox,
    readAll,
    readPage,
    listOutbox,
    markOutbox,
    writeSnapshot,
    readSnapshot,
    verify,
    close,
  });
}
