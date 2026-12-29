import fs from "node:fs";
import path from "node:path";
import { canonicalJson, createEnvelope, replayLog, verifyLogIntegrity } from "../kernel/replay.js";

const LOG_FILENAME = "events.ndjson";
const SNAPSHOT_FILENAME = "snapshot.json";

export function createEventStore(dataDir) {
  const resolvedDir = path.resolve(dataDir);
  const logPath = path.join(resolvedDir, LOG_FILENAME);
  const snapshotPath = path.join(resolvedDir, SNAPSHOT_FILENAME);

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

  function append({ unitId, schemaVersion, schemaHash, timestamp, event, effects, state }) {
    const existing = readAll();
    const integrity = verifyLogIntegrity(existing);
    if (!integrity.ok) {
      throw new Error(`Refusing to append to corrupt event log: ${integrity.error}`);
    }
    const envelope = createEnvelope({
      seq: existing.length + 1,
      unitId,
      schemaVersion,
      schemaHash,
      timestamp,
      event,
      effects,
      prevHash: integrity.headHash,
      state,
    });
    fs.mkdirSync(resolvedDir, { recursive: true });
    fs.appendFileSync(logPath, `${canonicalJson(envelope)}\n`, "utf8");
    return envelope;
  }

  function writeSnapshot(snapshot) {
    fs.mkdirSync(resolvedDir, { recursive: true });
    const tmpPath = `${snapshotPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, snapshotPath);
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

  return Object.freeze({
    dataDir: resolvedDir,
    logPath,
    snapshotPath,
    append,
    readAll,
    writeSnapshot,
    readSnapshot,
    verify,
  });
}
