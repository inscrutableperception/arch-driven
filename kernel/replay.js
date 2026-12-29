import { createHash } from "node:crypto";
import { canonicalJson, deepFreeze, validateSchema } from "./validate.js";
import { upcast, upcastTo } from "./upcast.js";

export { canonicalJson };

export function sha256Hex(value) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function envelopeBody(envelope) {
  return {
    seq: envelope.seq,
    unitId: envelope.unitId,
    schemaVersion: envelope.schemaVersion,
    schemaHash: envelope.schemaHash,
    timestamp: envelope.timestamp,
    event: envelope.event,
    effects: envelope.effects,
    prevHash: envelope.prevHash,
    stateHash: envelope.stateHash,
  };
}

export function createEnvelope({
  seq,
  unitId,
  schemaVersion,
  schemaHash,
  timestamp,
  event,
  effects = [],
  prevHash = null,
  state,
}) {
  if (!Number.isInteger(seq) || seq < 1) throw new Error(`Invalid envelope seq: ${seq}`);
  if (typeof unitId !== "string" || unitId.length === 0) throw new Error("Invalid envelope unitId");
  if (!Number.isInteger(schemaVersion) || schemaVersion < 1) {
    throw new Error(`Invalid envelope schemaVersion: ${schemaVersion}`);
  }
  if (typeof schemaHash !== "string" || schemaHash.length === 0) {
    throw new Error("Invalid envelope schemaHash");
  }
  if (typeof timestamp !== "string" || timestamp.length === 0) {
    throw new Error("Invalid envelope timestamp");
  }

  const stateHash = sha256Hex(state);
  const body = {
    seq,
    unitId,
    schemaVersion,
    schemaHash,
    timestamp,
    event,
    effects,
    prevHash,
    stateHash,
  };
  return {
    ...body,
    entryHash: sha256Hex(body),
  };
}

export function verifyEnvelope(envelope, expectedSeq, expectedPrevHash) {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    return { ok: false, seq: expectedSeq, error: `seq ${expectedSeq}: envelope must be a plain object` };
  }
  if (envelope.seq !== expectedSeq) {
    return { ok: false, seq: expectedSeq, error: `seq ${expectedSeq}: expected seq ${expectedSeq}, got ${envelope.seq}` };
  }
  if (envelope.prevHash !== expectedPrevHash) {
    return { ok: false, seq: expectedSeq, error: `seq ${expectedSeq}: broken prevHash chain` };
  }
  const required = ["unitId", "schemaVersion", "schemaHash", "timestamp", "event", "effects", "stateHash", "entryHash"];
  for (const field of required) {
    if (!Object.hasOwn(envelope, field)) {
      return { ok: false, seq: expectedSeq, error: `seq ${expectedSeq}: missing required field "${field}"` };
    }
  }
  const computed = sha256Hex(envelopeBody(envelope));
  if (envelope.entryHash !== computed) {
    return { ok: false, seq: expectedSeq, error: `seq ${expectedSeq}: entryHash mismatch (tampered or corrupt record)` };
  }
  return { ok: true };
}

export function verifyLogIntegrity(envelopes) {
  let prevHash = null;
  for (let i = 0; i < envelopes.length; i++) {
    const seq = i + 1;
    const check = verifyEnvelope(envelopes[i], seq, prevHash);
    if (!check.ok) return check;
    prevHash = envelopes[i].entryHash;
  }
  return { ok: true, count: envelopes.length, headHash: prevHash };
}

export function replayLog(envelopes, units, { upcastFn = upcast, available = {} } = {}) {
  const states = {};
  const counts = {};
  let migrated = 0;
  let prevHash = null;

  for (let i = 0; i < envelopes.length; i++) {
    const seq = i + 1;
    const envelope = envelopes[i];
    const integrity = verifyEnvelope(envelope, seq, prevHash);
    if (!integrity.ok) return integrity;

    const unit = Object.hasOwn(units, envelope.unitId) ? units[envelope.unitId] : null;
    if (!unit || typeof unit.step !== "function") {
      return { ok: false, seq, error: `seq ${seq}: unknown unit "${envelope.unitId}"` };
    }

    let event;
    const needsUpcast = envelope.schemaVersion < unit.version;
    try {
      event = upcastTo(envelope.unitId, envelope.schemaVersion, unit.version, envelope.event, upcastFn);
    } catch (err) {
      return { ok: false, seq, error: `seq ${seq}: upcast failed -> ${err.message}` };
    }

    const inErrs = validateSchema(unit.in, event, `${envelope.unitId}.in`);
    if (inErrs.length > 0) {
      return { ok: false, seq, error: `seq ${seq}: invalid input after upcast -> ${inErrs.join("; ")}` };
    }

    const prevState = Object.hasOwn(states, envelope.unitId) ? states[envelope.unitId] : {};
    const stepInput = deepFreeze(structuredClone(prevState));
    const frozenEvent = deepFreeze(structuredClone(event));
    const frozenContext = deepFreeze({ available: structuredClone(available) });
    let res;
    try {
      res = unit.step(stepInput, frozenEvent, frozenContext);
    } catch (err) {
      return { ok: false, seq, error: `seq ${seq}: step threw -> ${err.message}` };
    }

    if (!res || typeof res !== "object") {
      return { ok: false, seq, error: `seq ${seq}: step must return { state, effects }` };
    }

    const outErrs = validateSchema(unit.out, res.state, `${envelope.unitId}.out`);
    if (outErrs.length > 0) {
      return { ok: false, seq, error: `seq ${seq}: invalid output state -> ${outErrs.join("; ")}` };
    }

    const sameContract =
      envelope.schemaVersion === unit.version && envelope.schemaHash === unit.schemaHash;
    if (sameContract) {
      const actualStateHash = sha256Hex(res.state);
      if (actualStateHash !== envelope.stateHash) {
        return {
          ok: false,
          seq,
          error: `seq ${seq}: stateHash mismatch for ${envelope.unitId} (non-deterministic step or corrupted state digest)`,
        };
      }
    } else if (needsUpcast) {
      migrated++;
    }

    states[envelope.unitId] = res.state;
    counts[envelope.unitId] = (counts[envelope.unitId] ?? 0) + 1;
    prevHash = envelope.entryHash;
  }

  return { ok: true, count: envelopes.length, headHash: prevHash, migrated, counts, states };
}
