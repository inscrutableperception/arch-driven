// Zero-dependency built-in node:sqlite adapter implementing the shell storage interface.
// Uses DELETE journal mode + EXTRA sync so archive.sqlite stays a single portable durable file.
import fs from "node:fs";
import path from "node:path";
import { canonicalJson } from "../kernel/validate.js";
import { createEnvelope, replayLog, schemaDigestOf, verifyLogIntegrity } from "../kernel/replay.js";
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

const DB_FILENAME = "archive.sqlite";
const ARCHIVE_FORMAT = "arch-driven-sqlite-v1";

export function isSqliteAvailable() {
  try {
    return Boolean(process.getBuiltinModule?.("node:sqlite")?.DatabaseSync);
  } catch {
    return false;
  }
}

function loadSqliteModule() {
  const mod = process.getBuiltinModule?.("node:sqlite");
  if (!mod?.DatabaseSync) {
    throw new Error(`Built-in node:sqlite is unavailable on Node ${process.version}. Use STORAGE_BACKEND=ndjson.`);
  }
  return mod;
}

function rowToEnvelope(row) {
  const envelope = {
    seq: row.seq,
    unitId: row.unit_id,
    schemaVersion: row.schema_version,
    schemaHash: row.schema_hash,
    timestamp: row.timestamp,
    event: JSON.parse(row.event_json),
    effects: JSON.parse(row.effects_json),
    prevHash: row.prev_hash,
    stateHash: row.state_hash,
    entryHash: row.entry_hash,
  };
  if (row.schema_digest !== null && row.schema_digest !== undefined) {
    envelope.schemaDigest = row.schema_digest;
  }
  return envelope;
}

function rowToOutbox(row) {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    seq: row.seq,
    unitId: row.unit_id,
    effectType: row.effect_type,
    payload: JSON.parse(row.payload_json),
    status: row.status,
    attempts: row.attempts,
    recoveryCount: row.recovery_count ?? 0,
    leaseUntil: row.lease_until ?? null,
    lastError: row.last_error,
    result: row.result_json === null ? null : JSON.parse(row.result_json),
    updatedAt: row.updated_at,
  };
}

function initSchema(db) {
  db.exec("PRAGMA busy_timeout = 5000;");
  const jmRow = db.prepare("PRAGMA journal_mode = DELETE").get();
  if (String(jmRow?.journal_mode ?? "").toLowerCase() !== "delete") {
    throw new Error(`Expected SQLite journal_mode=DELETE, got ${JSON.stringify(jmRow?.journal_mode)}`);
  }
  db.exec(`
    PRAGMA synchronous = EXTRA;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY, unit_id TEXT NOT NULL, schema_version INTEGER NOT NULL,
      schema_hash TEXT NOT NULL, schema_digest TEXT, timestamp TEXT NOT NULL,
      event_json TEXT NOT NULL, effects_json TEXT NOT NULL, prev_hash TEXT,
      state_hash TEXT NOT NULL, entry_hash TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS outbox (
      id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE,
      seq INTEGER NOT NULL REFERENCES events(seq) ON DELETE CASCADE,
      unit_id TEXT NOT NULL, effect_type TEXT NOT NULL, payload_json TEXT NOT NULL,
      status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      recovery_count INTEGER NOT NULL DEFAULT 0, lease_until TEXT,
      last_error TEXT, result_json TEXT, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS snapshots (
      id INTEGER PRIMARY KEY CHECK (id = 1), payload_json TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS schemas (
      schema_digest TEXT PRIMARY KEY, unit_id TEXT NOT NULL, version INTEGER NOT NULL,
      license TEXT NOT NULL, record_json TEXT NOT NULL
    );
  `);
  // Idempotent migration for pre-Phase-1 SQLite archives lacking lease columns.
  const cols = new Set(db.prepare("PRAGMA table_info(outbox)").all().map((c) => c.name));
  if (!cols.has("recovery_count")) db.exec("ALTER TABLE outbox ADD COLUMN recovery_count INTEGER NOT NULL DEFAULT 0");
  if (!cols.has("lease_until")) db.exec("ALTER TABLE outbox ADD COLUMN lease_until TEXT");

  const existingFormat = db.prepare("SELECT value FROM meta WHERE key = 'format'").get();
  if (existingFormat && existingFormat.value !== ARCHIVE_FORMAT) {
    throw new Error(`Unsupported SQLite archive format: "${existingFormat.value}"`);
  }
  const upsertMeta = db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );
  upsertMeta.run("format", ARCHIVE_FORMAT);
  upsertMeta.run("schema_license", "CC0-1.0");
}

export function createSqliteStore(dataDir) {
  const { DatabaseSync } = loadSqliteModule();
  const resolvedDir = path.resolve(dataDir);
  fs.mkdirSync(resolvedDir, { recursive: true });
  const dbPath = path.join(resolvedDir, DB_FILENAME);
  const db = new DatabaseSync(dbPath);
  initSchema(db);

  const getTipStmt = db.prepare("SELECT seq, entry_hash FROM events ORDER BY seq DESC LIMIT 1");
  const insertEventStmt = db.prepare(`
    INSERT INTO events (
      seq, unit_id, schema_version, schema_hash, schema_digest,
      timestamp, event_json, effects_json, prev_hash, state_hash, entry_hash
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertOutboxStmt = db.prepare(`
    INSERT INTO outbox (
      id, idempotency_key, seq, unit_id, effect_type, payload_json,
      status, attempts, recovery_count, lease_until, last_error, result_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const readAllStmt = db.prepare("SELECT * FROM events ORDER BY seq ASC");
  const countEventsStmt = db.prepare("SELECT COUNT(*) AS total FROM events");
  const readPageStmt = db.prepare("SELECT * FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?");
  const readOutboxByIdStmt = db.prepare("SELECT * FROM outbox WHERE id = ?");
  const claimOutboxStmt = db.prepare(`
    UPDATE outbox SET status = 'running', attempts = attempts + 1, lease_until = ?, updated_at = ?
     WHERE id = ? AND status = 'pending'
  `);
  const listRunningStmt = db.prepare("SELECT * FROM outbox WHERE status = 'running' ORDER BY seq ASC, id ASC");
  const recoverOutboxStmt = db.prepare(`
    UPDATE outbox
       SET status = ?, attempts = ?, recovery_count = ?, lease_until = NULL, last_error = ?, updated_at = ?
     WHERE id = ?
  `);
  const updateOutboxStmt = db.prepare(`
    UPDATE outbox SET status = ?, attempts = ?, lease_until = ?, last_error = ?, result_json = ?, updated_at = ?
     WHERE id = ?
  `);
  const upsertSnapshotStmt = db.prepare(`
    INSERT INTO snapshots (id, payload_json, updated_at) VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at
  `);
  const readSnapshotStmt = db.prepare("SELECT payload_json FROM snapshots WHERE id = 1");
  const upsertSchemaStmt = db.prepare(
    "INSERT OR IGNORE INTO schemas (schema_digest, unit_id, version, license, record_json) VALUES (?, ?, ?, ?, ?)",
  );
  const listSchemasStmt = db.prepare("SELECT record_json FROM schemas ORDER BY unit_id ASC, version ASC");

  let closed = false;
  const assertOpen = () => { if (closed) throw new Error("SQLite store is closed"); };

  function withTransaction(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw err;
    }
  }

  function insertEnvelope(envelope) {
    insertEventStmt.run(
      envelope.seq, envelope.unitId, envelope.schemaVersion, envelope.schemaHash,
      envelope.schemaDigest ?? null, envelope.timestamp, canonicalJson(envelope.event),
      canonicalJson(envelope.effects), envelope.prevHash, envelope.stateHash, envelope.entryHash,
    );
  }

  function append(payload) {
    assertOpen();
    return withTransaction(() => {
      const tip = getTipStmt.get();
      const envelope = createEnvelope({ ...payload, seq: tip ? tip.seq + 1 : 1, prevHash: tip ? tip.entry_hash : null });
      insertEnvelope(envelope);
      return envelope;
    });
  }

  function appendWithOutbox(payload) {
    assertOpen();
    const rawItems = Array.isArray(payload.outboxItems) ? payload.outboxItems : (payload.effects ?? []);
    return withTransaction(() => {
      const tip = getTipStmt.get();
      const envelope = createEnvelope({ ...payload, seq: tip ? tip.seq + 1 : 1, prevHash: tip ? tip.entry_hash : null });
      insertEnvelope(envelope);
      const created = rawItems.map((ef, index) => {
        const item = buildOutboxItem(payload, envelope, ef, index, "pending");
        insertOutboxStmt.run(
          item.id, item.idempotencyKey, item.seq, item.unitId, item.effectType,
          canonicalJson(item.payload), item.status, item.attempts, item.recoveryCount,
          item.leaseUntil, item.lastError, null, item.updatedAt,
        );
        return item;
      });
      return { envelope, outbox: created };
    });
  }

  function readAll() {
    assertOpen();
    return readAllStmt.all().map(rowToEnvelope);
  }

  function readPage(opts = {}) {
    assertOpen();
    const { safeAfter, safeLimit } = clampPageArgs(opts);
    const total = Number(countEventsStmt.get().total);
    const rows = readPageStmt.all(safeAfter, safeLimit + 1);
    const items = rows.slice(0, safeLimit).map(rowToEnvelope);
    return { items, total, nextCursor: rows.length > safeLimit ? items.at(-1).seq : null };
  }

  function listOutbox({ status, limit = 100 } = {}) {
    assertOpen();
    const safeLimit = clampLimit(limit);
    const rows = status
      ? db.prepare("SELECT * FROM outbox WHERE status = ? ORDER BY seq ASC, id ASC LIMIT ?").all(status, safeLimit)
      : db.prepare("SELECT * FROM outbox ORDER BY seq ASC, id ASC LIMIT ?").all(safeLimit);
    return rows.map(rowToOutbox);
  }

  function claimOutbox(id, { leaseMs = DEFAULT_LEASE_MS, now = new Date().toISOString() } = {}) {
    assertOpen();
    return withTransaction(() => {
      const res = claimOutboxStmt.run(computeLeaseUntil(now, leaseMs), now, id);
      if (res.changes !== 1) return null;
      return rowToOutbox(readOutboxByIdStmt.get(id));
    });
  }

  function recoverStaleOutbox({ now = new Date().toISOString(), maxRecoveries = DEFAULT_MAX_RECOVERIES } = {}) {
    assertOpen();
    return withTransaction(() => {
      const nowMs = Date.parse(now);
      const recovered = [];
      for (const row of listRunningStmt.all()) {
        const updated = computeRecoveryUpdate(rowToOutbox(row), now, nowMs, maxRecoveries);
        if (!updated) continue;
        recoverOutboxStmt.run(updated.status, updated.attempts, updated.recoveryCount, updated.lastError, now, updated.id);
        recovered.push(updated);
      }
      return recovered;
    });
  }

  function markOutbox(id, status, opts = {}) {
    assertOpen();
    return withTransaction(() => {
      const row = readOutboxByIdStmt.get(id);
      if (!row) throw new Error(`Unknown outbox item: ${id}`);
      const next = applyMarkOutbox(rowToOutbox(row), status, opts);
      updateOutboxStmt.run(
        next.status, next.attempts, next.leaseUntil, next.lastError,
        next.result === null ? null : canonicalJson(next.result), next.updatedAt, next.id,
      );
      return next;
    });
  }

  function writeSnapshot(snapshot, updatedAt = new Date().toISOString()) {
    assertOpen();
    upsertSnapshotStmt.run(JSON.stringify(snapshot, null, 2), updatedAt);
    return dbPath;
  }

  function readSnapshot() {
    assertOpen();
    const row = readSnapshotStmt.get();
    return row ? JSON.parse(row.payload_json) : null;
  }

  function putSchema(record) {
    assertOpen();
    const digest = record.schemaDigest ?? schemaDigestOf(record);
    upsertSchemaStmt.run(digest, record.id, record.version, record.license ?? "CC0-1.0", `${JSON.stringify(record, null, 2)}\n`);
    return digest;
  }

  function listSchemas() {
    assertOpen();
    return listSchemasStmt.all().map((row) => JSON.parse(row.record_json));
  }

  function verify(units = {}, options = {}) {
    assertOpen();
    try {
      const envelopes = readAll();
      const integrity = verifyLogIntegrity(envelopes);
      if (!integrity.ok) return integrity;
      return replayLog(envelopes, units, options);
    } catch (err) {
      return { ok: false, seq: null, error: err.message };
    }
  }

  function appendEnvelope(envelope) {
    assertOpen();
    return withTransaction(() => {
      const tip = getTipStmt.get();
      const check = verifyLogIntegrity([envelope], { startSeq: tip ? tip.seq + 1 : 1, anchorPrevHash: tip ? tip.entry_hash : null });
      if (!check.ok) throw new Error(`Refusing to import invalid envelope: ${check.error}`);
      insertEnvelope(envelope);
      return envelope;
    });
  }

  function close() {
    if (closed) return;
    closed = true;
    db.close();
  }

  return Object.freeze({
    dataDir: resolvedDir, dbPath, logPath: dbPath,
    append, appendEnvelope, appendWithOutbox, readAll, readPage,
    listOutbox, claimOutbox, recoverStaleOutbox, markOutbox,
    writeSnapshot, readSnapshot, putSchema, listSchemas, verify, close,
  });
}
