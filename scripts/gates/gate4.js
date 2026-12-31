// Gate 4 (Hygiene, Orphans, Exports & Effect Wiring):
// - Strict 3-item cell shape (blocking G4_CELL_ORPHAN)
// - Unreferenced files inside shell/ (blocking G4_SHELL_ORPHAN)
// - Confirmed repo-root allowlist skipping .git/, node_modules/, .aistudio/, public/, and .gitignore (blocking G4_ROOT_ORPHAN)
// - Unused exported functions across kernel/ and shell/ (blocking G4_UNUSED_EXPORT)
// - Dangling refs, single-registry process.env reads, unwired deps, and effect handler parity.

import fs from "node:fs";
import path from "node:path";
import {
  analyzePureTokens,
  extractExportedHandlers,
  extractExports,
  extractImports,
  findProcessEnvReads,
  tokenize,
} from "../tokenize.js";

export const ROOT_ALLOWED_FILES = Object.freeze([
  "AGENTS.md",
  "README.md",
  "PRESERVATION.md",
  "FORMAT.md",
  "LICENSE",
  "CITATION.cff",
  "package.json",
  ".env.example",
  ".gitignore",
]);

export const ROOT_ALLOWED_DIRS = Object.freeze([
  "cells",
  "kernel",
  "shell",
  "scripts",
  "deploy",
  ".githooks",
  ".github",
  ".agents",
]);

const ROOT_ALWAYS_SKIP = new Set([".git", "node_modules", ".aistudio", "public"]);

function compileGitignoreMatcher(root) {
  const giPath = path.join(root, ".gitignore");
  if (!fs.existsSync(giPath)) return () => false;
  const rules = fs.readFileSync(giPath, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => {
      const negated = line.startsWith("!");
      const body = negated ? line.slice(1) : line;
      const dirOnly = body.endsWith("/");
      const clean = body.replace(/^\/+/, "").replace(/\/+$/, "");
      const re = new RegExp(`^${clean.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*")}$`);
      return { negated, dirOnly, re };
    });

  return (name, isDir) => {
    let ignored = false;
    for (const r of rules) {
      if (r.dirOnly && !isDir) continue;
      if (r.re.test(name)) ignored = !r.negated;
    }
    return ignored;
  };
}

function walkDirAll(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    if (d.name === "node_modules" || d.name === ".git") return [];
    const full = path.join(dir, d.name);
    return d.isDirectory() ? walkDirAll(full) : [full];
  });
}

function resolveLocalTarget(fromFile, spec) {
  if (!spec.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  return [base, `${base}.js`, `${base}.mjs`, path.join(base, "index.js")]
    .find((c) => fs.existsSync(c) && fs.statSync(c).isFile()) ?? null;
}

function collectUsedExports(root, walkJs) {
  const usedByTarget = new Map(); // resolvedAbsPath -> Set<importedName | "*">
  const markUsed = (target, name) => {
    if (!usedByTarget.has(target)) usedByTarget.set(target, new Set());
    usedByTarget.get(target).add(name);
  };

  const scanDirs = ["kernel", "shell", "scripts", "cells"];
  for (const sub of scanDirs) {
    for (const f of walkJs(path.join(root, sub))) {
      const src = fs.readFileSync(f, "utf8");
      const tokens = tokenize(src);
      const { importBindings, reExportBindings } = extractImports(tokens);
      const nsLocalToTarget = new Map();

      // Record named/default/namespace bindings pointing to local files.
      for (const b of importBindings) {
        const hit = resolveLocalTarget(f, b.spec);
        if (!hit || hit === f) continue;
        if (b.kind === "namespace") {
          nsLocalToTarget.set(b.local, hit);
        } else {
          markUsed(hit, b.imported);
        }
      }

      // Track member accesses on namespace imports instead of blindly marking "*".
      if (nsLocalToTarget.size > 0) {
        const { memberAccesses } = analyzePureTokens(tokens);
        const accessedNs = new Set();
        for (const acc of memberAccesses) {
          const hit = nsLocalToTarget.get(acc.object);
          if (!hit) continue;
          accessedNs.add(acc.object);
          markUsed(hit, acc.prop);
        }
        // Only mark "*" when namespace object is bracket-accessed or passed directly (NOT merely unused).
        for (let i = 0; i < tokens.length; i++) {
          const tok = tokens[i];
          if (tok.kind !== "ident" || !nsLocalToTarget.has(tok.value)) continue;
          const prev = tokens[i - 1];
          const next = tokens[i + 1];
          if (prev?.value === "as" || (prev?.kind === "keyword" && prev.value === "import")) continue;
          if (next?.value === "." || next?.value === "?.") continue;
          if (prev?.value === "void") continue;
          if (next?.value === "[" || !accessedNs.has(tok.value)) {
            markUsed(nsLocalToTarget.get(tok.value), "*");
          }
        }
      }

      // Handle `export { foo } from "./bar.js"` and `export * from "./bar.js"` via tokenizer.
      for (const re of reExportBindings) {
        const hit = resolveLocalTarget(f, re.spec);
        if (!hit || hit === f) continue;
        markUsed(hit, re.imported);
      }
    }
  }
  return usedByTarget;
}

export function runGate4({ root, cellsDir, cells, units, imported, unusedFiles, todoFiles, walkJs, readJson, rel, fail }) {
  // 1. Starter TODOs + strict 3-item cell shape check (blocking G4_CELL_ORPHAN).
  for (const [dir] of units) {
    const corePath = path.join(dir, "core.js");
    if (fs.existsSync(corePath)) {
      const raw = fs.readFileSync(corePath, "utf8");
      if (/^\s*\/\/\s*TODO:/m.test(raw)) todoFiles.push(rel(corePath));
    }
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "fixtures") {
          fail(4, `${rel(full)}/: unexpected directory inside cell (allowed: contract.json, core.js, fixtures/)`, "G4_CELL_ORPHAN");
        }
      } else if (entry.name !== "contract.json" && entry.name !== "core.js") {
        fail(4, `${rel(full)}: orphan file inside cell (allowed: contract.json, core.js, fixtures/*.json)`, "G4_CELL_ORPHAN");
      }
    }
  }

  // 2. Confirmed explicit repo-root allowlist (blocking G4_ROOT_ORPHAN).
  const allowedFiles = new Set(ROOT_ALLOWED_FILES);
  const allowedDirs = new Set(ROOT_ALLOWED_DIRS);
  const isIgnored = compileGitignoreMatcher(root);
  if (fs.existsSync(root)) {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      const name = entry.name;
      if (ROOT_ALWAYS_SKIP.has(name)) continue;
      if (isIgnored(name, entry.isDirectory())) continue;
      if (entry.isDirectory()) {
        if (!allowedDirs.has(name)) {
          fail(4, `${name}/: unlisted top-level directory (not in repo-root allowlist)`, "G4_ROOT_ORPHAN");
        }
      } else if (!allowedFiles.has(name)) {
        fail(4, `${name}: unlisted top-level file (not in repo-root allowlist)`, "G4_ROOT_ORPHAN");
      }
    }
  }

  // 3. Dangling cell refs + single-registry process.env check across shell/ & kernel/.
  const live = new Set(cells);
  const cellRefRe = new RegExp("cells/([a-z][a-z0-9-]*)/", "g");

  for (const f of [...walkJs(path.join(root, "shell")), ...walkJs(path.join(root, "kernel"))]) {
    const r = rel(f);
    const raw = fs.readFileSync(f, "utf8");
    const tokens = tokenize(raw);
    for (const tok of tokens) {
      if (tok.kind !== "string" && tok.kind !== "template") continue;
      for (const m of tok.value.matchAll(cellRefRe)) {
        if (!live.has(m[1])) fail(4, `${r}: dangling ref to cells/${m[1]}/`, "G4_DANGLING_REF");
      }
    }
    if (r.startsWith("shell/") && r !== "shell/env.js" && r !== "shell/wiring.gen.js") {
      if (findProcessEnvReads(raw).length > 0) {
        fail(4, `Unregistered process.env read: ${r} (read via shell/env.js)`, "G4_ENV_READ");
      }
    }
  }

  // 4. Blocking shell orphan check with reachability from entrypoints (catches orphan cycles).
  const shellDir = path.join(root, "shell");
  if (fs.existsSync(shellDir)) {
    const graph = new Map();
    const roots = [];
    for (const f of [...walkJs(shellDir), ...walkJs(path.join(root, "scripts"))]) {
      const r = rel(f);
      const { staticSpecs, dynamicSpecs } = extractImports(tokenize(fs.readFileSync(f, "utf8")));
      const edges = [];
      for (const { spec } of [...staticSpecs, ...dynamicSpecs]) {
        const hit = resolveLocalTarget(f, spec);
        if (hit) edges.push(hit);
      }
      graph.set(f, edges);
      if (r === "shell/server.js" || r === "shell/wiring.gen.js" || r.startsWith("scripts/")) {
        roots.push(f);
      }
    }
    const reachable = new Set(roots);
    const queue = [...roots];
    while (queue.length > 0) {
      const cur = queue.pop();
      for (const next of graph.get(cur) ?? []) {
        if (!reachable.has(next)) {
          reachable.add(next);
          queue.push(next);
        }
      }
    }
    for (const f of walkDirAll(shellDir)) {
      const r = rel(f);
      if (r === "shell/server.js" || r === "shell/wiring.gen.js") continue;
      if (!imported.has(f) || !reachable.has(f)) {
        fail(4, `${r}: unreferenced file inside shell/ (import or delete)`, "G4_SHELL_ORPHAN");
      }
    }
  }

  // 5. Kernel unused files (advisory with since-date promotion lifecycle).
  const kernelDir = path.join(root, "kernel");
  const allKernel = fs.existsSync(kernelDir)
    ? fs.readdirSync(kernelDir).filter((f) => !f.endsWith(".test.js")).map((f) => path.join(kernelDir, f))
    : [];
  for (const kf of allKernel) {
    if (!imported.has(kf)) unusedFiles.push(rel(kf));
  }

  // 6. Unused exported functions across kernel/ and shell/ (blocking G4_UNUSED_EXPORT).
  const isHandlerEntry = (r) => r === "shell/effects.js" || /^shell\/handlers\/[^/]+\/index\.js$/.test(r);
  const usedExports = collectUsedExports(root, walkJs);
  for (const sub of ["kernel", "shell"]) {
    for (const f of walkJs(path.join(root, sub))) {
      const r = rel(f);
      if (f.endsWith(".test.js") || r === "shell/server.js" || r === "shell/wiring.gen.js" || isHandlerEntry(r)) {
        continue;
      }
      const exportsSet = extractExports(fs.readFileSync(f, "utf8"));
      const usedSet = usedExports.get(f) ?? new Set();
      if (usedSet.has("*")) continue;
      for (const expName of exportsSet) {
        if (!usedSet.has(expName)) {
          fail(4, `${r}: unused export "${expName}" (remove export or delete)`, "G4_UNUSED_EXPORT");
        }
      }
    }
  }

  // 7. Entrypoint + unwired deps + bidirectional effect handler parity.
  const serverPath = path.join(root, "shell", "server.js");
  if (!fs.existsSync(serverPath)) {
    fail(4, `Missing entrypoint: create shell/server.js (boots the app and wires cells/ + shell/effects.js)`, "G4_MISSING_ENTRYPOINT");
  }

  const declaredEffects = new Set();
  const unwiredDeps = new Set();
  const serverRaw = fs.existsSync(serverPath) ? fs.readFileSync(serverPath, "utf8") : "";
  const serverImports = serverRaw ? extractImports(tokenize(serverRaw)).importBindings : [];
  const serverUsesWiring = serverImports.some((b) => b.spec.endsWith("wiring.gen.js") || b.spec.endsWith("runtime.js"));
  for (const [, , cp] of units) {
    if (!fs.existsSync(cp)) continue;
    const doc = readJson(cp);
    for (const ef of doc.effects ?? []) declaredEffects.add(ef);
    for (const dep of doc.deps ?? []) {
      const depCore = path.join(cellsDir, dep, "core.js");
      if (!fs.existsSync(depCore)) continue;
      if (!imported.has(depCore) || (!serverUsesWiring && !serverRaw.includes(`cells/${dep}/`))) {
        unwiredDeps.add(dep);
      }
    }
  }
  if (unwiredDeps.size > 0) {
    const list = [...unwiredDeps].join(", ");
    fail(4, `Unwired deps: ${list} (wire shell/wiring.gen.js or runtime.js in shell/server.js, remove from contract.json deps, or delete cells/<name>/)`, "G4_UNWIRED_DEP");
  }

  const handlersRoot = path.join(root, "shell", "handlers");
  const handlerEntryPaths = [];
  if (fs.existsSync(handlersRoot)) {
    for (const entry of fs.readdirSync(handlersRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (!live.has(entry.name)) {
        fail(4, `shell/handlers/${entry.name}/: handler directory has no matching cells/${entry.name}/`, "G4_SHELL_ORPHAN");
      }
      const idxPath = path.join(handlersRoot, entry.name, "index.js");
      if (fs.existsSync(idxPath)) handlerEntryPaths.push(idxPath);
    }
  }

  const effectsPath = path.join(root, "shell", "effects.js");
  const allHandlerFiles = [
    ...(fs.existsSync(effectsPath) ? [effectsPath] : []),
    ...handlerEntryPaths,
  ];
  const handled = new Set();
  for (const hf of allHandlerFiles) {
    const src = fs.readFileSync(hf, "utf8");
    for (const name of extractExportedHandlers(src)) {
      if (handled.has(name)) {
        fail(4, `Duplicate handler "${name}" exported across shell/effects.js and shell/handlers/`, "G4_DEAD_HANDLER");
      }
      handled.add(name);
    }
  }
  if (declaredEffects.size > 0 && allHandlerFiles.length === 0) {
    fail(4, `Missing handlers: ${[...declaredEffects].join(", ")} (export in shell/handlers/<cell>/index.js or shell/effects.js)`, "G4_MISSING_HANDLER");
  } else {
    const missing = [...declaredEffects].filter((ef) => !handled.has(ef));
    if (missing.length > 0) {
      fail(4, `Missing handlers: ${missing.join(", ")} (export in shell/handlers/<cell>/index.js or shell/effects.js)`, "G4_MISSING_HANDLER");
    }
    const dead = [...handled].filter((h) => !declaredEffects.has(h));
    if (dead.length > 0) {
      fail(4, `Dead handlers: ${dead.join(", ")} (remove from shell/handlers/ or shell/effects.js, or declare in contract.json)`, "G4_DEAD_HANDLER");
    }
  }
}
