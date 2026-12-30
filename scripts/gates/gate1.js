// Gate 1 (Boundaries & Purity): Tokenizer-based purity checks, 3-tier global classifier
// (read-only bare node:vm realm probe), strict kernel node:crypto allowlist, and one-way imports.

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { analyzePureTokens, findTestMocks, tokenize } from "../tokenize.js";

// Explicitly denied globals: overrides even bare node:vm realm intrinsics.
export const DENY_GLOBALS = new Set([
  // Nondeterministic / dynamic / locale-sensitive ECMAScript intrinsics in bare node:vm
  "Date", "eval", "Function", "globalThis", "Intl", "Atomics", "SharedArrayBuffer",
  "FinalizationRegistry", "WeakRef", "WebAssembly", "Proxy", "Reflect", "console",
  // Known host globals
  "process", "fetch", "performance", "crypto",
  "setTimeout", "setInterval", "setImmediate", "clearTimeout", "clearInterval", "clearImmediate", "queueMicrotask",
  "require", "module", "exports", "Buffer",
  "WebSocket", "Worker", "BroadcastChannel", "MessageChannel", "MessagePort",
  "AbortController", "AbortSignal", "EventSource", "XMLHttpRequest",
  "Request", "Response", "Headers",
  "navigator", "window", "document", "self", "localStorage", "sessionStorage", "indexedDB", "location", "history",
  "global", "__filename", "__dirname",
]);

// Pre-seeded pure ECMAScript globals permitted silently in pure code.
export const PURE_GLOBALS = new Set([
  "Array", "ArrayBuffer", "BigInt", "BigInt64Array", "BigUint64Array", "Boolean", "DataView",
  "Error", "AggregateError", "EvalError", "RangeError", "ReferenceError", "SyntaxError", "TypeError", "URIError",
  "Float32Array", "Float64Array", "Infinity", "Int8Array", "Int16Array", "Int32Array",
  "Iterator", "JSON", "Map", "Math", "NaN", "Number", "Object", "Promise", "RegExp", "Set",
  "String", "Symbol", "Uint8Array", "Uint8ClampedArray", "Uint16Array", "Uint32Array",
  "WeakMap", "WeakSet", "decodeURI", "decodeURIComponent", "encodeURI", "encodeURIComponent",
  "escape", "isFinite", "isNaN", "parseFloat", "parseInt", "undefined", "unescape",
  "structuredClone", "URL", "URLSearchParams", "TextEncoder", "TextDecoder",
]);

const FORBIDDEN_MEMBER_ACCESS = [
  { object: "Math", prop: "random", label: "Math.random" },
  { object: "performance", prop: "now", label: "performance.now" },
  { object: "process", prop: "env", label: "process.env" },
  { object: "process", prop: "getBuiltinModule", label: "process.getBuiltinModule" },
  { object: "process", prop: "binding", label: "process.binding" },
  { object: "process", prop: "dlopen", label: "process.dlopen" },
];

const KERNEL_CRYPTO_ALLOWLIST = new Set(["createHash"]);

let cachedVmGlobals = null;
export function getBareVmGlobals() {
  if (!cachedVmGlobals) {
    const names = vm.runInNewContext("Object.getOwnPropertyNames(globalThis)");
    cachedVmGlobals = new Set(names);
  }
  return cachedVmGlobals;
}

export function classifyGlobal(
  name,
  {
    pureAllowlist = PURE_GLOBALS,
    denyList = DENY_GLOBALS,
    extraPure = new Set(),
    extraDeny = new Set(),
    vmGlobals = getBareVmGlobals(),
  } = {},
) {
  if (denyList.has(name) || extraDeny.has(name)) {
    return { status: "deny", reason: "forbidden" };
  }
  if (pureAllowlist.has(name) || extraPure.has(name)) {
    return { status: "allow" };
  }
  if (vmGlobals.has(name)) {
    return { status: "vm-advisory", reason: "new bare node:vm ECMAScript intrinsic (read-only auto-allow)" };
  }
  return { status: "unknown", reason: "unknown global" };
}

const isPkg = (s) => !s.startsWith(".") && !s.startsWith("/") && !s.startsWith("node:");
const pkgName = (s) => (s.startsWith("@") ? s.split("/").slice(0, 2).join("/") : s.split("/")[0]);

export function runGate1(ctx) {
  const {
    root, cellsDir, cells, charter = {}, allowlist, walkJs, trackLocal, rel, fail,
    vmAdvisories = [], vmGlobals = getBareVmGlobals(),
  } = ctx;

  const extraPure = new Set(Array.isArray(charter.pureGlobals) ? charter.pureGlobals : []);
  const extraDeny = new Set(Array.isArray(charter.forbiddenGlobals) ? charter.forbiddenGlobals : []);

  function checkPure(file, kind) {
    const src = fs.readFileSync(file, "utf8");
    const tokens = tokenize(src);
    const { imports, freeGlobals, memberAccesses } = analyzePureTokens(tokens);
    const reported = new Set();
    const failOnce = (msg, code) => {
      if (reported.has(msg)) return;
      reported.add(msg);
      fail(1, msg, code);
    };

    for (const dyn of imports.dynamicComputed) {
      failOnce(`${rel(file)}: forbidden "dynamic import" (line ${dyn.line})`, "G1_IMPORT_BOUNDARY");
    }

    const allSpecs = [...imports.staticSpecs, ...imports.dynamicSpecs];
    for (const { spec } of allSpecs) {
      if (isPkg(spec)) {
        failOnce(`${rel(file)}: package "${spec}" forbidden in pure code`, "G1_IMPORT_BOUNDARY");
      } else if (spec.startsWith("node:")) {
        if (!(kind === "kernel" && spec === "node:crypto")) {
          failOnce(`${rel(file)}: built-in "${spec}" forbidden in ${kind}`, "G1_IMPORT_BOUNDARY");
        }
      } else {
        const target = rel(trackLocal(file, spec));
        const cellDir = rel(path.dirname(file));
        if (kind === "kernel" && !target.startsWith("kernel/")) {
          failOnce(`${rel(file)}: kernel cannot import "${spec}"`, "G1_IMPORT_BOUNDARY");
        }
        if (
          kind === "cell" &&
          (!target.startsWith(`${cellDir}/`) || !target.endsWith("/contract.json"))
        ) {
          failOnce(`${rel(file)}: cell core may import only local contract.json`, "G1_IMPORT_BOUNDARY");
        }
      }
    }

    const cryptoNamespaces = new Set();
    for (const binding of imports.importBindings) {
      if (binding.spec !== "node:crypto" || kind !== "kernel") continue;
      if (binding.kind !== "named" || !KERNEL_CRYPTO_ALLOWLIST.has(binding.imported)) {
        failOnce(`${rel(file)}: forbidden "non-deterministic crypto" import "${binding.imported}" (kernel allows createHash only)`, "G1_FORBIDDEN_GLOBAL");
      }
      if (binding.kind === "namespace" || binding.kind === "default") {
        cryptoNamespaces.add(binding.local);
      }
    }

    for (const acc of memberAccesses) {
      const hit = FORBIDDEN_MEMBER_ACCESS.find((rule) => rule.object === acc.object && rule.prop === acc.prop);
      if (hit) {
        failOnce(`${rel(file)}: forbidden "${hit.label}"`, "G1_FORBIDDEN_GLOBAL");
      }
      if (cryptoNamespaces.has(acc.object) && !KERNEL_CRYPTO_ALLOWLIST.has(acc.prop)) {
        failOnce(`${rel(file)}: forbidden "non-deterministic crypto" (${acc.object}.${acc.prop})`, "G1_FORBIDDEN_GLOBAL");
      }
    }

    const DENY_LABELS = {
      process: "process global",
      setTimeout: "timer",
      setInterval: "timer",
      setImmediate: "timer",
      queueMicrotask: "timer",
    };
    for (const { name } of freeGlobals) {
      const verdict = classifyGlobal(name, { extraPure, extraDeny, vmGlobals });
      if (verdict.status === "deny") {
        failOnce(`${rel(file)}: forbidden "${DENY_LABELS[name] ?? name}"`, "G1_FORBIDDEN_GLOBAL");
      } else if (verdict.status === "vm-advisory") {
        const msg = `Auto-allowed VM intrinsic (read-only): ${rel(file)} uses "${name}" (not yet in pre-seeded pureGlobals; package.json untouched)`;
        if (!vmAdvisories.includes(msg)) vmAdvisories.push(msg);
      } else if (verdict.status === "unknown") {
        failOnce(`${rel(file)}: unknown global "${name}"`, "G1_UNKNOWN_GLOBAL");
      }
    }
  }

  for (const f of walkJs(path.join(root, "kernel"))) {
    if (!f.endsWith(".test.js")) checkPure(f, "kernel");
  }
  // Scan ALL .js/.mjs files inside every cells/<name>/ directory (not just core.js).
  for (const name of cells) {
    for (const f of walkJs(path.join(cellsDir, name))) {
      if (!f.endsWith(".test.js")) checkPure(f, "cell");
    }
  }
  for (const f of walkJs(path.join(root, "shell", "adapters"))) {
    const pkgs = new Set();
    const { imports } = analyzePureTokens(tokenize(fs.readFileSync(f, "utf8")));
    for (const { spec } of [...imports.staticSpecs, ...imports.dynamicSpecs]) {
      trackLocal(f, spec);
      if (isPkg(spec)) pkgs.add(pkgName(spec));
    }
    if (pkgs.size > 1) fail(1, `${rel(f)}: max 1 third-party package per adapter`, "G1_ADAPTER_LIMIT");
    for (const p of pkgs) {
      if (!allowlist.has(p)) fail(1, `${rel(f)}: "${p}" not in charter.shellAllowlist`, "G1_ADAPTER_LIMIT");
    }
  }
  for (const f of walkJs(path.join(root, "shell"))) {
    if (rel(f).startsWith("shell/adapters/")) continue;
    const { imports } = analyzePureTokens(tokenize(fs.readFileSync(f, "utf8")));
    for (const { spec } of [...imports.staticSpecs, ...imports.dynamicSpecs]) {
      trackLocal(f, spec);
      if (isPkg(spec)) fail(1, `${rel(f)}: import "${spec}" via shell/adapters/`, "G1_IMPORT_BOUNDARY");
    }
  }

  // Enforce CHARTER.md "no mocks, stubs, or monkeypatching" rule across all *.test.js files.
  for (const sub of ["scripts", "kernel", "shell", "cells"]) {
    for (const f of walkJs(path.join(root, sub))) {
      if (!f.endsWith(".test.js")) continue;
      const src = fs.readFileSync(f, "utf8");
      for (const hit of findTestMocks(src)) {
        fail(1, `${rel(f)}: forbidden test mock/monkeypatch "${hit.label}" (line ${hit.line})`, "G1_TEST_MOCK");
      }
    }
  }
}
