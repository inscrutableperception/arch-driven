// Gate 3 (Codegen Sync): Ensures shell/wiring.gen.js matches all contract.json files.
import fs from "node:fs";
import path from "node:path";
import { buildWiringSource } from "../gen.js";

export function runGate3({ root, fail }) {
  const outPath = path.join(root, "shell", "wiring.gen.js");
  const expected = buildWiringSource(root);
  if (!fs.existsSync(outPath) || fs.readFileSync(outPath, "utf8") !== expected) {
    fail(3, `shell/wiring.gen.js: out of sync with contract.json files (run: node scripts/gen.js)`);
  }
}
