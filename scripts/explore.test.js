import test from "node:test";
import assert from "node:assert/strict";
import { runCheck } from "./check.js";
import { makeTempProject } from "./qa-tmp-repo.js";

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
export function step(_prev, _event, context) {
  void context.available.d1;
  void context.available.d2;
  void context.available.d3;
  void context.available.d4;
  void context.available.d5;
  return {
    state: { status: "ok" },
    effects: ["e1", "e2", "e3", "e4", "e5", "e6", "e7"].map((type) => ({ type, payload: {} })),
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
    deps: ["dep-alpha"],
  };

  const coreSource = `
export function step(_prev, event, context) {
  if (event.type === "alpha") {
    void context.available["dep-alpha"];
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
  assert.match(split, /cluster 1 \(cell candidate\) \[alpha -> ef_alpha, dep-alpha, alpha_done\]/);
  assert.match(split, /cluster 2 \(ui candidate\) \[beta -> beta_done\]/);
});

test("exploreAll runs a second transition pass from pass-1 states and expands oneOf branches", async (t) => {
  const contract = {
    id: "workflow",
    version: 1,
    in: {
      oneOf: [
        {
          type: "object",
          required: ["type"],
          properties: { type: { const: "start" } },
          additionalProperties: false,
        },
        {
          type: "object",
          required: ["type"],
          properties: { type: { const: "finish" } },
          additionalProperties: false,
        },
      ],
    },
    out: {
      type: "object",
      required: ["status"],
      properties: { status: { type: "string", enum: ["pending", "done"] } },
      additionalProperties: false,
    },
    effects: [],
    deps: [],
  };

  const coreSource = `
export function step(prevState, event) {
  if (prevState?.status === "pending" && event.type === "finish") {
    return { state: { status: "done" }, effects: [] };
  }
  return { state: { status: "pending" }, effects: [] };
}
`;

  const tmp = makeTempProject(t, "workflow", contract, coreSource);
  const res = await runCheck(tmp);
  assert.equal(res.ok, true, res.errors.join("\n"));
});
