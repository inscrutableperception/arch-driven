import { createHash } from "node:crypto";
import { canonicalJson, deepFreeze, validateSchema } from "./validate.js";
import { upcast, upcastTo } from "./upcast.js";

const FULL_SHA256_RE = /^[0-9a-f]{64}$/;

export function sha256Hex(value) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function stripPresentationMetadata(contract) {
  return {
    id: contract.id,
    version: contract.version,
    in: contract.in ?? {},
    out: contract.out ?? {},
    effects: Array.isArray(contract.effects) ? [...contract.effects] : [],
  };
}

export function schemaDigestOf(contract) {
  return sha256Hex(stripPresentationMetadata(contract));
}

export function exportSchemaRecord(contract) {
  const domain = stripPresentationMetadata(contract);
  return {
    format: "arch-driven-schema-v1",
    license: "CC0-1.0",
    ...domain,
    schemaDigest: sha256Hex(domain),
  };
}

function envelopeBody(envelope) {
  const body = {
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
  if (envelope.schemaDigest !== undefined) {
    body.schemaDigest = envelope.schemaDigest;
  }
  return body;
}

export function createEnvelope({
  seq,
  unitId,
  schemaVersion,
  schemaHash,
  schemaDigest,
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
  if (schemaDigest !== undefined && (typeof schemaDigest !== "string" || !FULL_SHA256_RE.test(schemaDigest))) {
    throw new Error(`Invalid envelope schemaDigest: ${schemaDigest}`);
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
    ...(schemaDigest !== undefined ? { schemaDigest } : {}),
  };
  return {
    ...body,
    entryHash: sha256Hex(body),
  };
}

const ISO_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/;

function isLeapYear(y) {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

function isValidIsoTimestamp(value) {
  if (typeof value !== "string") return false;
  const m = ISO_TIMESTAMP_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  const daysInMonth = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > daysInMonth[month - 1]) return false;
  if (m[7]) {
    const tzH = Number(m[8]);
    const tzM = Number(m[9]);
    if (tzH > 23 || tzM > 59) return false;
  }
  return true;
}

function verifyEnvelope(envelope, expectedSeq, expectedPrevHash) {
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
  if (typeof envelope.unitId !== "string" || envelope.unitId.length === 0) {
    return { ok: false, seq: expectedSeq, error: `seq ${expectedSeq}: invalid unitId` };
  }
  if (!Number.isInteger(envelope.schemaVersion) || envelope.schemaVersion < 1) {
    return { ok: false, seq: expectedSeq, error: `seq ${expectedSeq}: invalid schemaVersion` };
  }
  if (typeof envelope.schemaHash !== "string" || envelope.schemaHash.length === 0) {
    return { ok: false, seq: expectedSeq, error: `seq ${expectedSeq}: invalid schemaHash` };
  }
  if (!isValidIsoTimestamp(envelope.timestamp)) {
    return { ok: false, seq: expectedSeq, error: `seq ${expectedSeq}: invalid ISO-8601 timestamp` };
  }
  if (!Array.isArray(envelope.effects)) {
    return { ok: false, seq: expectedSeq, error: `seq ${expectedSeq}: effects must be an array` };
  }
  if (envelope.prevHash !== null && (typeof envelope.prevHash !== "string" || !FULL_SHA256_RE.test(envelope.prevHash))) {
    return { ok: false, seq: expectedSeq, error: `seq ${expectedSeq}: invalid prevHash format` };
  }
  if (typeof envelope.stateHash !== "string" || !FULL_SHA256_RE.test(envelope.stateHash)) {
    return { ok: false, seq: expectedSeq, error: `seq ${expectedSeq}: invalid stateHash format` };
  }
  if (typeof envelope.entryHash !== "string" || !FULL_SHA256_RE.test(envelope.entryHash)) {
    return { ok: false, seq: expectedSeq, error: `seq ${expectedSeq}: invalid entryHash format` };
  }
  if (envelope.schemaDigest !== undefined && (typeof envelope.schemaDigest !== "string" || !FULL_SHA256_RE.test(envelope.schemaDigest))) {
    return { ok: false, seq: expectedSeq, error: `seq ${expectedSeq}: invalid schemaDigest format` };
  }
  const computed = sha256Hex(envelopeBody(envelope));
  if (envelope.entryHash !== computed) {
    return { ok: false, seq: expectedSeq, error: `seq ${expectedSeq}: entryHash mismatch (tampered or corrupt record)` };
  }
  return { ok: true };
}

export function verifyLogIntegrity(envelopes, { startSeq = 1, anchorPrevHash = null } = {}) {
  if (!Number.isInteger(startSeq) || startSeq < 1) {
    return { ok: false, seq: startSeq, error: `invalid startSeq: ${startSeq}` };
  }
  let prevHash = anchorPrevHash;
  for (let i = 0; i < envelopes.length; i++) {
    const seq = startSeq + i;
    const check = verifyEnvelope(envelopes[i], seq, prevHash);
    if (!check.ok) return check;
    prevHash = envelopes[i].entryHash;
  }
  const endSeq = envelopes.length > 0 ? startSeq + envelopes.length - 1 : startSeq - 1;
  return { ok: true, count: envelopes.length, startSeq, endSeq, headHash: prevHash };
}

export function replayLog(
  envelopes,
  units = {},
  {
    upcastFn = upcast,
    available = {},
    startSeq = 1,
    anchorPrevHash = null,
    initialStates = {},
    mode = "live",
    retiredUnits = [],
    schemas = {},
    requireSchemas = false,
  } = {},
) {
  if (!Number.isInteger(startSeq) || startSeq < 1) {
    return { ok: false, seq: startSeq, error: `invalid startSeq: ${startSeq}` };
  }
  if (mode !== "live" && mode !== "verify-only") {
    return { ok: false, seq: null, error: `invalid replay mode: "${mode}" (expected "live" or "verify-only")` };
  }

  const retiredSet = retiredUnits instanceof Set ? retiredUnits : new Set(retiredUnits);
  const states = structuredClone(initialStates ?? {});
  const counts = {};
  let migrated = 0;
  let liveReplayed = 0;
  let retiredVerified = 0;
  let prevHash = anchorPrevHash;

  for (let i = 0; i < envelopes.length; i++) {
    const seq = startSeq + i;
    const envelope = envelopes[i];
    const integrity = verifyEnvelope(envelope, seq, prevHash);
    if (!integrity.ok) return integrity;

    const unit = units && Object.hasOwn(units, envelope.unitId) ? units[envelope.unitId] : null;
    const hasLiveUnit = Boolean(unit && typeof unit.step === "function");
    const isRetired = retiredSet.has(envelope.unitId);
    const archivedSchema =
      envelope.schemaDigest && Object.hasOwn(schemas, envelope.schemaDigest)
        ? schemas[envelope.schemaDigest]
        : null;

    if (requireSchemas && envelope.schemaDigest && !archivedSchema) {
      return { ok: false, seq, error: `seq ${seq}: missing archived schema ${envelope.schemaDigest}` };
    }

    if (archivedSchema) {
      const expectedDigest = schemaDigestOf(archivedSchema);
      if (expectedDigest !== envelope.schemaDigest) {
        return {
          ok: false,
          seq,
          error: `seq ${seq}: archived schema digest mismatch for ${envelope.schemaDigest}`,
        };
      }
    }

    // Verify-only mode or explicitly retired unit: validate chain + archived schema without requiring old code.
    if (mode === "verify-only" || isRetired) {
      if (archivedSchema) {
        const inErrs = validateSchema(archivedSchema.in, envelope.event, `${envelope.unitId}.in`);
        if (inErrs.length > 0) {
          return { ok: false, seq, error: `seq ${seq}: invalid archived event -> ${inErrs.join("; ")}` };
        }
      } else if (hasLiveUnit && envelope.schemaVersion === unit.version && envelope.schemaHash === unit.schemaHash) {
        const inErrs = validateSchema(unit.in, envelope.event, `${envelope.unitId}.in`);
        if (inErrs.length > 0) {
          return { ok: false, seq, error: `seq ${seq}: invalid archived event -> ${inErrs.join("; ")}` };
        }
      }
      if (isRetired || !hasLiveUnit) retiredVerified++;
      else liveReplayed++;
      counts[envelope.unitId] = (counts[envelope.unitId] ?? 0) + 1;
      prevHash = envelope.entryHash;
      continue;
    }

    if (!hasLiveUnit) {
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

    const digestMatches =
      envelope.schemaDigest === undefined || unit.schemaDigest === undefined || envelope.schemaDigest === unit.schemaDigest;
    const sameContract =
      envelope.schemaVersion === unit.version && envelope.schemaHash === unit.schemaHash && digestMatches;
    if (sameContract) {
      const actualStateHash = sha256Hex(res.state);
      if (actualStateHash !== envelope.stateHash) {
        return {
          ok: false,
          seq,
          error: `seq ${seq}: stateHash mismatch for ${envelope.unitId} (non-deterministic step or corrupted state digest)`,
        };
      }
      if (canonicalJson(res.effects ?? []) !== canonicalJson(envelope.effects)) {
        return {
          ok: false,
          seq,
          error: `seq ${seq}: effects mismatch for ${envelope.unitId} (non-deterministic step or tampered effects)`,
        };
      }
    } else if (needsUpcast) {
      migrated++;
    }

    states[envelope.unitId] = res.state;
    counts[envelope.unitId] = (counts[envelope.unitId] ?? 0) + 1;
    liveReplayed++;
    prevHash = envelope.entryHash;
  }

  const endSeq = envelopes.length > 0 ? startSeq + envelopes.length - 1 : startSeq - 1;
  return {
    ok: true,
    count: envelopes.length,
    startSeq,
    endSeq,
    headHash: prevHash,
    migrated,
    liveReplayed,
    retiredVerified,
    counts,
    states,
  };
}

export function verifySegment({
  anchor,
  envelopes,
  schemas = {},
  units = {},
  mode = "verify-only",
  requireSchemas = true,
  upcastFn = upcast,
  available = {},
} = {}) {
  if (!anchor || typeof anchor !== "object" || Array.isArray(anchor)) {
    return { ok: false, seq: null, error: "segment anchor must be a plain object" };
  }
  if (!Number.isInteger(anchor.startSeq) || anchor.startSeq < 1) {
    return { ok: false, seq: anchor.startSeq ?? null, error: `invalid anchor startSeq: ${anchor.startSeq}` };
  }
  if (anchor.startSeq === 1 && anchor.anchorPrevHash !== null) {
    return { ok: false, seq: 1, error: "genesis anchor (startSeq=1) must have anchorPrevHash=null" };
  }
  if (anchor.startSeq > 1 && (typeof anchor.anchorPrevHash !== "string" || !FULL_SHA256_RE.test(anchor.anchorPrevHash))) {
    return { ok: false, seq: anchor.startSeq, error: "non-genesis anchor requires 64-hex anchorPrevHash" };
  }
  if (!anchor.snapshot || typeof anchor.snapshot !== "object" || Array.isArray(anchor.snapshot)) {
    return { ok: false, seq: anchor.startSeq, error: "anchor snapshot must be a plain object" };
  }
  const actualSnapHash = sha256Hex(anchor.snapshot);
  if (anchor.snapshotHash !== actualSnapHash) {
    return {
      ok: false,
      seq: anchor.startSeq,
      error: `anchor snapshotHash mismatch (expected ${anchor.snapshotHash}, got ${actualSnapHash})`,
    };
  }

  for (const digest of anchor.schemaRefs ?? []) {
    const schema = Object.hasOwn(schemas, digest) ? schemas[digest] : null;
    if (!schema) {
      if (requireSchemas) {
        return { ok: false, seq: anchor.startSeq, error: `missing referenced schema ${digest}` };
      }
      continue;
    }
    const actualDigest = schemaDigestOf(schema);
    if (actualDigest !== digest) {
      return {
        ok: false,
        seq: anchor.startSeq,
        error: `schema digest mismatch for ${digest} (got ${actualDigest})`,
      };
    }
  }

  const res = replayLog(envelopes, units, {
    upcastFn,
    available,
    startSeq: anchor.startSeq,
    anchorPrevHash: anchor.anchorPrevHash,
    initialStates: anchor.snapshot,
    mode,
    retiredUnits: anchor.retiredUnits ?? [],
    schemas,
    requireSchemas,
  });
  if (!res.ok) return res;

  if (anchor.endSeq !== undefined && res.endSeq !== anchor.endSeq) {
    return {
      ok: false,
      seq: res.endSeq,
      error: `segment endSeq mismatch (expected ${anchor.endSeq}, got ${res.endSeq})`,
    };
  }
  if (anchor.endHeadHash !== undefined && res.headHash !== anchor.endHeadHash) {
    return {
      ok: false,
      seq: res.endSeq,
      error: `segment endHeadHash mismatch (expected ${anchor.endHeadHash}, got ${res.headHash})`,
    };
  }
  return res;
}
