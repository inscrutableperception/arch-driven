import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateSchema } from "../kernel/validate.js";
import { replayLog, verifyLogIntegrity } from "../kernel/replay.js";
import { createEventStore } from "../shell/event-store.js";
import { runCheck } from "./check.js";
import { baseCell, makeRepo } from "./qa-tmp-repo.js";

test("validateSchema enforces oneOf, anyOf, null, maximum, maxLength, minItems, maxItems, and uniqueItems", () => {
  const unionSchema = {
    oneOf: [
      { type: "object", required: ["kind", "a"], properties: { kind: { const: "a" }, a: { type: "integer", maximum: 10 } }, additionalProperties: false },
      { type: "object", required: ["kind", "b"], properties: { kind: { const: "b" }, b: { type: "string", maxLength: 4 } }, additionalProperties: false },
    ],
  };
  assert.deepEqual(validateSchema(unionSchema, { kind: "a", a: 5 }), []);
  assert.deepEqual(validateSchema(unionSchema, { kind: "b", b: "ok" }), []);
  assert.match(validateSchema(unionSchema, { kind: "a", a: 11 }).join("; "), /oneOf/);
  assert.match(validateSchema(unionSchema, { kind: "b", b: "too-long" }).join("; "), /oneOf/);

  const anyOfSchema = { anyOf: [{ type: "null" }, { type: "string", minLength: 1 }] };
  assert.deepEqual(validateSchema(anyOfSchema, null), []);
  assert.deepEqual(validateSchema(anyOfSchema, "hi"), []);
  assert.match(validateSchema(anyOfSchema, "").join("; "), /anyOf/);

  const arrSchema = { type: "array", minItems: 1, maxItems: 3, uniqueItems: true, items: { type: "string" } };
  assert.deepEqual(validateSchema(arrSchema, ["a", "b"]), []);
  assert.match(validateSchema(arrSchema, []).join("; "), /length >= 1/);
  assert.match(validateSchema(arrSchema, ["a", "b", "c", "d"]).join("; "), /length <= 3/);
  assert.match(validateSchema(arrSchema, ["a", "a"]).join("; "), /unique array items/);
});

test("NDJSON event store appends, writes atomic snapshots, replays deterministically, and rejects corruption", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "arch-driven-store-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const store = createEventStore(tmp);
  const units = {
    counter: {
      version: 1,
      schemaHash: "abc123",
      in: { type: "object", required: ["type", "delta"], properties: { type: { const: "add" }, delta: { type: "integer" } }, additionalProperties: false },
      out: { type: "object", required: ["status", "total"], properties: { status: { const: "ok" }, total: { type: "integer" } }, additionalProperties: false },
      step(state, event) {
        return { state: { status: "ok", total: (state.total ?? 0) + event.delta }, effects: [] };
      },
    },
  };

  store.append({
    unitId: "counter",
    schemaVersion: 1,
    schemaHash: "abc123",
    timestamp: "2026-12-28T00:00:00Z",
    event: { type: "add", delta: 3 },
    effects: [],
    state: { status: "ok", total: 3 },
  });
  store.append({
    unitId: "counter",
    schemaVersion: 1,
    schemaHash: "abc123",
    timestamp: "2026-12-28T00:00:01Z",
    event: { type: "add", delta: 4 },
    effects: [],
    state: { status: "ok", total: 7 },
  });

  const replayed = store.verify(units);
  assert.equal(replayed.ok, true, replayed.error);
  assert.equal(replayed.count, 2);
  assert.deepEqual(replayed.states.counter, { status: "ok", total: 7 });

  store.writeSnapshot({ version: 1, states: replayed.states });
  assert.deepEqual(store.readSnapshot(), { version: 1, states: { counter: { status: "ok", total: 7 } } });

  // Verify entryHash tampering fails loudly with exact seq.
  const envelopes = store.readAll();
  const tampered = structuredClone(envelopes);
  tampered[1].event.delta = 999;
  const badHash = replayLog(tampered, units);
  assert.equal(badHash.ok, false);
  assert.equal(badHash.seq, 2);
  assert.match(badHash.error, /entryHash mismatch/);

  // Verify prevHash break fails loudly with exact seq.
  const brokenChain = structuredClone(envelopes);
  brokenChain[1].prevHash = "0".repeat(64);
  const badChain = verifyLogIntegrity(brokenChain);
  assert.equal(badChain.ok, false);
  assert.equal(badChain.seq, 2);
  assert.match(badChain.error, /prevHash chain/);

  // Verify truncated trailing line without newline fails loudly on read.
  fs.appendFileSync(store.logPath, '{"seq":3');
  assert.throws(() => store.readAll(), /seq 3: truncated trailing line/);
});

test("hardened Gate 1, Gate 2, and Gate 4 catch globals, mutation, duplicates, self-deps, and export styles", async (t) => {
  const dir = makeRepo(t, {
    ...baseCell("impure", {
      contract: { effects: ["ef_a", "ef_a"], deps: ["impure", "other", "other"] },
      core: [
        `export function step(state) {`,
        `  const g = globalThis;`,
        `  const cwd = process.cwd();`,
        `  const t = setTimeout(() => {}, 0);`,
        `  const x = eval("1");`,
        `  state.mutated = true;`,
        `  void g; void cwd; void t; void x;`,
        `  return { state: { status: "ok" }, effects: ["ef_a"] };`,
        `}`,
        "",
      ].join("\n"),
      fixture: { state: {}, event: { type: "ping" }, context: {} },
    }),
    ...baseCell("mutator", {
      core: `export function step(state) { state.touched = true; return { state: { status: "ok" }, effects: [] }; }\n`,
      fixture: { state: {}, event: { type: "ping" }, context: {} },
    }),
    "shell/effects.js": [
      `export const append_event = () => {};`,
      `const ef_a = () => {};`,
      `export { ef_a };`,
      "",
    ].join("\n"),
  });

  const res = await runCheck(dir);
  const err = res.errors.join("\n");
  assert.equal(res.ok, false);
  assert.match(err, /forbidden "globalThis"/);
  assert.match(err, /forbidden "process global"/);
  assert.match(err, /forbidden "timer"/);
  assert.match(err, /forbidden "eval"/);
  assert.match(err, /duplicate effects \(ef_a\)/);
  assert.match(err, /duplicate deps \(other\)/);
  assert.match(err, /self-dependency forbidden \("impure"/);
  // Both `export const append_event` and `export { ef_a }` must be recognized as valid handlers.
  assert.doesNotMatch(err, /Missing handlers:/);
  assert.doesNotMatch(err, /Dead handlers:/);

  const mutatorDir = makeRepo(t, {
    ...baseCell("mutator", {
      core: `export function step(state) { state.touched = true; return { state: { status: "ok" }, effects: [] }; }\n`,
      fixture: { state: {}, event: { type: "ping" }, context: {} },
    }),
  });
  const mutRes = await runCheck(mutatorDir);
  assert.equal(mutRes.ok, false);
  assert.match(mutRes.errors.join("\n"), /mutator.*mutated input state in place/);
});
