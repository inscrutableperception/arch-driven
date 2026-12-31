// Zero-dependency NDJSON event-log adapter implementing the shell storage interface.
// Features cross-process stale-recovering file locking, torn-tail quarantine, directory fsync,
// cached head tip, collision-free atomic writes, two-phase outbox, and leased crash recovery.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { canonicalJson } from "../kernel/validate.js";
import { createEnvelope, replayLog, verifyLogIntegrity } from "../kernel/replay.js";
import { appendLineDurable, fsyncDir, withFileLock, writeFileAtomic } from "./fs-durability.js";
import {
  DEFAULT_LEASE_MS,
  DEFAULT_MAX_RECOVERIES,
  applyMarkOutbox,
  buildOutboxItem,
  clampLimit,
  clampPageArgs,
  computeLeaseUntil,
  computeRecoveryUpdate,
} from "./outbox-helpers.js";

const LOG_FILENAME = "events.ndjson";
const SNAPSHOT_FILENAME = "snapshot.json";
const OUTBOX_FILENAME = "outbox.json";
const LOCK_FILENAME = ".events.lock";

export function createEventStore(dataDir) {
  const resolvedDir = path.resolve(dataDir);
  const logPath = path.join(resolvedDir, LOG_FILENAME);
  const snapshotPath = path.join(resolvedDir, SNAPSHOT_FILENAME);
  const outboxPath = path.join(resolvedDir, OUTBOX_FILENAME);
  const lockPath = path.join(resolvedDir, LOCK_FILENAME);
  let cachedTip = null;

  const withLock = (fn) => withFileLock(lockPath, fn);
  const updateTip = (envelope) => {
    const stat = fs.statSync(logPath);
    cachedTip = { seq: envelope.seq, headHash: envelope.entryHash, size: stat.size, mtimeMs: stat.mtimeMs };
  };

  function recoverTornTail() {
    if (!fs.existsSync(logPath)) return;
    const raw = fs.readFileSync(logPath);
    if (raw.length === 0 || raw[raw.length - 1] === 0x0a) return;
    const lastNl = raw.lastIndexOf(0x0a);
    const keepLen = lastNl === -1 ? 0 : lastNl + 1;
    const tail = raw.subarray(keepLen);
    const stamp = Date.now();
    const tailPath = path.join(resolvedDir, `events.corrupt-${stamp}-${randomBytes(3).toString("hex")}.tail`);
    writeFileAtomic(tailPath, tail.toString("utf8"));
    const fd = fs.openSync(logPath, "r+");
    try {
      fs.ftruncateSync(fd, keepLen);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fsyncDir(resolvedDir);
    cachedTip = null;
  }

  function readAll() {
    if (!fs.existsSync(logPath)) return [];
    const raw = fs.readFileSync(logPath, "utf8");
    if (raw.length === 0) return [];
    if (!raw.endsWith("\n")) {
      throw new Error(`Corrupt event log at seq ${raw.split(/\r?\n/).length}: truncated trailing line (missing newline)`);
    }
    return raw.slice(0, -1).split("\n").map((line, i) => {
      if (line.trim().length === 0) throw new Error(`Corrupt event log at seq ${i + 1}: unexpected blank line`);
      try {
        return JSON.parse(line);
      } catch (err) {
        throw new Error(`Corrupt event log at seq ${i + 1}: invalid JSON (${err.message})`);
      }
    });
  }

  function readOutboxAll() {
    if (!fs.existsSync(outboxPath)) return [];
    const parsed = JSON.parse(fs.readFileSync(outboxPath, "utf8"));
    if (!Array.isArray(parsed)) throw new Error("Corrupt outbox.json: expected JSON array");
    return parsed;
  }

  const writeOutboxAll = (items) => writeFileAtomic(outboxPath, `${JSON.stringify(items, null, 2)}\n`);

  function reconcileOutbox() {
    recoverTornTail();
    if (!fs.existsSync(outboxPath)) return [];
    const all = readOutboxAll();
    const staged = all.filter((item) => item.status === "staged");
    if (staged.length === 0) return all;
    const bySeq = new Map(readAll().map((e) => [e.seq, e]));
    const next = [];
    for (const item of all) {
      if (item.status !== "staged") {
        next.push(item);
        continue;
      }
      const env = bySeq.get(item.seq);
      if (env && env.entryHash === item.expectedEntryHash) {
        const { expectedEntryHash: _drop, ...committed } = item;
        next.push({ ...committed, status: "pending", leaseUntil: null, recoveryCount: committed.recoveryCount ?? 0 });
      }
    }
    writeOutboxAll(next);
    return next;
  }

  function ensureTip() {
    recoverTornTail();
    if (!fs.existsSync(logPath)) {
      cachedTip = { seq: 0, headHash: null, size: 0, mtimeMs: 0 };
      reconcileOutbox();
      return cachedTip;
    }
    const stat = fs.statSync(logPath);
    if (cachedTip && cachedTip.size === stat.size && cachedTip.mtimeMs === stat.mtimeMs) {
      reconcileOutbox();
      return cachedTip;
    }
    const integrity = verifyLogIntegrity(readAll());
    if (!integrity.ok) throw new Error(`Refusing to append to corrupt event log: ${integrity.error}`);
    cachedTip = { seq: integrity.count, headHash: integrity.headHash, size: stat.size, mtimeMs: stat.mtimeMs };
    reconcileOutbox();
    return cachedTip;
  }

  function append(payload) {
    return withLock(() => {
      const tip = ensureTip();
      const envelope = createEnvelope({ ...payload, seq: tip.seq + 1, prevHash: tip.headHash });
      appendLineDurable(logPath, `${canonicalJson(envelope)}\n`);
      updateTip(envelope);
      return envelope;
    });
  }

  function appendWithOutbox({ outboxItems, ...payload }) {
    return withLock(() => {
      const tip = ensureTip();
      const effects = payload.effects ?? [];
      const rawItems = Array.isArray(outboxItems) ? outboxItems : effects;
      const envelope = createEnvelope({ ...payload, effects, seq: tip.seq + 1, prevHash: tip.headHash });
      if (rawItems.length === 0) {
        appendLineDurable(logPath, `${canonicalJson(envelope)}\n`);
        updateTip(envelope);
        return { envelope, outbox: [] };
      }
      const existing = readOutboxAll();
      const existingIds = new Set(existing.map((i) => i.id));
      const staged = rawItems.map((ef, index) => {
        const item = buildOutboxItem(payload, envelope, ef, index, "staged");
        if (existingIds.has(item.id)) throw new Error(`Duplicate outbox item id: ${item.id}`);
        return { ...item, expectedEntryHash: envelope.entryHash };
      });
      writeOutboxAll([...existing, ...staged]);
      appendLineDurable(logPath, `${canonicalJson(envelope)}\n`);
      updateTip(envelope);
      const created = staged.map(({ expectedEntryHash: _drop, ...item }) => ({ ...item, status: "pending" }));
      writeOutboxAll([...existing, ...created]);
      return { envelope, outbox: created };
    });
  }

  function readPage(opts = {}) {
    const { safeAfter, safeLimit } = clampPageArgs(opts);
    const all = readAll();
    const filtered = all.filter((e) => e.seq > safeAfter);
    const items = filtered.slice(0, safeLimit);
    return { items, total: all.length, nextCursor: filtered.length > safeLimit ? items.at(-1).seq : null };
  }

  function listOutbox({ status, limit = 100 } = {}) {
    return withLock(() => {
      const all = reconcileOutbox();
      const rows = status ? all.filter((i) => i.status === status) : all.filter((i) => i.status !== "staged");
      return rows.slice(0, clampLimit(limit));
    });
  }

  function claimOutbox(id, { leaseMs = DEFAULT_LEASE_MS, now = new Date().toISOString() } = {}) {
    return withLock(() => {
      const all = reconcileOutbox();
      const idx = all.findIndex((item) => item.id === id);
      if (idx === -1 || all[idx].status !== "pending") return null;
      const cur = all[idx];
      const next = { ...cur, status: "running", attempts: cur.attempts + 1, leaseUntil: computeLeaseUntil(now, leaseMs), updatedAt: now };
      all[idx] = next;
      writeOutboxAll(all);
      return next;
    });
  }

  function recoverStaleOutbox({ now = new Date().toISOString(), maxRecoveries = DEFAULT_MAX_RECOVERIES } = {}) {
    return withLock(() => {
      const all = reconcileOutbox();
      const nowMs = Date.parse(now);
      const recovered = [];
      const next = all.map((item) => {
        const updated = computeRecoveryUpdate(item, now, nowMs, maxRecoveries);
        if (!updated) return item;
        recovered.push(updated);
        return updated;
      });
      if (recovered.length > 0) writeOutboxAll(next);
      return recovered;
    });
  }

  function markOutbox(id, status, opts = {}) {
    return withLock(() => {
      const all = readOutboxAll();
      const idx = all.findIndex((item) => item.id === id);
      if (idx === -1) throw new Error(`Unknown outbox item: ${id}`);
      const next = applyMarkOutbox(all[idx], status, opts);
      all[idx] = next;
      writeOutboxAll(all);
      return next;
    });
  }

  const writeSnapshot = (snapshot) => (writeFileAtomic(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`), snapshotPath);
  const readSnapshot = () => (fs.existsSync(snapshotPath) ? JSON.parse(fs.readFileSync(snapshotPath, "utf8")) : null);

  function verify(units, options = {}) {
    try {
      withLock(() => recoverTornTail());
      return replayLog(readAll(), units, options);
    } catch (err) {
      return { ok: false, seq: null, error: err.message };
    }
  }

  function appendEnvelope(envelope) {
    return withLock(() => {
      const tip = ensureTip();
      const check = verifyLogIntegrity([envelope], { startSeq: tip.seq + 1, anchorPrevHash: tip.headHash });
      if (!check.ok) throw new Error(`Refusing to import invalid envelope: ${check.error}`);
      appendLineDurable(logPath, `${canonicalJson(envelope)}\n`);
      updateTip(envelope);
      return envelope;
    });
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
    claimOutbox,
    recoverStaleOutbox,
    markOutbox,
    writeSnapshot,
    readSnapshot,
    verify,
    close: () => { cachedTip = null; },
  });
}
