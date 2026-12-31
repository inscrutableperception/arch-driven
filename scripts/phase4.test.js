import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runCheck } from "./check.js";
import { probePureExpression } from "./gates/gate1.js";
import { detectContractLoosening, resolveWaivers } from "./gates/gate5.js";
import { parseEnvKeysFromSource, readBaselineUnits } from "./gen.js";
import { analyzePureTokens, tokenize } from "./tokenize.js";

function makeTempDir(prefix = "p4-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function copyRepo(dst) {
  const srcRoot = process.cwd();
  for (const name of [
    "AGENTS.md", "README.md", "PRESERVATION.md", "FORMAT.md", "LICENSE",
    "CITATION.cff", "package.json", ".env.example", ".gitignore",
    "cells", "kernel", "shell", "scripts", "deploy", ".githooks", ".github", ".agents",
  ]) {
    const src = path.join(srcRoot, name);
    if (!fs.existsSync(src)) continue;
    fs.cpSync(src, path.join(dst, name), { recursive: true });
  }
}

test("lexical scoping: local fetch in one function does not mask global fetch in another", () => {
  const src = `
    export function a() { const fetch = () => 1; return fetch(); }
    export function b() { return fetch("/x"); }
  `;
  const r = analyzePureTokens(tokenize(src));
  assert.ok(r.freeGlobals.some((g) => g.name === "fetch"), "fetch in b() must be reported as free global");
  const lines = r.freeGlobals.filter((g) => g.name === "fetch").map((g) => g.line);
  assert.deepEqual(lines, [3]);
});

test("lexical scoping: default parameter expressions remain checked while binding names are scoped", () => {
  const src = `export function step(state, x = fetch("/bad")) { return [state, x]; }`;
  const r = analyzePureTokens(tokenize(src));
  const names = r.freeGlobals.map((g) => g.name);
  assert.ok(names.includes("fetch"));
  assert.ok(!names.includes("state"));
  assert.ok(!names.includes("x"));
});

test("lexical scoping: template literal expressions do not corrupt block or arrow scopes", () => {
  const src = `
    export function fmt(items, prefix) {
      if (!prefix) {
        throw new Error(\`bad \${prefix}\`);
      }
      return items.map((k) => \`\${prefix}:\${k}\`);
    }
  `;
  const r = analyzePureTokens(tokenize(src));
  const free = r.freeGlobals.map((g) => g.name).filter((n) => n !== "Error");
  assert.deepEqual(free, []);
});

test("tokenizer: handles bare CR/LS comments, unicode ident escapes, property-key division, and regex after control parens/blocks", () => {
  const crTokens = tokenize("// comment\rfetch()");
  assert.equal(crTokens[0].value, "fetch");
  assert.equal(crTokens[0].line, 2);

  const lsTokens = tokenize("// comment\u2028process.env");
  assert.equal(lsTokens[0].value, "process");
  assert.equal(lsTokens[0].line, 2);

  const escTokens = tokenize("const x = \\u0065val('1');");
  assert.ok(escTokens.some((t) => t.kind === "ident" && t.value === "eval"));

  const divTokens = tokenize("const x = obj.in / 2;");
  assert.ok(divTokens.some((t) => t.kind === "punct" && t.value === "/"));
  assert.ok(!divTokens.some((t) => t.kind === "regex"));

  const ifReTokens = tokenize("if (ok) /abc/.test(s);");
  assert.ok(ifReTokens.some((t) => t.kind === "regex" && t.value === "/abc/"));

  const blockReTokens = tokenize("{ const a = 1; } /xyz/.test(s);");
  assert.ok(blockReTokens.some((t) => t.kind === "regex" && t.value === "/xyz/"));
});

test("probePureExpression evaluates pure code and blocks host globals", () => {
  assert.equal(probePureExpression("1 + 2"), 3);
  assert.throws(() => probePureExpression("process.env"));
  assert.throws(() => probePureExpression("eval('1')"));
});

test("Gate 1: blocks .cjs, test imports in non-test files, crypto re-exports/dynamic imports, proto/computed access, and shell escapes", async () => {
  const dir = makeTempDir("p4-g1-");
  try {
    copyRepo(dir);
    fs.writeFileSync(path.join(dir, "kernel", "bad.cjs"), "module.exports = {};\n");
    fs.writeFileSync(path.join(dir, "kernel", "bad_re.js"), 'export { randomBytes } from "node:crypto";\n');
    fs.writeFileSync(path.join(dir, "kernel", "bad_dyn.js"), 'export async function f() { return import("node:crypto"); }\n');
    fs.writeFileSync(path.join(dir, "kernel", "bad_proto.js"), "export function f(o) { return o.constructor; }\n");
    fs.writeFileSync(path.join(dir, "kernel", "bad_comp.js"), "export function f(k) { return process[k]; }\n");
    fs.writeFileSync(path.join(dir, "kernel", "bad_test_imp.js"), 'import "./replay.test.js";\n');
    fs.writeFileSync(path.join(dir, "shell", "bad_shell.js"), 'import "../scripts/check.js";\nexport async function g(p) { return import(p); }\n');

    const res = await runCheck(dir);
    assert.equal(res.ok, false);
    const msgs = res.diagnostics.map((d) => d.message).join("\n");
    assert.match(msgs, /kernel\/bad\.cjs: CommonJS/);
    assert.match(msgs, /non-deterministic crypto.*re-export.*randomBytes/);
    assert.match(msgs, /dynamic import\("node:crypto"\)/);
    assert.match(msgs, /prototype-chain access "o\.constructor"/);
    assert.match(msgs, /computed member access "process\[\.\.\.\]"/);
    assert.match(msgs, /cannot import test file/);
    assert.match(msgs, /computed dynamic import in shell\//);
    assert.match(msgs, /escaping into "scripts\/check\.js"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Gate 2: rejects default-only step export and empty expect object", async () => {
  const dir = makeTempDir("p4-g2-");
  try {
    copyRepo(dir);
    const cellDir = path.join(dir, "cells", "catalog");
    fs.writeFileSync(path.join(cellDir, "core.js"), "export default function step(s) { return { state: s, effects: [] }; }\n");
    fs.writeFileSync(
      path.join(cellDir, "fixtures", "empty_expect.json"),
      JSON.stringify({ event: { type: "ping" }, expect: {} }),
    );
    const res = await runCheck(dir);
    assert.equal(res.ok, false);
    const msgs = res.diagnostics.map((d) => d.message).join("\n");
    assert.match(msgs, /step/i);
    assert.match(msgs, /expect/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Gate 4: catches unused namespace import and mutually-importing orphan cycle in shell/", async () => {
  const dir = makeTempDir("p4-g4-");
  try {
    copyRepo(dir);
    fs.writeFileSync(path.join(dir, "shell", "cycle-a.js"), 'import { b } from "./cycle-b.js";\nexport function a() { return b(); }\n');
    fs.writeFileSync(path.join(dir, "shell", "cycle-b.js"), 'import { a } from "./cycle-a.js";\nexport function b() { return a(); }\n');
    fs.writeFileSync(path.join(dir, "shell", "ns-user.js"), 'import * as helper from "../kernel/upcast.js";\nexport const x = 1;\n');
    // Import ns-user from server.js so it is reachable and only its unused namespace import is tested.
    const srvPath = path.join(dir, "shell", "server.js");
    fs.writeFileSync(srvPath, `import { x as _nsX } from "./ns-user.js";\n${fs.readFileSync(srvPath, "utf8")}`);
    fs.writeFileSync(path.join(dir, "kernel", "unused_ns_target.js"), "export function deadFn() { return 1; }\n");
    fs.writeFileSync(path.join(dir, "shell", "ns-user.js"), 'import * as unusedNs from "../kernel/unused_ns_target.js";\nexport const x = 1;\n');

    const res = await runCheck(dir);
    assert.equal(res.ok, false);
    const msgs = res.diagnostics.map((d) => d.message).join("\n");
    assert.match(msgs, /shell\/cycle-a\.js: unreferenced file inside shell\//);
    assert.match(msgs, /shell\/cycle-b\.js: unreferenced file inside shell\//);
    assert.match(msgs, /kernel\/unused_ns_target\.js: unused export "deadFn"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Gate 5: detectContractLoosening catches integer->number, pattern, removed property, additionalProperties, items, oneOf branch, and degradedWhenAbsent changes", () => {
  const prev = {
    id: "demo",
    in: {
      oneOf: [
        {
          type: "object",
          additionalProperties: { type: "string" },
          properties: {
            n: { type: "integer" },
            code: { type: "string", pattern: "^[a-z]+$" },
            keep: { type: "string" },
            list: { type: "array", items: { type: "string" } },
          },
        },
      ],
    },
    out: { type: "object", properties: {} },
    degradedWhenAbsent: { other: "degraded" },
  };
  const next = {
    id: "demo",
    in: {
      oneOf: [
        {
          type: "object",
          additionalProperties: true,
          properties: {
            n: { type: "number" },
            code: { type: "string", pattern: "^.*$" },
            list: { type: "array" },
          },
        },
      ],
    },
    out: { type: "object", properties: {} },
    degradedWhenAbsent: { other: "ok" },
  };
  const findings = detectContractLoosening(prev, next, "demo").join("\n");
  assert.match(findings, /integer.*to.*"number"/);
  assert.match(findings, /changed pattern constraint/);
  assert.match(findings, /removed property definition/);
  assert.match(findings, /additionalProperties schema to unrestricted/);
  assert.match(findings, /removed items schema/);
  assert.match(findings, /changed degradation status/);
});

test("Gate 5: resolveWaivers rejects >180 day windows, and runCheck supports code-scoped waivers", async () => {
  const errors = [];
  const active = resolveWaivers(
    [{ gate: 2, match: "foo", reason: "too long", expires: "2027-12-31" }],
    "2026-12-31",
    (gate, msg, code) => errors.push({ gate, msg, code }),
  );
  assert.equal(active.length, 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0].msg, /180 days/);

  const dir = makeTempDir("p4-waiver-");
  try {
    copyRepo(dir);
    fs.writeFileSync(path.join(dir, "kernel", "unused_w.js"), "export function stray() { return 1; }\n");
    const pkgPath = path.join(dir, "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    pkg.charter.waivers = [
      { gate: 4, code: "G4_DANGLING_REF", match: "stray", reason: "wrong code", expires: "2027-02-01" },
    ];
    fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
    const res = await runCheck(dir, { today: "2026-12-31" });
    assert.equal(res.ok, false);
    assert.ok(res.diagnostics.some((d) => d.code === "G4_UNUSED_EXPORT" && d.message.includes("stray")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Gate 5: git-backed readBaselineUnits respects baseRef and catches deleted fixture alongside core.js edit", async () => {
  const dir = makeTempDir("p4-git-");
  try {
    copyRepo(dir);
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

    assert.throws(() => readBaselineUnits(dir, "nonexistent-ref-xyz"), /ref|git|baseline/i);

    const unitsAtHead = readBaselineUnits(dir, "HEAD");
    assert.ok(unitsAtHead.transcript);

    // Delete a fixture and edit core.js without bumping contract version.
    fs.rmSync(path.join(dir, "cells", "comments", "fixtures", "basic.json"));
    const corePath = path.join(dir, "cells", "comments", "core.js");
    fs.writeFileSync(corePath, `${fs.readFileSync(corePath, "utf8")}\n// tweak\n`);

    const res = await runCheck(dir, { baseRef: "HEAD" });
    assert.equal(res.ok, false);
    assert.ok(
      res.diagnostics.some((d) => d.code === "G5_FIXTURE_SHIFT" && d.message.includes("basic.json")),
      `expected G5_FIXTURE_SHIFT for deleted fixture, got: ${res.diagnostics.map((d) => `${d.code}:${d.message}`).join("; ")}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("parseEnvKeysFromSource ignores comments and handles non-frozen ENV_KEYS arrays", () => {
  const src = `
    // const ENV_KEYS = ["FAKE"];
    export const ENV_KEYS = ["PORT", /* "IGNORE" */ "DATA_DIR"];
  `;
  assert.deepEqual(parseEnvKeysFromSource(src), ["PORT", "DATA_DIR"]);
});
