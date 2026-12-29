// Gate 4 (Hygiene & Effect Wiring): Tokenizer-based handler & process.env checks,
// dangling ref detection, zombie deps, and unused file reporting.

import fs from "node:fs";
import path from "node:path";
import { extractExportedHandlers, findProcessEnvReads, tokenize } from "../tokenize.js";

export function runGate4({ root, cellsDir, cells, units, imported, unusedFiles, todoFiles, walkJs, readJson, rel, fail }) {
  for (const [dir] of units) {
    const corePath = path.join(dir, "core.js");
    if (!fs.existsSync(corePath)) continue;
    const raw = fs.readFileSync(corePath, "utf8");
    if (/^\s*\/\/\s*TODO:/m.test(raw)) {
      todoFiles.push(rel(corePath));
    }
  }

  const live = new Set(cells);
  const cellRefRe = new RegExp("cells/([a-z][a-z0-9-]*)/", "g");

  for (const f of [...walkJs(path.join(root, "shell")), ...walkJs(path.join(root, "kernel"))]) {
    const r = rel(f);
    const raw = fs.readFileSync(f, "utf8");
    const tokens = tokenize(raw);
    for (const tok of tokens) {
      if (tok.kind !== "string" && tok.kind !== "template") continue;
      for (const m of tok.value.matchAll(cellRefRe)) {
        if (!live.has(m[1])) fail(4, `${r}: dangling ref to cells/${m[1]}/`);
      }
    }
    if (r.startsWith("shell/") && r !== "shell/env.js" && r !== "shell/wiring.gen.js") {
      if (findProcessEnvReads(raw).length > 0) {
        fail(4, `Unregistered process.env read: ${r} (read via shell/env.js)`);
      }
    }
  }
  for (const a of walkJs(path.join(root, "shell", "adapters"))) {
    if (!imported.has(a)) unusedFiles.push(rel(a));
  }

  const kernelDir = path.join(root, "kernel");
  const allKernel = fs.existsSync(kernelDir)
    ? fs.readdirSync(kernelDir).filter((f) => !f.endsWith(".test.js")).map((f) => path.join(kernelDir, f))
    : [];
  for (const kf of allKernel) {
    if (!imported.has(kf)) unusedFiles.push(rel(kf));
  }

  const serverPath = path.join(root, "shell", "server.js");
  if (!fs.existsSync(serverPath)) {
    fail(4, `Missing entrypoint: create shell/server.js (boots the app and wires cells/ + shell/effects.js)`);
  }

  const declaredEffects = new Set();
  const unwiredDeps = new Set();
  for (const [, , cp] of units) {
    if (!fs.existsSync(cp)) continue;
    const doc = readJson(cp);
    for (const ef of doc.effects ?? []) declaredEffects.add(ef);
    for (const dep of doc.deps ?? []) {
      const depCore = path.join(cellsDir, dep, "core.js");
      if (fs.existsSync(depCore) && !imported.has(depCore)) unwiredDeps.add(dep);
    }
  }
  if (unwiredDeps.size > 0) {
    const list = [...unwiredDeps].join(", ");
    fail(4, `Unwired deps: ${list} (import in shell/server.js, remove from contract.json deps, or delete cells/<name>/)`);
  }

  const effectsPath = path.join(root, "shell", "effects.js");
  if (declaredEffects.size > 0 && !fs.existsSync(effectsPath)) {
    fail(4, `Missing handlers: ${[...declaredEffects].join(", ")} (export a function for each in shell/effects.js)`);
  } else if (fs.existsSync(effectsPath)) {
    const src = fs.readFileSync(effectsPath, "utf8");
    const handled = extractExportedHandlers(src);
    const missing = [...declaredEffects].filter((ef) => !handled.has(ef));
    if (missing.length > 0) {
      fail(4, `Missing handlers: ${missing.join(", ")} (export a function for each in shell/effects.js)`);
    }
    const dead = [...handled].filter((h) => !declaredEffects.has(h));
    if (dead.length > 0) {
      fail(4, `Dead handlers: ${dead.join(", ")} (remove from shell/effects.js or declare in contract.json)`);
    }
  }
}
