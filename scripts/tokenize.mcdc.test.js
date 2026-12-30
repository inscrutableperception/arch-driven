import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  analyzePureTokens,
  extractExportedHandlers,
  extractExports,
  extractImports,
  findTestMocks,
  tokenize,
} from "./tokenize.js";
import { readBaselineUnits } from "./gen.js";

test("MC/DC: regex literal vs division follows preceding token rules", () => {
  // Keyword preceding -> regex literal
  const kwRegex = tokenize("return /a\\/b/g;");
  assert.equal(kwRegex.some((t) => t.kind === "regex"), true);

  // Identifier preceding -> division operator, not regex
  const identDiv = tokenize("const x = a / b / c;");
  assert.equal(identDiv.some((t) => t.kind === "regex"), false);
  assert.equal(identDiv.filter((t) => t.value === "/").length, 2);

  // Punctuation `(` preceding -> regex literal
  const punctRegex = tokenize("fn(/ok/i);");
  assert.equal(punctRegex.some((t) => t.kind === "regex"), true);

  // Closing paren `)` preceding -> division operator
  const closeDiv = tokenize("(a + b) / (c + d);");
  assert.equal(closeDiv.some((t) => t.kind === "regex"), false);

  // Start of file -> regex literal
  const sofRegex = tokenize("/^foo$/.test(x);");
  assert.equal(sofRegex.some((t) => t.kind === "regex"), true);
});

test("MC/DC: string escapes, comments, and template literal interpolation", () => {
  const tokens = tokenize([
    `const s = "a\\nb\\rc\\t\\u{1F600}\\u0041\\x42\\z";`,
    `// line comment Date.now()`,
    `/* block comment process.env */`,
    "const tpl = `hello ${globalRef} world`;",
  ].join("\n"));

  const strTok = tokens.find((t) => t.kind === "string");
  assert.equal(strTok.value, "a\nb\rc\t\u{1F600}ABz");
  assert.equal(tokens.some((t) => t.value === "Date"), false);
  assert.equal(tokens.some((t) => t.value === "process"), false);

  const { freeGlobals } = analyzePureTokens(tokens);
  assert.deepEqual(freeGlobals.map((g) => g.name), ["globalRef"]);
});

test("MC/DC: extractImports handles imports and structured re-export bindings", () => {
  const src = [
    `import def, { a, b as c } from "./one.js";`,
    `import * as ns from "./two.js";`,
    `import "./side.js";`,
    `import("./dyn.js");`,
    `import(dynamicVar);`,
    `export { x, y as z } from "./re1.js";`,
    `export * from "./re2.js";`,
    `export * as allRe from "./re3.js";`,
  ].join("\n");

  const parsed = extractImports(tokenize(src));
  assert.deepEqual(parsed.staticSpecs.map((s) => s.spec), ["./one.js", "./two.js", "./side.js", "./re1.js", "./re2.js", "./re3.js"]);
  assert.deepEqual(parsed.dynamicSpecs.map((s) => s.spec), ["./dyn.js"]);
  assert.equal(parsed.dynamicComputed.length, 1);

  assert.deepEqual(parsed.importBindings, [
    { spec: "./one.js", kind: "default", imported: "default", local: "def" },
    { spec: "./one.js", kind: "named", imported: "a", local: "a" },
    { spec: "./one.js", kind: "named", imported: "b", local: "c" },
    { spec: "./two.js", kind: "namespace", imported: "*", local: "ns" },
  ]);

  assert.deepEqual(parsed.reExportBindings, [
    { spec: "./re1.js", kind: "named", imported: "x", exported: "x" },
    { spec: "./re1.js", kind: "named", imported: "y", exported: "z" },
    { spec: "./re2.js", kind: "namespace", imported: "*", exported: "*" },
    { spec: "./re3.js", kind: "namespace", imported: "*", exported: "allRe" },
  ]);
});

test("MC/DC: extractExportedHandlers reuses extractExports across export forms", () => {
  const src = [
    `export async function grade_submission() {}`,
    `export function sign_transcript() {}`,
    `export const helper_fn = () => {};`,
    `export const UPPER_CONST = 1;`,
    `export class MyClass {}`,
    `const internal = () => {};`,
    `export { internal as renamed_handler };`,
  ].join("\n");

  assert.deepEqual(
    [...extractExports(src)].sort(),
    ["MyClass", "UPPER_CONST", "grade_submission", "helper_fn", "renamed_handler", "sign_transcript"],
  );
  assert.deepEqual(
    [...extractExportedHandlers(src)].sort(),
    ["grade_submission", "helper_fn", "renamed_handler", "sign_transcript"],
  );
});

test("MC/DC: findTestMocks independent condition pairs and negative controls", () => {
  const bad = [
    `t.mock.fn();`,
    `mock.method(a, "b");`,
    `sinon.stub(obj, "m");`,
    `Object.defineProperty(globalThis, "fetch", {});`,
    `Date.now = () => 0;`,
    `fetch = () => {};`,
    `process.env.NODE_ENV = "test";`,
  ].join("\n");

  const labels = findTestMocks(bad).map((h) => h.label);
  assert.deepEqual(labels, [
    "t.mock",
    "mock.method",
    "sinon.stub",
    "Object.defineProperty(globalThis, ...)",
    "Date.now assignment",
    "fetch assignment",
    "process.env.NODE_ENV assignment",
  ]);

  // Negative controls: reading or non-mock member access must NOT trigger.
  const good = [
    `const now = Date.now();`,
    `const mode = process.env.NODE_ENV;`,
    `const local = { mock: { fn: () => 1 } };`,
    `local.mock.fn();`,
    `const obj = {}; Object.defineProperty(obj, "k", { value: 1 });`,
  ].join("\n");
  assert.deepEqual(findTestMocks(good), []);
});

test("readBaselineUnits parses shell/wiring.gen.js with tokenizer instead of regex", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arch-baseline-tok-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "shell"), { recursive: true });
  fs.writeFileSync(path.join(dir, "shell/wiring.gen.js"), [
    `export const UNITS = Object.freeze({`,
    `  "alpha": Object.freeze({`,
    `    "version": 2,`,
    `    "schemaHash": "0123456789abcdef",`,
    `    "in": { "properties": { "version": 99, "schemaHash": "ignore" } },`,
    `    "effects": []`,
    `  }),`,
    `});`,
  ].join("\n"));

  const units = readBaselineUnits(dir);
  assert.deepEqual(units, {
    alpha: { version: 2, schemaHash: "0123456789abcdef" },
  });
});
