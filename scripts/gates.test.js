import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runCheck } from "./check.js";
import { baseCell, makeRepo } from "./qa-tmp-repo.js";

test("passes on a valid repo and groups non-blocking advisories", async (t) => {
  const dir = makeRepo(t, {
    "kernel/unused.schema.json": { title: "Dead" },
    "shell/adapters/signer.js": `import * as jose from "jose";\nexport const sign = () => jose;\n`,
    "shell/server.js": [
      `import { assertSchema, canonicalJson, checkSafePattern, deepFreeze, validateSchema } from "../kernel/validate.js";`,
      `import { UNITS } from "./wiring.gen.js";`,
      `import { append_event } from "./effects.js";`,
      `import { sign } from "./adapters/signer.js";`,
      `import { step as catalogStep } from "../cells/catalog/core.js";`,
      `void assertSchema; void canonicalJson; void checkSafePattern; void deepFreeze; void validateSchema; void UNITS; void append_event; void sign; void catalogStep;`,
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
      core: `export function step() { return { state: { status: "ok" }, effects: [{ type: "sneaky_effect", payload: {} }] }; }\n`,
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
