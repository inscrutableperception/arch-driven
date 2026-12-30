// Zero-dependency built-in node:sqlite adapter implementing the shell storage interface.
// Uses DELETE journal mode + FULL sync so archive.sqlite stays a single portable preservation file.

import fs from "node:fs";
import path from "node:path";
import { canonicalJson } from "../kernel/validate.js";
import { createEnvelope, replayLog, schemaDigestOf, verifyLogIntegrity } from "../kernel/replay.js";

const DB_FILENAME = "archive.sqlite";

export function isSqliteAvailable() {
  try {
    const mod = process.getBuiltinModule?.("node:sqlite");
    return Boolean(mod?.DatabaseSync);
  } catch {
    return false;
  }
}

function loadSqliteModule() {
  const mod = process.getBuiltinModule?.("node:sqlite");
  if (!mod?.DatabaseSync) {
    throw new Error(
      `Built-in node:sqlite is unavailable on Node ${process.version}. Use STORAGE_BACKEND=ndjson or a Node build with node:sqlite.`,
    );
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
    lastError: row.last_error,
    result: row.result_json === null ? null : JSON.parse(row.result_json),
    updatedAt: row.updated_at,
  };
}

export function createSqliteStore(dataDir) {
  const { DatabaseSync } = loadSqliteModule();
  const resolvedDir = path.resolve(dataDir);
  fs.mkdirSync(resolvedDir, { recursive: true });
  const dbPath = path.join(resolvedDir, DB_FILENAME);
  const db = new DatabaseSync(dbPath);

  db.exec(`
    PRAGMA journal_mode = DELETE;
    PRAGMA synchronous = FULL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY,
      unit_id TEXT NOT NULL,
      schema_version INTEGER NOT NULL,
      schema_hash TEXT NOT NULL,
      schema_digest TEXT,
      timestamp TEXT NOT NULL,
      event_json TEXT NOT NULL,
      effects_json TEXT NOT NULL,
      prev_hash TEXT,
      state_hash TEXT NOT NULL,
      entry_hash TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS outbox (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      seq INTEGER NOT NULL REFERENCES events(seq) ON DELETE CASCADE,
      unit_id TEXT NOT NULL,
      effect_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      result_json TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS snapshots (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      payload_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS schemas (
      schema_digest TEXT PRIMARY KEY,
      unit_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      license TEXT NOT NULL,
      record_json TEXT NOT NULL
    );
  `);

  const upsertMeta = db.prepare(
    `INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  );
  upsertMeta.run("format", "arch-driven-sqlite-v1");
  upsertMeta.run("schema_license", "CC0-1.0");

  const getTipStmt = db.prepare(`SELECT seq, entry_hash FROM events ORDER BY seq DESC LIMIT 1`);
  const insertEventStmt = db.prepare(`
    INSERT INTO events (
      seq, unit_id, schema_version, schema_hash, schema_digest,
      timestamp, event_json, effects_json, prev_hash, state_hash, entry_hash
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertOutboxStmt = db.prepare(`
    INSERT INTO outbox (
      id, idempotency_key, seq, unit_id, effect_type,
      payload_json, status, attempts, last_error, result_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const readAllStmt = db.prepare(`SELECT * FROM events ORDER BY seq ASC`);
  const countEventsStmt = db.prepare(`SELECT COUNT(*) AS total FROM events`);
  const readPageStmt = db.prepare(`SELECT * FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?`);
  const readOutboxByIdStmt = db.prepare(`SELECT * FROM outbox WHERE id = ?`);
  const updateOutboxStmt = db.prepare(`
    UPDATE outbox
       SET status = ?, attempts = ?, last_error = ?, result_json = ?, updated_at = ?
     WHERE id = ?
  `);
  const upsertSnapshotStmt = db.prepare(`
    INSERT INTO snapshots (id, payload_json, updated_at) VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at
  `);
  const readSnapshotStmt = db.prepare(`SELECT payload_json FROM snapshots WHERE id = 1`);
  const upsertSchemaStmt = db.prepare(`
    INSERT OR IGNORE INTO schemas (schema_digest, unit_id, version, license, record_json)
    VALUES (?, ?, ?, ?, ?)
  `);
  const listSchemasStmt = db.prepare(`SELECT record_json FROM schemas ORDER BY unit_id ASC, version ASC`);

  let closed = false;
  function assertOpen() {
    if (closed) throw new Error("SQLite store is closed");
  }

  function withTransaction(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback error if transaction already closed.
      }
      throw err;
    }
  }

  function buildEnvelope({ unitId, schemaVersion, schemaHash, schemaDigest, timestamp, event, effects, state }) {
    const tip = getTipStmt.get();
    const seq = tip ? tip.seq + 1 : 1;
    const prevHash = tip ? tip.entry_hash : null;
    return createEnvelope({
      seq,
      unitId,
      schemaVersion,
      schemaHash,
      schemaDigest,
      timestamp,
      event,
      effects,
      prevHash,
      state,
    });
  }

  function insertEnvelope(envelope) {
    insertEventStmt.run(
      envelope.seq,
      envelope.unitId,
      envelope.schemaVersion,
      envelope.schemaHash,
      envelope.schemaDigest ?? null,
      envelope.timestamp,
      canonicalJson(envelope.event),
      canonicalJson(envelope.effects),
      envelope.prevHash,
      envelope.stateHash,
      envelope.entryHash,
    );
  }

  function append(payload) {
    assertOpen();
    return withTransaction(() => {
      const envelope = buildEnvelope(payload);
      insertEnvelope(envelope);
      return envelope;
    });
  }

  function appendWithOutbox(payload) {
    assertOpen();
    const rawItems = Array.isArray(payload.outboxItems) ? payload.outboxItems : (payload.effects ?? []);
    return withTransaction(() => {
      const envelope = buildEnvelope(payload);
      insertEnvelope(envelope);
      const created = rawItems.map((ef, index) => {
        const effectType = typeof ef === "string" ? ef : ef.type;
        const effectPayload = typeof ef === "string" ? ef : (ef.payload ?? {});
        const item = {
          id: `${envelope.seq}-${index}-${effectType}`,
          idempotencyKey: `${payload.unitId}:${envelope.seq}:${index}:${effectType}`,
          seq: envelope.seq,
          unitId: payload.unitId,
          effectType,
          payload: effectPayload,
          status: "pending",
          attempts: 0,
          lastError: null,
          result: null,
          updatedAt: payload.timestamp,
        };
        insertOutboxStmt.run(
          item.id,
          item.idempotencyKey,
          item.seq,
          item.unitId,
          item.effectType,
          canonicalJson(item.payload),
          item.status,
          item.attempts,
          item.lastError,
          null,
          item.updatedAt,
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

  function readPage({ afterSeq = 0, limit = 100 } = {}) {
    assertOpen();
    const safeAfter = Number.isInteger(afterSeq) && afterSeq >= 0 ? afterSeq : 0;
    const safeLimit = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 500) : 100;
    const total = Number(countEventsStmt.get().total);
    const rows = readPageStmt.all(safeAfter, safeLimit + 1);
    const hasMore = rows.length > safeLimit;
    const items = rows.slice(0, safeLimit).map(rowToEnvelope);
    const nextCursor = hasMore && items.length > 0 ? items[items.length - 1].seq : null;
    return { items, total, nextCursor };
  }

  function listOutbox({ status, limit = 100 } = {}) {
    assertOpen();
    const safeLimit = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 500) : 100;
    const rows = status
      ? db.prepare(`SELECT * FROM outbox WHERE status = ? ORDER BY seq ASC, id ASC LIMIT ?`).all(status, safeLimit)
      : db.prepare(`SELECT * FROM outbox ORDER BY seq ASC, id ASC LIMIT ?`).all(safeLimit);
    return rows.map(rowToOutbox);
  }

  function markOutbox(id, status, { incrementAttempts = false, error, result, updatedAt = new Date().toISOString() } = {}) {
    assertOpen();
    return withTransaction(() => {
      const row = readOutboxByIdStmt.get(id);
      if (!row) throw new Error(`Unknown outbox item: ${id}`);
      const cur = rowToOutbox(row);
      const next = {
        ...cur,
        status,
        attempts: incrementAttempts ? cur.attempts + 1 : cur.attempts,
        lastError: error !== undefined ? error : cur.lastError,
        result: result !== undefined ? result : cur.result,
        updatedAt,
      };
      updateOutboxStmt.run(
        next.status,
        next.attempts,
        next.lastError,
        next.result === null ? null : canonicalJson(next.result),
        next.updatedAt,
        next.id,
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
      const expectedSeq = tip ? tip.seq + 1 : 1;
      const expectedPrevHash = tip ? tip.entry_hash : null;
      const check = verifyLogIntegrity([envelope], { startSeq: expectedSeq, anchorPrevHash: expectedPrevHash });
      if (!check.ok) {
        throw new Error(`Refusing to import invalid envelope: ${check.error}`);
      }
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
    dataDir: resolvedDir,
    dbPath,
    logPath: dbPath,
    append,
    appendEnvelope,
    appendWithOutbox,
    readAll,
    readPage,
    listOutbox,
    markOutbox,
    writeSnapshot,
    readSnapshot,
    putSchema,
    listSchemas,
    verify,
    close,
  });
}
