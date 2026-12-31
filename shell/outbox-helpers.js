// Shared pure outbox and pagination helpers used by both event-store.js and sqlite-store.js.
export const DEFAULT_LEASE_MS = 30_000;
export const DEFAULT_MAX_RECOVERIES = 1;

export function clampLimit(limit = 100) {
  return Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 500) : 100;
}

export function clampPageArgs({ afterSeq = 0, limit = 100 } = {}) {
  const safeAfter = Number.isInteger(afterSeq) && afterSeq >= 0 ? afterSeq : 0;
  return { safeAfter, safeLimit: clampLimit(limit) };
}

export function buildOutboxItem(payload, envelope, ef, index, status = "pending") {
  const isStr = typeof ef === "string";
  const effectType = isStr ? ef : ef.type;
  return {
    id: `${envelope.seq}-${index}-${effectType}`,
    idempotencyKey: `${payload.unitId}:${envelope.seq}:${index}:${effectType}`,
    seq: envelope.seq,
    unitId: payload.unitId,
    effectType,
    payload: isStr ? ef : (ef.payload ?? {}),
    status,
    attempts: 0,
    recoveryCount: 0,
    leaseUntil: null,
    lastError: null,
    result: null,
    updatedAt: payload.timestamp,
  };
}

export function computeLeaseUntil(now, leaseMs) {
  return new Date(Date.parse(now) + leaseMs).toISOString();
}

export function computeRecoveryUpdate(item, now, nowMs, maxRecoveries) {
  if (item.status !== "running") return null;
  if (item.leaseUntil && Date.parse(item.leaseUntil) > nowMs) return null;
  const recoveryCount = (item.recoveryCount ?? 0) + 1;
  const failed = recoveryCount > maxRecoveries;
  return {
    ...item,
    status: failed ? "failed" : "pending",
    attempts: Math.max(0, item.attempts - 1),
    recoveryCount,
    leaseUntil: null,
    lastError: failed ? (item.lastError ?? "max crash recoveries exceeded") : item.lastError,
    updatedAt: now,
  };
}

export function applyMarkOutbox(cur, status, { incrementAttempts = false, error, result, updatedAt = new Date().toISOString() } = {}) {
  return {
    ...cur,
    status,
    attempts: incrementAttempts ? cur.attempts + 1 : cur.attempts,
    leaseUntil: status === "running" ? (cur.leaseUntil ?? null) : null,
    lastError: error !== undefined ? error : cur.lastError,
    result: result !== undefined ? result : cur.result,
    updatedAt,
  };
}
