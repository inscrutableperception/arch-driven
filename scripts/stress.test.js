import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runCheck } from "./check.js";
import { generateAll } from "./gen.js";
import { createEventStore } from "../shell/event-store.js";
import { baseCell, makeRepo } from "./qa-tmp-repo.js";

test("repository baseline passes single gate cleanly with zero errors and zero advisories", async () => {
  const res = await runCheck(process.cwd());
  assert.equal(res.ok, true, res.errors.join("\n"));
  assert.deepEqual(res.advisories, []);
});

test("stress 1: breaking schema evolution v1 -> v2 -> v3 preserves old NDJSON history via chained upcast", async (t) => {
  const dir = makeRepo(t, {
    ".gitignore": "data/\n",
    ...baseCell("comments", {
      contract: {
        in: {
          type: "object",
          additionalProperties: false,
          required: ["type", "text"],
          properties: { type: { const: "post" }, text: { type: "string" } },
        },
        out: {
          type: "object",
          additionalProperties: false,
          required: ["status", "items"],
          properties: {
            status: { const: "ok" },
            items: { type: "array", items: { type: "string" } },
          },
        },
      },
      core: [
        `export function step(state, event) {`,
        `  return { state: { status: "ok", items: [...(state.items ?? []), event.text] }, effects: [] };`,
        `}`,
        "",
      ].join("\n"),
      fixture: {
        schemaVersion: 1,
        state: {},
        event: { type: "post", text: "first" },
        context: {},
        expect: { state: { status: "ok", items: ["first"] }, effects: [] },
      },
    }),
  });

  // Record a real v1 event envelope into the durable NDJSON store.
  const store = createEventStore(path.join(dir, "data"));
  const v1Wiring = await import(pathToFileURL(path.join(dir, "shell/wiring.gen.js")).href);
  const v1Unit = v1Wiring.UNITS.comments;
  const v1Event = { type: "post", text: "hello v1" };
  const v1Out = v1Unit.step({}, v1Event, { available: {} }).state;
  store.append({
    unitId: "comments",
    schemaVersion: 1,
    schemaHash: v1Unit.schemaHash,
    timestamp: "2026-12-28T00:00:00Z",
    event: v1Event,
    effects: [],
    state: v1Out,
  });

  // Evolve to v2: rename `text` -> `body` (breaking change).
  const cp = path.join(dir, "cells/comments/contract.json");
  const corePath = path.join(dir, "cells/comments/core.js");
  const v2Contract = {
    ...JSON.parse(fs.readFileSync(cp, "utf8")),
    in: {
      type: "object",
      additionalProperties: false,
      required: ["type", "body"],
      properties: { type: { const: "post" }, body: { type: "string", minLength: 1 } },
    },
  };
  fs.writeFileSync(cp, JSON.stringify(v2Contract, null, 2));
  const blockedV2 = await runCheck(dir);
  assert.equal(blockedV2.ok, false);
  assert.match(blockedV2.errors.join("\n"), /comments: in\/out schema changed at v1/);

  generateAll(dir);
  assert.equal(JSON.parse(fs.readFileSync(cp, "utf8")).version, 2);

  // Now simulate contradictory v3: require `visibility` enum ("public" | "private") and drop bare posts.
  const v3Contract = {
    ...JSON.parse(fs.readFileSync(cp, "utf8")),
    version: 3,
    in: {
      type: "object",
      additionalProperties: false,
      required: ["type", "body", "visibility"],
      properties: {
        type: { const: "post" },
        body: { type: "string", minLength: 1 },
        visibility: { type: "string", enum: ["public", "private"] },
      },
    },
    out: {
      type: "object",
      additionalProperties: false,
      required: ["status", "items"],
      properties: {
        status: { const: "ok" },
        items: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["body", "visibility"],
            properties: {
              body: { type: "string" },
              visibility: { type: "string", enum: ["public", "private"] },
            },
          },
        },
      },
    },
  };
  fs.writeFileSync(cp, JSON.stringify(v3Contract, null, 2));
  fs.writeFileSync(
    corePath,
    [
      `export function step(state, event) {`,
      `  return {`,
      `    state: { status: "ok", items: [...(state.items ?? []), { body: event.body, visibility: event.visibility }] },`,
      `    effects: [],`,
      `  };`,
      `}`,
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(dir, "cells/comments/fixtures/basic.json"),
    JSON.stringify({
      schemaVersion: 1,
      state: {},
      event: { type: "post", text: "first" },
      context: {},
      expect: { state: { status: "ok", items: [{ body: "first", visibility: "public" }] }, effects: [] },
    }, null, 2),
  );
  fs.writeFileSync(
    path.join(dir, "kernel/upcast.js"),
    [
      `export function upcast(unitId, fromVersion, event) {`,
      `  if (unitId === "comments" && fromVersion === 1) {`,
      `    const { text, ...rest } = event;`,
      `    return { ...rest, body: text ?? "migrated" };`,
      `  }`,
      `  if (unitId === "comments" && fromVersion === 2) {`,
      `    return { ...event, visibility: "public" };`,
      `  }`,
      `  return { ...event };`,
      `}`,
      `export function upcastTo(unitId, fromVersion, targetVersion, event) {`,
      `  let cur = structuredClone(event);`,
      `  for (let v = fromVersion; v < targetVersion; v++) cur = upcast(unitId, v, cur);`,
      `  return cur;`,
      `}`,
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(dir, "shell/server.js"),
    [
      `import { assertSchema, canonicalJson, checkSafePattern, deepFreeze, validateSchema } from "../kernel/validate.js";`,
      `import { upcast, upcastTo } from "../kernel/upcast.js";`,
      `import { UNITS } from "./wiring.gen.js";`,
      `import { append_event } from "./effects.js";`,
      `import { step as catalogStep } from "../cells/catalog/core.js";`,
      `void assertSchema; void canonicalJson; void checkSafePattern; void deepFreeze; void validateSchema;`,
      `void upcast; void upcastTo; void UNITS; void append_event; void catalogStep;`,
      "",
    ].join("\n"),
  );
  generateAll(dir);

  const passedV3 = await runCheck(dir);
  assert.equal(passedV3.ok, true, passedV3.errors.join("\n"));

  // Replay historical v1 NDJSON record through v3 unit and chained upcaster.
  const upcastMod = await import(pathToFileURL(path.join(dir, "kernel/upcast.js")).href);
  const v3Stat = fs.statSync(corePath);
  const v3Core = await import(`${pathToFileURL(corePath).href}?m=${v3Stat.mtimeMs}-${v3Stat.size}`);
  const replayRes = store.verify(
    {
      comments: {
        version: 3,
        schemaHash: "v3hash",
        in: v3Contract.in,
        out: v3Contract.out,
        step: v3Core.step,
      },
    },
    { upcastFn: upcastMod.upcast },
  );
  assert.equal(replayRes.ok, true, replayRes.error);
  assert.equal(replayRes.migrated, 1);
  assert.deepEqual(replayRes.states.comments, {
    status: "ok",
    items: [{ body: "hello v1", visibility: "public" }],
  });
});

test("stress 2: deleting a sibling cell preserves degraded operation and catches dangling refs", async (t) => {
  const dir = makeRepo(t, {
    ...baseCell("transcript"),
    ...baseCell("catalog", {
      contract: { deps: ["transcript"] },
      core: [
        `export function step(_state, _event, context) {`,
        `  if (context.available?.transcript) return { state: { status: "ok" }, effects: [] };`,
        `  return { state: { status: "degraded" }, effects: [] };`,
        `}`,
        "",
      ].join("\n"),
    }),
    ...baseCell("catalog", {
      contract: {
        deps: ["transcript"],
        out: {
          type: "object",
          required: ["status"],
          properties: { status: { type: "string", enum: ["ok", "degraded"] } },
        },
      },
      core: [
        `export function step(_state, _event, context) {`,
        `  return { state: { status: context.available?.transcript ? "ok" : "degraded" }, effects: [] };`,
        `}`,
        "",
      ].join("\n"),
    }),
    "shell/effects.js": `\n`,
    "shell/server.js": [
      `import { assertSchema, canonicalJson, checkSafePattern, deepFreeze, validateSchema } from "../kernel/validate.js";`,
      `import { UNITS } from "./wiring.gen.js";`,
      `import "./effects.js";`,
      `import { step as catalogStep } from "../cells/catalog/core.js";`,
      `import { step as transcriptStep } from "../cells/transcript/core.js";`,
      `void assertSchema; void canonicalJson; void checkSafePattern; void deepFreeze; void validateSchema;`,
      `void UNITS; void catalogStep; void transcriptStep;`,
      "",
    ].join("\n"),
  });

  const initial = await runCheck(dir);
  assert.equal(initial.ok, true, initial.errors.join("\n"));

  // Delete sibling cell directly while hard import remains in shell/server.js.
  fs.rmSync(path.join(dir, "cells/transcript"), { recursive: true, force: true });
  const dangling = await runCheck(dir);
  assert.equal(dangling.ok, false);
  assert.match(dangling.errors.join("\n"), /dangling ref to cells\/transcript\//);

  // Remove the hard import and regenerate wiring; catalog still passes and emits degraded state.
  fs.writeFileSync(
    path.join(dir, "shell/server.js"),
    [
      `import { assertSchema, canonicalJson, checkSafePattern, deepFreeze, validateSchema } from "../kernel/validate.js";`,
      `import { UNITS } from "./wiring.gen.js";`,
      `import "./effects.js";`,
      `import { step as catalogStep } from "../cells/catalog/core.js";`,
      `void assertSchema; void canonicalJson; void checkSafePattern; void deepFreeze; void validateSchema;`,
      `void UNITS; void catalogStep;`,
      "",
    ].join("\n"),
  );
  generateAll(dir);
  const recovered = await runCheck(dir);
  assert.equal(recovered.ok, true, recovered.errors.join("\n"));

  const catalogCore = await import(pathToFileURL(path.join(dir, "cells/catalog/core.js")).href);
  assert.deepEqual(catalogCore.step({}, { type: "ping" }, { available: {} }), {
    state: { status: "degraded" },
    effects: [],
  });
});

test("stress 3: reversing an effect and splitting a mixed cell leaves zero dead handlers and zero waivers", async (t) => {
  const dir = makeRepo(t, {
    ...baseCell("mixed", {
      contract: {
        in: { type: "object", additionalProperties: false, required: ["type"], properties: { type: { type: "string", enum: ["a", "b"] } } },
        out: { type: "object", additionalProperties: false, required: ["status"], properties: { status: { type: "string", enum: ["a_ok", "b_ok"] } } },
        effects: ["send_mail"],
      },
      core: [
        `export function step(_state, event) {`,
        `  if (event.type === "a") return { state: { status: "a_ok" }, effects: [{ type: "send_mail", payload: {} }] };`,
        `  return { state: { status: "b_ok" }, effects: [] };`,
        `}`,
        "",
      ].join("\n"),
    }),
    "shell/effects.js": `export function append_event() {}\nexport function send_mail() {}\n`,
  });

  const before = await runCheck(dir);
  assert.equal(before.ok, true, before.errors.join("\n"));
  assert.ok(before.advisories.some((a) => a.startsWith("Split candidate in mixed:")));

  // Reverse the effect and split `mixed` into two cohesive cells (`flow-a` without send_mail, `flow-b`).
  fs.rmSync(path.join(dir, "cells/mixed"), { recursive: true, force: true });
  for (const [id, ev, status] of [["flow-a", "a", "a_ok"], ["flow-b", "b", "b_ok"]]) {
    const cDir = path.join(dir, "cells", id);
    fs.mkdirSync(path.join(cDir, "fixtures"), { recursive: true });
    fs.writeFileSync(
      path.join(cDir, "contract.json"),
      JSON.stringify({
        id,
        version: 1,
        in: { type: "object", additionalProperties: false, required: ["type"], properties: { type: { const: ev } } },
        out: { type: "object", additionalProperties: false, required: ["status"], properties: { status: { const: status } } },
        effects: [],
        deps: [],
      }, null, 2),
    );
    fs.writeFileSync(
      path.join(cDir, "core.js"),
      `export function step() { return { state: { status: "${status}" }, effects: [] }; }\n`,
    );
  }
  generateAll(dir);

  const deadHandler = await runCheck(dir);
  assert.equal(deadHandler.ok, false);
  assert.match(deadHandler.errors.join("\n"), /Dead handlers: send_mail/);

  fs.writeFileSync(path.join(dir, "shell/effects.js"), `export function append_event() {}\n`);
  const after = await runCheck(dir);
  assert.equal(after.ok, true, after.errors.join("\n"));
  assert.ok(!after.advisories.some((a) => a.startsWith("Split candidate")));
});
