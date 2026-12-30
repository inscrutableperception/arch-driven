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

  // Verify live runDispatch on transcript cell passes structured { type, payload } cleanly with store === null.
  const out = await runDispatch("transcript", { type: "transcript_ping" }, { store: null });
  assert.deepEqual(out, { status: "ok" });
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

    for (const entry of ["CHARTER.md", "README.md", "PRESERVATION.md", "FORMAT.md", "LICENSE", "CITATION.cff", "package.json", ".env.example", ".gitignore", "cells", "kernel", "shell", "scripts", "deploy", ".githooks", ".github", ".agents"]) {
      fs.cpSync(path.resolve(entry), path.join(tmp, entry), { recursive: true });
    }

    const contract = JSON.parse(fs.readFileSync(path.join(tmp, "cells", dropCell, "contract.json"), "utf8"));
    fs.rmSync(path.join(tmp, "cells", dropCell), { recursive: true, force: true });

    // Remove effects owned solely by the deleted cell from shell/effects.js.
    if ((contract.effects ?? []).length > 0) {
      const remainingEffects = new Set();
      for (const c of realCells) {
        if (c === dropCell) continue;
        const doc = JSON.parse(fs.readFileSync(path.join(tmp, "cells", c, "contract.json"), "utf8"));
        for (const ef of doc.effects ?? []) remainingEffects.add(ef);
      }
      const nextHandlers = [...remainingEffects]
        .map((ef) => `export function ${ef}(payload, meta) { return { ok: true, payload, meta }; }`)
        .join("\n");
      fs.writeFileSync(path.join(tmp, "shell/effects.js"), `${nextHandlers}\n`);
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
