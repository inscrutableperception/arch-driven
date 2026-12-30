// Thin pluggable storage interface & async outbox effect runner.
// Swapping NDJSON for stable built-in node:sqlite later only requires adding one adapter here.

import { assertSchema } from "../kernel/validate.js";
import { createEventStore } from "./event-store.js";
import { createSqliteStore } from "./sqlite-store.js";

const STORAGE_METHODS = Object.freeze([
  "append",
  "appendWithOutbox",
  "readAll",
  "readPage",
  "listOutbox",
  "markOutbox",
  "writeSnapshot",
  "readSnapshot",
  "verify",
  "close",
]);

const CREATE_STORAGE_OPTS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    backend: { type: "string", minLength: 1 },
    dataDir: { type: "string", minLength: 1 },
    adapters: { type: "object" },
  },
};

const PAGE_SHAPE_SCHEMA = {
  type: "object",
  required: ["items", "total", "nextCursor"],
  properties: {
    items: { type: "array" },
    total: { type: "integer", minimum: 0 },
    nextCursor: { oneOf: [{ type: "integer", minimum: 1 }, { type: "null" }] },
  },
};

const BACKENDS = {
  ndjson: (dataDir) => createEventStore(dataDir),
  sqlite: (dataDir) => createSqliteStore(dataDir),
};

export function assertAdapterContract(name, adapter, requiredMethods) {
  if (!adapter || typeof adapter !== "object") {
    throw new Error(`${name} adapter must be an object`);
  }
  for (const method of requiredMethods) {
    if (typeof adapter[method] !== "function") {
      throw new Error(`${name} adapter missing required method: "${method}"`);
    }
  }
  return adapter;
}

export function assertStorageAdapter(adapter) {
  return assertAdapterContract("Storage", adapter, STORAGE_METHODS);
}

export function assertStoragePageShape(page, where = "storage.readPage") {
  assertSchema(PAGE_SHAPE_SCHEMA, page, where);
  return page;
}

export function createStorage(opts = {}) {
  assertSchema(CREATE_STORAGE_OPTS_SCHEMA, opts, "createStorage.opts");
  const { backend = "ndjson", dataDir, adapters = BACKENDS } = opts;
  const factory = Object.hasOwn(adapters, backend) ? adapters[backend] : null;
  if (!factory) {
    throw new Error(`Unknown storage backend: "${backend}"`);
  }
  return assertStorageAdapter(factory(dataDir));
}

export const DEFAULT_OUTBOX_MAX_ATTEMPTS = 1;

const EFFECT_META_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["idempotencyKey", "seq", "unitId", "attempt"],
  properties: {
    idempotencyKey: { type: "string", minLength: 1 },
    seq: { type: "integer", minimum: 1 },
    unitId: { type: "string", minLength: 1 },
    attempt: { type: "integer", minimum: 1 },
  },
};

export function assertEffectMetaShape(meta, where = "effect.meta") {
  assertSchema(EFFECT_META_SCHEMA, meta, where);
  return meta;
}

export async function drainOutbox(store, handlers, opts = {}) {
  if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
    throw new Error("drainOutbox options must be a plain object");
  }
  const {
    allowedEffects = null,
    maxAttempts = DEFAULT_OUTBOX_MAX_ATTEMPTS,
    limit = 50,
    now = () => new Date().toISOString(),
  } = opts;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error(`Invalid drainOutbox maxAttempts: ${maxAttempts}`);
  }
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`Invalid drainOutbox limit: ${limit}`);
  }
  if (typeof now !== "function") {
    throw new Error("drainOutbox now option must be a function");
  }
  if (!store) return { processed: 0, completed: 0, failed: 0, outcomes: [] };
  const pending = store.listOutbox({ status: "pending", limit });
  const outcomes = [];
  let completed = 0;
  let failed = 0;

  for (const item of pending) {
    if (item.attempts >= maxAttempts) {
      const updated = store.markOutbox(item.id, "failed", {
        error: item.lastError ?? "max attempts exceeded",
        updatedAt: now(),
      });
      outcomes.push(updated);
      failed++;
      continue;
    }

    const name = item.effectType;
    if (allowedEffects && !allowedEffects.has(name)) {
      const updated = store.markOutbox(item.id, "failed", {
        error: `undeclared effect: ${name}`,
        updatedAt: now(),
      });
      outcomes.push(updated);
      failed++;
      continue;
    }
    if (!Object.hasOwn(handlers, name) || typeof handlers[name] !== "function") {
      const updated = store.markOutbox(item.id, "failed", {
        error: `missing effect handler: ${name}`,
        updatedAt: now(),
      });
      outcomes.push(updated);
      failed++;
      continue;
    }

    store.markOutbox(item.id, "running", { incrementAttempts: true, updatedAt: now() });
    try {
      const meta = assertEffectMetaShape({
        idempotencyKey: item.idempotencyKey,
        seq: item.seq,
        unitId: item.unitId,
        attempt: item.attempts + 1,
      });
      const result = await handlers[name](item.payload, meta);
      const done = store.markOutbox(item.id, "completed", {
        result: result ?? null,
        error: null,
        updatedAt: now(),
      });
      outcomes.push(done);
      completed++;
    } catch (err) {
      const attemptsNow = item.attempts + 1;
      const nextStatus = attemptsNow >= maxAttempts ? "failed" : "pending";
      const updated = store.markOutbox(item.id, nextStatus, {
        error: err instanceof Error ? err.message : String(err),
        updatedAt: now(),
      });
      outcomes.push(updated);
      failed++;
    }
  }

  return { processed: outcomes.length, completed, failed, outcomes };
}
