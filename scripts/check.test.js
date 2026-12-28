import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { generateAll } from "./gen.js";
import { runCheck } from "./check.js";

const VALIDATE_SRC = fs.readFileSync(path.resolve("kernel/validate.js"), "utf8");

function baseCell(id = "comments", overrides = {}) {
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
      core: `export function step() { return { state: { status: "ok" }, effects: ["append_event"] }; }\n`,
    }),
    "kernel/validate.js": VALIDATE_SRC,
    "shell/effects.js": `export function append_event() {}\n`,
    "shell/server.js": [
      `import { assertSchema } from "../kernel/validate.js";`,
      `import { UNITS } from "./wiring.gen.js";`,
      `import { append_event } from "./effects.js";`,
      `import { step as catalogStep } from "../cells/catalog/core.js";`,
      `void assertSchema; void UNITS; void append_event; void catalogStep;`,
      "",
    ].join("\n"),
  };
}

function makeTempProject(t, cellName, contract, coreSource) {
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

function makeRepo(t, files = {}, { skipGen = false } = {}) {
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

test("passes on a valid repo and groups non-blocking advisories", async (t) => {
  const dir = makeRepo(t, {
    "kernel/unused.schema.json": { title: "Dead" },
    "shell/adapters/signer.js": `import * as jose from "jose";\nexport const sign = () => jose;\n`,
    "shell/server.js": [
      `import { assertSchema } from "../kernel/validate.js";`,
      `import { UNITS } from "./wiring.gen.js";`,
      `import { append_event } from "./effects.js";`,
      `import { sign } from "./adapters/signer.js";`,
      `import { step as catalogStep } from "../cells/catalog/core.js";`,
      `void assertSchema; void UNITS; void append_event; void sign; void catalogStep;`,
      "",
    ].join("\n"),
    ...baseCell("comments"),
  });
  const res = await runCheck(dir);
  const adv = res.advisories.join("\n");
  assert.equal(res.ok, true, res.errors.join("\n"));
  assert.equal(res.unitCount, 2);
  assert.match(adv, /Empty fixtures:.*cells\/comments/);
  assert.match(adv, /Unused files: kernel\/unused\.schema\.json/);
});

test("gate 1: blocks Date and cross-cell imports inside cells/*/core.js", async (t) => {
  const dir = makeRepo(t, {
    ...baseCell("comments", {
      core: `import other from "../grading/core.js";\nexport function step() { return { state: { status: String(Date.now()) }, effects: [] }; }\n`,
    }),
  });
  const res = await runCheck(dir);
  const err = res.errors.join("\n");
  assert.equal(res.ok, false);
  assert.match(err, /forbidden "Date"/);
  assert.match(err, /cell core may import only local contract\.json/);
});

test("gate 1: blocks non-allowlisted or multi-package adapters", async (t) => {
  const dir = makeRepo(t, {
    "shell/adapters/bad.js": `import express from "express";\nexport default express;\n`,
    "shell/server.js": [
      `import { assertSchema } from "../kernel/validate.js";`,
      `import { append_event } from "./effects.js";`,
      `import bad from "./adapters/bad.js";`,
      `import { step as catalogStep } from "../cells/catalog/core.js";`,
      `void assertSchema; void append_event; void bad; void catalogStep;`,
      "",
    ].join("\n"),
  });
  const res = await runCheck(dir);
  assert.equal(res.ok, false);
  assert.match(res.errors.join("\n"), /"express" not in charter\.shellAllowlist/);
});

test("gate 2 + explore: catches incomplete cells, bad saved fixtures, and unreachable statuses", async (t) => {
  const dir = makeRepo(t, {
    "cells/incomplete/contract.json": {
      id: "incomplete",
      version: 1,
      in: { type: "object" },
      out: { type: "object" },
      effects: [],
      deps: [],
    },
    ...baseCell("comments", {
      contract: {
        out: { type: "object", required: ["status"], properties: { status: { type: "string", enum: ["ok", "unavailable"] } } },
      },
      core: `export function step() { return { state: { status: "ok" }, effects: ["sneaky_effect"] }; }\n`,
      fixture: { state: {}, event: { type: "ping" }, context: {}, expect: { state: { status: "unavailable" }, effects: [] } },
    }),
  });
  const res = await runCheck(dir);
  const err = res.errors.join("\n");
  assert.equal(res.ok, false);
  assert.match(err, /cells\/incomplete: missing core\.js/);
  assert.match(err, /undeclared effect "sneaky_effect"/);
  assert.match(err, /state expected/);
  assert.match(err, /Unreachable out\.status: comments "unavailable"/);
});

test("gate 3: catches missing or out-of-sync shell/wiring.gen.js", async (t) => {
  const dir = makeRepo(t, {
    "shell/wiring.gen.js": `// stale\nexport const UNITS = Object.freeze({});\n`,
    ...baseCell("comments"),
  }, { skipGen: true });
  const res = await runCheck(dir);
  assert.equal(res.ok, false);
  assert.match(res.errors.join("\n"), /shell\/wiring\.gen\.js: out of sync with contract\.json files/);
});

test("gate 4: catches missing/dead effect handlers, unwired deps, and dangling refs", async (t) => {
  const dir = makeRepo(t, {
    ...baseCell("catalog", {
      contract: { effects: ["append_event"], deps: ["comments"] },
      core: `export function step() { return { state: { status: "ok" }, effects: ["append_event"] }; }\n`,
    }),
    ...baseCell("comments"),
    "shell/effects.js": `export function dead_handler() {}\n`,
    "shell/server.js": `import { assertSchema } from "../kernel/validate.js";\nconst p = "cells/deleted-cell/core.js";\nvoid assertSchema; void p;\n`,
  });
  const res = await runCheck(dir);
  const err = res.errors.join("\n");
  assert.equal(res.ok, false);
  assert.match(err, /Missing handlers: append_event/);
  assert.match(err, /Dead handlers: dead_handler/);
  assert.match(err, /dangling ref to cells\/deleted-cell\//);
});

test("self-discovered cell ordering sorts by optional nav.order then id", async (t) => {
  const dir = makeRepo(t, {
    ...baseCell("profile", {
      contract: { nav: { group: "primary", order: 20, label: "Profile" } },
    }),
    ...baseCell("messages", {
      contract: { nav: { group: "primary", order: 15, label: "Messages" } },
    }),
    ...baseCell("catalog", {
      contract: {
        effects: ["append_event"],
        nav: { group: "primary", order: 10, label: "Catalog" },
      },
      core: `export function step() { return { state: { status: "ok" }, effects: ["append_event"] }; }\n`,
    }),
  });
  const wiring = await import(pathToFileURL(path.join(dir, "shell/wiring.gen.js")).href);
  const ordered = (wiring.NAV?.primary ?? []).map((item) => item.id);
  assert.deepEqual(ordered, ["catalog", "messages", "profile"]);
});
//   const contract = {
//     id: "mixed",
//     version: 1,
//     in: {
//       type: "object",
//       required: ["type"],
//       properties: {
//         type: { type: "string", enum: ["alpha", "beta"] },
//       },
//       additionalProperties: false,
//     },
//     out: {
//       type: "object",
//       required: ["status"],
//       properties: {
//         status: { type: "string", enum: ["alpha_done", "beta_done"] },
//       },
//       additionalProperties: false,
//     },
//     effects: ["ef_alpha", "ef_beta"],
//     deps: ["dep_alpha", "dep_beta"],
//   };

//   const coreSource = `
// export function step(_prev, event, context) {
//   if (event.type === "alpha") {
//     void context.available.dep_alpha;
//     return { state: { status: "alpha_done" }, effects: [{ type: "ef_alpha" }] };
//   }
//   void context.available.dep_beta;
//   return { state: { status: "beta_done" }, effects: [{ type: "ef_beta" }] };
// }
// `;

//   const tmp = makeTempProject(t, "mixed", contract, coreSource);
//   const res = await runCheck(tmp);

//   assert.equal(res.ok, true, `unexpected errors: ${res.errors.join("; ")}`);
//   const split = res.advisories.find((a) => a.startsWith("Split candidate in mixed:"));
//   assert.ok(split, `expected split advisory, got: ${JSON.stringify(res.advisories)}`);
//   assert.match(split, /cluster 1 \[alpha -> ef_alpha, dep_alpha, alpha_done\]/);
//   assert.match(split, /cluster 2 \[beta -> ef_beta, dep_beta, beta_done\]/);
// });

test("reports non-blocking advisories when deps and effects exceed caps", async (t) => {
  const contract = {
    id: "bloated",
    version: 1,
    in: {
      type: "object",
      required: ["type"],
      properties: {
        type: { type: "string", enum: ["run"] },
      },
      additionalProperties: false,
    },
    out: {
      type: "object",
      required: ["status"],
      properties: {
        status: { type: "string", enum: ["ok"] },
      },
      additionalProperties: false,
    },
    deps: ["d1", "d2", "d3", "d4", "d5"],
    effects: ["e1", "e2", "e3", "e4", "e5", "e6", "e7"],
  };

  const coreSource = `
export function step() {
  return {
    state: { status: "ok" },
    effects: ["e1", "e2", "e3", "e4", "e5", "e6", "e7"].map((type) => ({ type })),
  };
}
`;

  const tmp = makeTempProject(t, "bloated", contract, coreSource);
  const res = await runCheck(tmp);

  assert.equal(res.ok, true, `unexpected errors: ${res.errors.join("; ")}`);
  assert.ok(
    res.advisories.includes("High deps count: cells/bloated declares 5 deps (recommended <= 4)"),
    `missing deps cap advisory in: ${JSON.stringify(res.advisories)}`,
  );
  assert.ok(
    res.advisories.includes("High effects count: cells/bloated declares 7 effects (recommended <= 6)"),
    `missing effects cap advisory in: ${JSON.stringify(res.advisories)}`,
  );
});

test("reports a non-blocking split candidate advisory with cell and ui labels", async (t) => {
  const contract = {
    id: "mixed",
    version: 1,
    in: {
      type: "object",
      required: ["type"],
      properties: {
        type: { type: "string", enum: ["alpha", "beta"] },
      },
      additionalProperties: false,
    },
    out: {
      type: "object",
      required: ["status"],
      properties: {
        status: { type: "string", enum: ["alpha_done", "beta_done"] },
      },
      additionalProperties: false,
    },
    effects: ["ef_alpha"],
    deps: ["dep_alpha"],
  };

  const coreSource = `
export function step(_prev, event, context) {
  if (event.type === "alpha") {
    void context.available.dep_alpha;
    return { state: { status: "alpha_done" }, effects: [{ type: "ef_alpha" }] };
  }
  return { state: { status: "beta_done" }, effects: [] };
}
`;

  const tmp = makeTempProject(t, "mixed", contract, coreSource);
  const res = await runCheck(tmp);

  assert.equal(res.ok, true, `unexpected errors: ${res.errors.join("; ")}`);
  const split = res.advisories.find((a) => a.startsWith("Split candidate in mixed:"));
  assert.ok(split, `expected split advisory, got: ${JSON.stringify(res.advisories)}`);
  assert.match(split, /cluster 1 \(cell candidate\) \[alpha -> ef_alpha, dep_alpha, alpha_done\]/);
  assert.match(split, /cluster 2 \(ui candidate\) \[beta -> beta_done\]/);
});

