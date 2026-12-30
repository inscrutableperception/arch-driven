// Gate 3 (Codegen & Config Sync): Ensures shell/wiring.gen.js matches contract.json files
// and .env.example / deploy/env.example keys stay in sync with ENV_KEYS in shell/env.js.
import fs from "node:fs";
import path from "node:path";
import { buildWiringSource, parseEnvExampleKeys, parseEnvKeysFromSource } from "../gen.js";

const ENV_EXAMPLE_PATHS = [".env.example", "deploy/env.example"];

export function runGate3({ root, fail }) {
  const outPath = path.join(root, "shell", "wiring.gen.js");
  const expected = buildWiringSource(root);
  if (!fs.existsSync(outPath) || fs.readFileSync(outPath, "utf8") !== expected) {
    fail(3, `shell/wiring.gen.js: out of sync with contract.json files (run: node scripts/gen.js)`, "G3_GEN_SYNC");
  }

  const envJsPath = path.join(root, "shell", "env.js");
  if (!fs.existsSync(envJsPath)) return;
  const expectedKeys = parseEnvKeysFromSource(fs.readFileSync(envJsPath, "utf8"));
  if (!expectedKeys) return;
  const expectedSet = new Set(expectedKeys);

  for (const relEnv of ENV_EXAMPLE_PATHS) {
    const full = path.join(root, relEnv);
    if (!fs.existsSync(full)) continue;
    const actualKeys = parseEnvExampleKeys(fs.readFileSync(full, "utf8"));
    const actualSet = new Set(actualKeys);
    const missing = expectedKeys.filter((k) => !actualSet.has(k));
    const extra = actualKeys.filter((k) => !expectedSet.has(k));
    if (missing.length > 0 || extra.length > 0) {
      const parts = [
        ...(missing.length ? [`missing: ${missing.join(", ")}`] : []),
        ...(extra.length ? [`extra: ${extra.join(", ")}`] : []),
      ];
      fail(3, `${relEnv}: out of sync with shell/env.js ENV_KEYS (${parts.join("; ")}) — run: node scripts/check.js --fix`, "G3_ENV_SYNC");
    }
  }
}
