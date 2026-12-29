import fs from "node:fs";
import path from "node:path";
import { generateAll } from "./gen.js";

const ID_RE = /^[a-z][a-z0-9-]*$/;
const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run") || args.includes("-n");
const name = args.find((a) => !a.startsWith("-"));

if (!name || !ID_RE.test(name)) {
  console.error("Usage: node scripts/new-cell.js <cell-name> [--dry-run]");
  process.exit(1);
}

const cellDir = path.join(process.cwd(), "cells", name);
if (fs.existsSync(cellDir)) {
  console.error(`Refusing to overwrite existing cell: cells/${name}/`);
  process.exit(1);
}

const contract = {
  id: name,
  version: 1,
  in: {
    type: "object",
    additionalProperties: false,
    required: ["type"],
    properties: {
      type: { type: "string" },
    },
  },
  out: {
    type: "object",
    additionalProperties: false,
    required: ["status"],
    properties: {
      status: { type: "string", enum: ["ok"] },
    },
  },
  effects: [],
  deps: [],
};

const CORE_STUB = `// TODO: Match event.type→contract.in, state.status→contract.out.enum, effects→shell/effects.js, deps→context.available; return plain data only (no I/O or mutation).
export function step(state, event, context) {
  return { state: { status: "ok" }, effects: [] };
}
`;

if (dryRun) {
  console.log(`Dry run — would create cells/${name}/:`);
  console.log(`  - cells/${name}/contract.json`);
  console.log(`  - cells/${name}/core.js`);
  console.log(`  - cells/${name}/fixtures/`);
  console.log(`  - shell/wiring.gen.js (updated)`);
  process.exit(0);
}

fs.mkdirSync(path.join(cellDir, "fixtures"), { recursive: true });
fs.writeFileSync(path.join(cellDir, "contract.json"), `${JSON.stringify(contract, null, 2)}\n`);
fs.writeFileSync(path.join(cellDir, "core.js"), CORE_STUB);
generateAll();

console.log(`Created cells/${name}/ (contract.json, core.js, fixtures/).`);
console.log("Run: npm run check");
