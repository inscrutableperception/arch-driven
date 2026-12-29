// Single registry for all runtime environment variables (mirrors Homebrew's env_config.rb).
const DEPRECATED_ENV = {
  // OLD_VAR: { replacement: "NEW_VAR", reason: "Renamed" },
};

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
  const port = Number(rawEnv.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT: ${rawEnv.PORT} (expected 1..65535)`);
  }
  const nodeEnv = rawEnv.NODE_ENV ?? "development";
  return Object.freeze({
    host: rawEnv.HOST ?? "0.0.0.0",
    port,
    nodeEnv,
    isProduction: nodeEnv === "production",
    captureFixtures: nodeEnv !== "production" && rawEnv.CAPTURE_FIXTURES === "1",
  });
}

export const env = loadEnv();
