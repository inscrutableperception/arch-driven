import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateAll } from "./gen.js";

const VALIDATE_SRC = fs.readFileSync(path.resolve("kernel/validate.js"), "utf8");

export function baseCell(id = "comments", overrides = {}) {
  const files = {
    [`cells/${id}/contract.json`]: {
      id,
      version: 1,
      in: { type: "object", required: ["type"], properties: { type: { type: "string" } } },
      out: { type: "object", required: ["status"], properties: { status: { type: "string", enum: ["ok"] } } },
      effects: [],
      deps: [],
      ...overrides.contract,
    },
    [`cells/${id}/core.js`]:
      overrides.core ??
      `export function step() { return { state: { status: "ok" }, effects: [] }; }\n`,
  };
  if (overrides.fixture) {
    files[`cells/${id}/fixtures/basic.json`] = overrides.fixture;
  }
  return files;
}

function repoDefaults() {
  return {
    ...baseCell("catalog", {
      contract: { effects: ["append_event"] },
      core: `export function step() { return { state: { status: "ok" }, effects: [{ type: "append_event", payload: {} }] }; }\n`,
    }),
    "kernel/validate.js": VALIDATE_SRC,
    "shell/effects.js": `export function append_event() {}\n`,
    "shell/server.js": [
      `import { assertSchema, canonicalJson, checkSafePattern, deepFreeze, validateSchema } from "../kernel/validate.js";`,
      `import { UNITS } from "./wiring.gen.js";`,
      `import { append_event } from "./effects.js";`,
      `import { step as catalogStep } from "../cells/catalog/core.js";`,
      `void assertSchema; void canonicalJson; void checkSafePattern; void deepFreeze; void validateSchema; void UNITS; void append_event; void catalogStep;`,
      "",
    ].join("\n"),
  };
}

export function makeTempProject(t, cellName, contract, coreSource) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "arch-driven-advisory-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const cellDir = path.join(tmp, "cells", cellName);
  fs.mkdirSync(path.join(cellDir, "fixtures"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "shell"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ type: "module" }));
  fs.writeFileSync(path.join(cellDir, "contract.json"), JSON.stringify(contract, null, 2));
  fs.writeFileSync(path.join(cellDir, "core.js"), coreSource);

  const effectExports = (contract.effects ?? [])
    .map((ef) => `export function ${ef}() {}`)
    .join("\n");
  fs.writeFileSync(path.join(tmp, "shell", "effects.js"), `${effectExports}\n`);
  fs.writeFileSync(
    path.join(tmp, "shell", "server.js"),
    `import "./wiring.gen.js";\nimport "./effects.js";\n`,
  );

  generateAll(tmp);
  return tmp;
}

export function makeRepo(t, files = {}, { skipGen = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "charter-check-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ type: "module", charter: { shellAllowlist: ["jose"] } }),
  );
  const allFiles = { ...repoDefaults(), ...files };
  for (const [relPath, content] of Object.entries(allFiles)) {
    const full = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, typeof content === "string" ? content : JSON.stringify(content, null, 2));
  }
  if (!skipGen) generateAll(dir);
  return dir;
}
