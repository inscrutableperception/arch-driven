// Gate 4 (Hygiene & Effect Wiring): Catches missing entrypoint/handlers, zombie deps, unregistered env reads, and unused files.

import fs from "node:fs";
import path from "node:path";

function extractExportedHandlers(src) {
  const handled = new Set();
  for (const m of src.matchAll(/\bexport\s+(?:async\s+)?function\s+([a-z][a-z0-9_]*)\b/g)) {
    handled.add(m[1]);
  }
  for (const m of src.matchAll(/\bexport\s+(?:const|let|var)\s+([a-z][a-z0-9_]*)\s*=/g)) {
    handled.add(m[1]);
  }
  for (const m of src.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
    for (const part of m[1].split(",")) {
      const cleaned = part.trim();
      if (!cleaned) continue;
      const parts = cleaned.split(/\s+as\s+/);
      const name = (parts[1] ?? parts[0]).trim();
      if (/^[a-z][a-z0-9_]*$/.test(name)) handled.add(name);
    }
  }
  return handled;
}

export function runGate4({ root, cellsDir, cells, units, imported, unusedFiles, todoFiles, walkJs, strip, readJson, rel, fail }) {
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
    const cleaned = strip(fs.readFileSync(f, "utf8"));
    for (const m of cleaned.matchAll(cellRefRe)) {
      if (!live.has(m[1])) fail(4, `${r}: dangling ref to cells/${m[1]}/`);
    }
    if (r.startsWith("shell/") && r !== "shell/env.js" && r !== "shell/wiring.gen.js") {
      if (/\bprocess\.env\b/.test(cleaned)) {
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
    const src = strip(fs.readFileSync(effectsPath, "utf8"));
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
