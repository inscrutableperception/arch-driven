// Single registry for all runtime environment variables (mirrors Homebrew's env_config.rb).
// Discipline rule: env vars are only for secrets or values that differ per host/deployment —
// never policy knobs (retries, timeouts, page sizes) or derived subpaths. Keep <= 7 entries.
import path from "node:path";

export const ENV_KEYS = Object.freeze([
  "HOST",
  "PORT",
  "NODE_ENV",
  "EVENT_LOG_ENABLED",
  "STORAGE_BACKEND",
  "DATA_DIR",
  "CAPTURE_FIXTURES",
]);

const DEPRECATED_ENV = {
  // OLD_VAR: { replacement: "NEW_VAR", reason: "Renamed" },
};

const SUPPORTED_BACKENDS = new Set(["ndjson", "sqlite"]);

function warnDeprecatedEnv(rawEnv = process.env) {
  for (const [name, meta] of Object.entries(DEPRECATED_ENV)) {
    if (rawEnv[name] !== undefined) {
      const hint = meta.replacement ? ` Use ${meta.replacement} instead.` : "";
      console.warn(`Deprecated env var ${name}: ${meta.reason}.${hint}`);
    }
  }
}

export function loadEnv(rawEnv = process.env) {
  warnDeprecatedEnv(rawEnv);
  const nodeEnv = rawEnv.NODE_ENV ?? "development";
  const minPort = nodeEnv === "production" ? 1 : 0;
  const port = Number(rawEnv.PORT ?? 3000);
  if (!Number.isInteger(port) || port < minPort || port > 65535) {
    throw new Error(`Invalid PORT: ${rawEnv.PORT} (expected ${minPort}..65535)`);
  }
  const dataDir = typeof rawEnv.DATA_DIR === "string" && rawEnv.DATA_DIR.trim()
    ? path.resolve(rawEnv.DATA_DIR.trim())
    : path.resolve("data");
  const storageBackend = typeof rawEnv.STORAGE_BACKEND === "string" && rawEnv.STORAGE_BACKEND.trim()
    ? rawEnv.STORAGE_BACKEND.trim().toLowerCase()
    : "ndjson";
  if (!SUPPORTED_BACKENDS.has(storageBackend)) {
    throw new Error(`Unsupported STORAGE_BACKEND: "${storageBackend}" (expected one of: ${[...SUPPORTED_BACKENDS].join(", ")})`);
  }

  return Object.freeze({
    host: rawEnv.HOST ?? "127.0.0.1",
    port,
    nodeEnv,
    isProduction: nodeEnv === "production",
    captureFixtures: nodeEnv !== "production" && rawEnv.CAPTURE_FIXTURES === "1",
    captureDir: path.join(dataDir, "captures"),
    eventLogEnabled: rawEnv.EVENT_LOG_ENABLED === "1",
    storageBackend,
    dataDir,
  });
}

export const env = loadEnv();
