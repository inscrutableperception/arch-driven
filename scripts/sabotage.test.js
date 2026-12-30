import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertAdapterContract } from "../shell/storage.js";
import { buildAvailableMap, runDispatch } from "../shell/runtime.js";
import { applySafeFixes, runCheck } from "./check.js";
import { assertDiagnosticCompleteness, DIAGNOSTIC_RULES } from "./diagnostics.js";
import { generateAll } from "./gen.js";
import { baseCell, makeRepo } from "./qa-tmp-repo.js";

test("sabotage 1: blocks orphan helper file inside cells/<name>/ and scans it for purity", async (t) => {
  const dir = makeRepo(t, {
    "cells/catalog/helper.js": `export const extra = () => Date.now();\n`,
  });
  const res = await runCheck(dir);
  const err = res.errors.join("\n");
  assert.equal(res.ok, false);
  assert.match(err, /cells\/catalog\/helper\.js: forbidden "Date"/);
  assert.match(err, /cells\/catalog\/helper\.js: orphan file inside cell/);
});

test("sabotage 2: blocks unreferenced file inside shell/ (outside shell/adapters/)", async (t) => {
  const dir = makeRepo(t, {
    "shell/stray.js": `export const stray = 1;\n`,
  });
  const res = await runCheck(dir);
  const err = res.errors.join("\n");
  assert.equal(res.ok, false);
  assert.match(err, /shell\/stray\.js: unreferenced file inside shell\//);
  assert.match(err, /shell\/stray\.js: unused export "stray"/);
});

test("sabotage 3: blocks unlisted top-level repo-root files while allowing LICENSE, CITATION.cff, and gitignored paths", async (t) => {
  const dir = makeRepo(t, {
    "LICENSE": "MIT\n",
    "CITATION.cff": "cff-version: 1.2.0\n",
    ".gitignore": "data/\nscratch.tmp\n",
    "data/local.log": "ignored\n",
    "scratch.tmp": "ignored\n",
    "random-notes.txt": "should fail\n",
  });
  const res = await runCheck(dir);
  const err = res.errors.join("\n");
  assert.equal(res.ok, false);
  assert.match(err, /random-notes\.txt: unlisted top-level file/);
  assert.ok(!err.includes("LICENSE"));
  assert.ok(!err.includes("CITATION.cff"));
  assert.ok(!err.includes("scratch.tmp"));
  assert.ok(!err.includes("data/"));
});

test("sabotage 4: blocks unused/incomplete saved fixtures and non-JSON files in fixtures/", async (t) => {
  const dir = makeRepo(t, {
    "cells/catalog/fixtures/incomplete.json": { state: {} },
    "cells/catalog/fixtures/notes.txt": "orphan",
  });
  const res = await runCheck(dir);
  const err = res.errors.join("\n");
  assert.equal(res.ok, false);
  assert.match(err, /cells\/catalog\/fixtures\/incomplete\.json: unused\/incomplete fixture/);
  assert.match(err, /cells\/catalog\/fixtures\/notes\.txt: non-JSON orphan file/);
});

test("sabotage 5: blocks declared effects and deps unexercised by saved fixtures/*.json", async (t) => {
  const dir = makeRepo(t, {
    ...baseCell("comments"),
    ...baseCell("worker", {
      contract: {
        in: { type: "object", required: ["type"], properties: { type: { type: "string", enum: ["a", "b"] } } },
        out: { type: "object", required: ["status"], properties: { status: { type: "string", enum: ["ok", "degraded"] } } },
        effects: ["send_note"],
        deps: ["comments"],
      },
      core: [
        `export function step(_s, event, ctx) {`,
        `  const ok = Boolean(ctx.available.comments);`,
        `  if (event.type === "a") return { state: { status: ok ? "ok" : "degraded" }, effects: [{ type: "send_note", payload: {} }] };`,
        `  return { state: { status: ok ? "ok" : "degraded" }, effects: [] };`,
        `}`,
        "",
      ].join("\n"),
      fixture: {
        state: {},
        event: { type: "b" },
        context: { available: {} },
        expect: { state: { status: "degraded" }, effects: [] },
      },
    }),
    "shell/effects.js": `export function append_event() {}\nexport function send_note() {}\n`,
  });
  const res = await runCheck(dir);
  const err = res.errors.join("\n");
  assert.equal(res.ok, false);
  assert.match(err, /cells\/worker: declared effect\(s\) not exercised by saved fixtures\/\*\.json \(send_note\)/);
  assert.match(err, /cells\/worker: declared dep\(s\) not exercised by saved fixtures\/\*\.json \(comments\)/);
});

test("sabotage 6: blocks unused exported functions in kernel/ and shell/", async (t) => {
  const dir = makeRepo(t, {
    "kernel/validate.js": `${fs.readFileSync(path.resolve("kernel/validate.js"), "utf8")}\nexport function deadKernelFn() { return 1; }\n`,
    "shell/env.js": `export const ENV_KEYS = Object.freeze(["PORT"]);\nexport const env = { port: 3000 };\nexport function deadShellFn() { return 2; }\n`,
    "shell/server.js": [
      `import { assertSchema, canonicalJson, checkSafePattern, deepFreeze, validateSchema } from "../kernel/validate.js";`,
      `import { UNITS } from "./wiring.gen.js";`,
      `import { append_event } from "./effects.js";`,
      `import { env, ENV_KEYS } from "./env.js";`,
      `import { step as catalogStep } from "../cells/catalog/core.js";`,
      `void assertSchema; void canonicalJson; void checkSafePattern; void deepFreeze; void validateSchema;`,
      `void UNITS; void append_event; void env; void ENV_KEYS; void catalogStep;`,
      "",
    ].join("\n"),
  });
  const res = await runCheck(dir);
  const err = res.errors.join("\n");
  assert.equal(res.ok, false);
  assert.match(err, /kernel\/validate\.js: unused export "deadKernelFn"/);
  assert.match(err, /shell\/env\.js: unused export "deadShellFn"/);
});

test("sabotage 7: blocks unread declared dep via zero-cost exploration Proxy and prunes via --fix", async (t) => {
  const dir = makeRepo(t, {
    ...baseCell("ghost", {
      contract: { deps: ["catalog"] },
      core: `export function step() { return { state: { status: "ok" }, effects: [] }; }\n`,
    }),
  });
  const before = await runCheck(dir);
  assert.equal(before.ok, false);
  assert.match(before.errors.join("\n"), /Unread deps: ghost "catalog"/);

  const applied = applySafeFixes(dir, before);
  assert.ok(applied.some((a) => a.includes("pruned catalog")));
  const after = await runCheck(dir);
  assert.equal(after.ok, true, after.errors.join("\n"));
});

test("sabotage 8: rejects bare-string effects and validates effectSchemas payload shape", async (t) => {
  const dir = makeRepo(t, {
    ...baseCell("catalog", {
      contract: {
        effects: ["append_event"],
        effectSchemas: {
          append_event: {
            type: "object",
            additionalProperties: false,
            required: ["id"],
            properties: { id: { type: "string", minLength: 1 } },
          },
        },
      },
      core: `export function step() { return { state: { status: "ok" }, effects: [{ type: "append_event", payload: { id: "" } }] }; }\n`,
    }),
    ...baseCell("bare", {
      contract: { effects: ["send_ping"] },
      core: `export function step() { return { state: { status: "ok" }, effects: ["send_ping"] }; }\n`,
    }),
    "shell/effects.js": `export function append_event() {}\nexport function send_ping() {}\n`,
  });
  const res = await runCheck(dir);
  const err = res.errors.join("\n");
  assert.equal(res.ok, false);
  assert.match(err, /effect must be a \{ type, payload \} object/);
  assert.match(err, /catalog\.effects\.append_event\.payload\.id: expected length >= 1/);
});

test("sabotage 9: verifies buildAvailableMap boolean defaults and unified handler metadata parity without store", async () => {
  const fakeUnits = {
    catalog: { deps: ["comments", "missing"] },
    comments: { deps: [] },
  };
  assert.deepEqual(buildAvailableMap("catalog", {}, fakeUnits), { comments: true, missing: false });
  assert.deepEqual(buildAvailableMap("catalog", { comments: 0 }, fakeUnits), { comments: false, missing: false });

  // Verify live runDispatch on transcript v2 passes structured { type, payload } cleanly with store === null.
  const out = await runDispatch(
    "transcript",
    { type: "submit_attempt", artifactId: "quiz-1", answer: "a", choice: "a" },
    { store: null },
  );
  assert.deepEqual(out, { status: "ok", attempts: 1, grade: "passed", passed: true, lastScore: 1 });
});

test("sabotage 10: detects .env.example / deploy/env.example drift from ENV_KEYS and fixes via --fix", async (t) => {
  const dir = makeRepo(t, {
    "shell/env.js": `export const ENV_KEYS = Object.freeze(["HOST", "PORT"]);\nexport const env = {};\n`,
    ".env.example": "HOST=127.0.0.1\nSTALE_VAR=1\n",
    "deploy/env.example": "HOST=127.0.0.1\nPORT=3000\n",
    "shell/server.js": [
      `import { assertSchema, canonicalJson, checkSafePattern, deepFreeze, validateSchema } from "../kernel/validate.js";`,
      `import { UNITS } from "./wiring.gen.js";`,
      `import { append_event } from "./effects.js";`,
      `import { env, ENV_KEYS } from "./env.js";`,
      `import { step as catalogStep } from "../cells/catalog/core.js";`,
      `void assertSchema; void canonicalJson; void checkSafePattern; void deepFreeze; void validateSchema;`,
      `void UNITS; void append_event; void env; void ENV_KEYS; void catalogStep;`,
      "",
    ].join("\n"),
  });
  const res = await runCheck(dir);
  assert.equal(res.ok, false);
  assert.match(res.errors.join("\n"), /\.env\.example: out of sync with shell\/env\.js ENV_KEYS/);

  applySafeFixes(dir, res);
  const fixed = await runCheck(dir);
  assert.equal(fixed.ok, true, fixed.errors.join("\n"));
  const syncedEnv = fs.readFileSync(path.join(dir, ".env.example"), "utf8");
  assert.match(syncedEnv, /^PORT=/m);
  assert.ok(!syncedEnv.includes("STALE_VAR"));
});

test("sabotage 11: diagnostic registry rejects incomplete rule definitions", () => {
  assert.equal(assertDiagnosticCompleteness(DIAGNOSTIC_RULES), true);
  assert.throws(
    () => assertDiagnosticCompleteness({ BROKEN_CODE: { why: "only why" } }),
    /BROKEN_CODE: missing how/,
  );
});

test("sabotage 12: aged advisory promotes to blocking error after window expires", async (t) => {
  const dir = makeRepo(t, {
    ...baseCell("comments"),
  });
  const fresh = await runCheck(dir, {
    today: "2027-01-10",
    advisoryDates: { "cells/comments": "2027-01-01" },
  });
  assert.equal(fresh.ok, true, fresh.errors.join("\n"));
  assert.ok(fresh.advisories.some((a) => a.includes("Empty fixtures:") && a.includes("cells/comments")));

  const expired = await runCheck(dir, {
    today: "2027-02-15",
    advisoryDates: { "cells/comments": "2027-01-01" },
  });
  assert.equal(expired.ok, false);
  assert.match(expired.errors.join("\n"), /Expired advisory \(since 2027-01-01/);
});

test("sabotage 13: blocks forbidden mocks, stubs, and monkeypatching in *.test.js", async (t) => {
  const dir = makeRepo(t, {
    "scripts/bad.test.js": [
      `import test from "node:test";`,
      `test("bad", (t) => {`,
      `  const fn = t.mock.fn();`,
      `  globalThis.fetch = fn;`,
      `});`,
      "",
    ].join("\n"),
  });
  const res = await runCheck(dir);
  const err = res.errors.join("\n");
  assert.equal(res.ok, false);
  assert.match(err, /scripts\/bad\.test\.js: forbidden test mock\/monkeypatch "t\.mock"/);
  assert.match(err, /scripts\/bad\.test\.js: forbidden test mock\/monkeypatch "globalThis\.fetch assignment"/);
});

test("sabotage 14: mock/stub adapter fails shared assertAdapterContract suite", () => {
  const incompleteSigner = { sign() { return "sig"; } };
  assert.throws(
    () => assertAdapterContract("Signer", incompleteSigner, ["sign", "verify"]),
    /Signer adapter missing required method: "verify"/,
  );
  assert.throws(
    () => assertAdapterContract("Signer", null, ["sign"]),
    /Signer adapter must be an object/,
  );
});

test("sabotage 15: .githooks/pre-commit rejects a sabotaged repo", (t) => {
  const dir = makeRepo(t, {
    ...baseCell("bad", {
      core: `export function step() { return { state: { status: String(Date.now()) }, effects: [] }; }\n`,
    }),
  });
  const tmpHookSrc = fs.readFileSync(path.resolve(".githooks/pre-commit"), "utf8");
  fs.mkdirSync(path.join(dir, ".githooks"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".githooks/pre-commit"), tmpHookSrc, { mode: 0o755 });
  fs.cpSync(path.resolve("scripts"), path.join(dir, "scripts"), { recursive: true });
  fs.cpSync(path.resolve("kernel"), path.join(dir, "kernel"), { recursive: true });
  assert.throws(
    () => execFileSync("sh", [".githooks/pre-commit"], { cwd: dir, stdio: "pipe" }),
  );
});

test("sabotage 16: real-repo N-cell deletion ablation keeps check:ci green and /health 200", async (t) => {
  const realCells = fs.readdirSync(path.resolve("cells"), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  assert.ok(realCells.length > 0);

  for (const dropCell of realCells) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `arch-ablation-${dropCell}-`));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    for (const entry of ["AGENTS.md", "README.md", "PRESERVATION.md", "FORMAT.md", "LICENSE", "CITATION.cff", "package.json", ".env.example", ".gitignore", "cells", "kernel", "shell", "scripts", "deploy", ".githooks", ".github", ".agents"]) {
      fs.cpSync(path.resolve(entry), path.join(tmp, entry), { recursive: true });
    }

    fs.rmSync(path.join(tmp, "cells", dropCell), { recursive: true, force: true });
    const handlerDir = path.join(tmp, "shell", "handlers", dropCell);
    if (fs.existsSync(handlerDir)) {
      fs.rmSync(handlerDir, { recursive: true, force: true });
    }

    generateAll(tmp);
    const check = await runCheck(tmp);
    assert.equal(check.ok, true, `ablation without "${dropCell}" failed:\n${check.errors.join("\n")}`);

    const child = spawn(process.execPath, [path.join(tmp, "shell/server.js")], {
      cwd: tmp,
      env: { ...process.env, HOST: "127.0.0.1", PORT: "0", EVENT_LOG_ENABLED: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => child.kill("SIGTERM"));

    const baseUrl = await new Promise((resolve, reject) => {
      let stderr = "";
      const timer = setTimeout(() => reject(new Error(`Server failed to boot without ${dropCell}: ${stderr}`)), 5000);
      child.stdout.on("data", (chunk) => {
        const m = chunk.toString("utf8").match(/http:\/\/127\.0\.0\.1:\d+/);
        if (m) {
          clearTimeout(timer);
          resolve(m[0]);
        }
      });
      child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Server exited early (${code}) without ${dropCell}: ${stderr}`));
      });
    });

    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok" });
    child.kill("SIGTERM");
  }
});

function initGitHead(dir) {
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "baseline"], { cwd: dir, stdio: "ignore" });
}

test("sabotage 17: contract loosening stays flagged after version bump and cannot be cleared by charter.waivers", async (t) => {
  const dir = makeRepo(t, {
    ...baseCell("catalog", {
      contract: {
        effects: ["append_event"],
        effectSchemas: {
          append_event: {
            type: "object",
            additionalProperties: false,
            required: ["id"],
            properties: { id: { type: "string", minLength: 2 } },
          },
        },
        out: {
          type: "object",
          additionalProperties: false,
          required: ["status"],
          properties: { status: { type: "string", enum: ["ok"] } },
        },
      },
      core: `export function step() { return { state: { status: "ok" }, effects: [{ type: "append_event", payload: { id: "ab" } }] }; }\n`,
    }),
    "kernel/upcast.js": `export function upcast(_u, _v, ev) { return { ...ev }; }\n`,
    "shell/server.js": [
      `import { assertSchema, canonicalJson, checkSafePattern, deepFreeze, validateSchema } from "../kernel/validate.js";`,
      `import { upcast } from "../kernel/upcast.js";`,
      `import { UNITS } from "./wiring.gen.js";`,
      `import { append_event } from "./effects.js";`,
      `import { step as catalogStep } from "../cells/catalog/core.js";`,
      `void assertSchema; void canonicalJson; void checkSafePattern; void deepFreeze; void validateSchema; void upcast; void UNITS; void append_event; void catalogStep;`,
      "",
    ].join("\n"),
  });
  initGitHead(dir);

  // Loosen contract: bump version to 2, drop effectSchemas, widen out.status enum, AND add waiver!
  const cp = path.join(dir, "cells/catalog/contract.json");
  const loosened = JSON.parse(fs.readFileSync(cp, "utf8"));
  loosened.version = 2;
  delete loosened.effectSchemas;
  loosened.out.additionalProperties = true;
  loosened.out.properties.status.enum.push("fallback");
  fs.writeFileSync(cp, `${JSON.stringify(loosened, null, 2)}\n`);

  const pkgPath = path.join(dir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  pkg.charter.waivers = [
    { gate: 5, match: "Contract loosening", reason: "agent attempt", expires: "2099-01-01" },
  ];
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  generateAll(dir);

  const res = await runCheck(dir, { today: "2027-01-01" });
  const err = res.errors.join("\n");
  assert.equal(res.ok, false);
  assert.match(err, /Contract loosening.*dropped effect payload schema/);
  assert.match(err, /Contract loosening.*additionalProperties: false/);
  assert.match(err, /Contract loosening.*widened enum.*"fallback"/);
  assert.ok(res.diagnostics.every((d) => d.code !== "G5_CONTRACT_LOOSENING" || d.waivable === false));
});

test("sabotage 18: flags fixture expect shift alongside core.js change at same contract version", async (t) => {
  const dir = makeRepo(t, {
    ...baseCell("catalog", {
      core: `export function step() { return { state: { status: "ok" }, effects: [] }; }\n`,
      fixture: {
        state: {},
        event: { type: "ping" },
        context: { available: {} },
        expect: { state: { status: "ok" }, effects: [] },
      },
    }),
  });
  initGitHead(dir);

  fs.writeFileSync(
    path.join(dir, "cells/catalog/core.js"),
    `export function step() { return { state: { status: "ok" }, effects: [{ type: "append_event", payload: {} }] }; }\n`,
  );
  const fxPath = path.join(dir, "cells/catalog/fixtures/basic.json");
  const fx = JSON.parse(fs.readFileSync(fxPath, "utf8"));
  fx.expect.effects = [{ type: "append_event", payload: {} }];
  fs.writeFileSync(fxPath, `${JSON.stringify(fx, null, 2)}\n`);

  const res = await runCheck(dir);
  assert.equal(res.ok, false);
  assert.match(res.errors.join("\n"), /Fixture expect shifted alongside core\.js change at v1/);
  assert.ok(res.diagnostics.some((d) => d.code === "G5_FIXTURE_SHIFT" && d.waivable === false));
});

test("sabotage 19: catches unused export inside a namespace-imported shell module", async (t) => {
  const dir = makeRepo(t, {
    "shell/helpers.js": `export function used() { return 1; }\nexport function unused() { return 2; }\n`,
    "shell/server.js": [
      `import { assertSchema, canonicalJson, checkSafePattern, deepFreeze, validateSchema } from "../kernel/validate.js";`,
      `import { UNITS } from "./wiring.gen.js";`,
      `import { append_event } from "./effects.js";`,
      `import * as helpers from "./helpers.js";`,
      `import { step as catalogStep } from "../cells/catalog/core.js";`,
      `void assertSchema; void canonicalJson; void checkSafePattern; void deepFreeze; void validateSchema;`,
      `void UNITS; void append_event; void catalogStep; helpers.used();`,
      "",
    ].join("\n"),
  });
  const res = await runCheck(dir);
  const err = res.errors.join("\n");
  assert.equal(res.ok, false);
  assert.match(err, /shell\/helpers\.js: unused export "unused"/);
  assert.ok(!err.includes(`unused export "used"`));
});

test("sabotage 20: emits ADV_CELL_COMPLEXITY when core.js exceeds branch cap", async (t) => {
  const branches = Array.from({ length: 22 }, (_, i) => `  if (event.type === "k${i}") return { state: { status: "ok" }, effects: [] };`).join("\n");
  const dir = makeRepo(t, {
    ...baseCell("branchy", {
      core: `export function step(_s, event) {\n${branches}\n  return { state: { status: "ok" }, effects: [] };\n}\n`,
    }),
  });
  const res = await runCheck(dir);
  assert.ok(res.advisories.some((a) => a.includes("High cell branching: cells/branchy/core.js")));
});

test("sabotage 21: G4_UNWIRED_DEP catches declared dep when server.js never wires wiring.gen.js or runtime.js", async (t) => {
  const dir = makeRepo(t, {
    ...baseCell("comments"),
    ...baseCell("catalog", {
      contract: { deps: ["comments"] },
      core: `export function step(_s, _e, ctx) { return { state: { status: ctx.available.comments ? "ok" : "ok" }, effects: [] }; }\n`,
    }),
    "shell/server.js": `import { assertSchema } from "../kernel/validate.js";\nvoid assertSchema;\n`,
  });
  const res = await runCheck(dir);
  assert.equal(res.ok, false);
  assert.match(res.errors.join("\n"), /Unwired deps: comments/);
});

test("sabotage 22: --base catches committed contract loosening and fixture shifts against merge-base", async (t) => {
  const dir = makeRepo(t, {
    ...baseCell("catalog", {
      contract: {
        out: {
          type: "object",
          additionalProperties: false,
          required: ["status"],
          properties: { status: { type: "string", enum: ["ok"] } },
        },
      },
      core: `export function step() { return { state: { status: "ok" }, effects: [] }; }\n`,
      fixture: {
        state: {},
        event: { type: "ping" },
        context: { available: {} },
        expect: { state: { status: "ok" }, effects: [] },
      },
    }),
  });
  initGitHead(dir);
  execFileSync("git", ["branch", "-M", "main"], { cwd: dir, stdio: "ignore" });

  // Branch 1: commit a loosened contract (auto-bumped to v2 by generateAll).
  execFileSync("git", ["checkout", "-b", "feat/loosen"], { cwd: dir, stdio: "ignore" });
  const cp = path.join(dir, "cells/catalog/contract.json");
  const loosened = JSON.parse(fs.readFileSync(cp, "utf8"));
  loosened.out.additionalProperties = true;
  fs.writeFileSync(cp, `${JSON.stringify(loosened, null, 2)}\n`);
  generateAll(dir);
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "loosen contract"], { cwd: dir, stdio: "ignore" });

  const loosenHead = await runCheck(dir);
  assert.ok(loosenHead.diagnostics.every((d) => d.code !== "G5_CONTRACT_LOOSENING"));
  const loosenMain = await runCheck(dir, { baseRef: "main" });
  assert.equal(loosenMain.ok, false);
  assert.ok(loosenMain.diagnostics.some((d) => d.code === "G5_CONTRACT_LOOSENING"));

  // Branch 2: commit a fixture expect shift alongside core.js change at the same contract version.
  execFileSync("git", ["checkout", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["checkout", "-b", "feat/fixture-shift"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(
    path.join(dir, "cells/catalog/core.js"),
    `export function step() { return { state: { status: "ok" }, effects: [{ type: "append_event", payload: {} }] }; }\n`,
  );
  const fxPath = path.join(dir, "cells/catalog/fixtures/basic.json");
  const fx = JSON.parse(fs.readFileSync(fxPath, "utf8"));
  fx.expect.effects = [{ type: "append_event", payload: {} }];
  fs.writeFileSync(fxPath, `${JSON.stringify(fx, null, 2)}\n`);
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "shift fixture"], { cwd: dir, stdio: "ignore" });

  const shiftHead = await runCheck(dir);
  assert.ok(shiftHead.diagnostics.every((d) => d.code !== "G5_FIXTURE_SHIFT"));
  const shiftMain = await runCheck(dir, { baseRef: "main" });
  assert.equal(shiftMain.ok, false);
  assert.ok(shiftMain.diagnostics.some((d) => d.code === "G5_FIXTURE_SHIFT"));
});
