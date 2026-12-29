// Gate 1 (Boundaries & Purity): Blocks impure globals, enforces one-way imports, and checks shell adapter packages.

import fs from "node:fs";
import path from "node:path";

const FORBIDDEN = [
  ["Date", /\bDate\b/],
  ["performance.now", /\bperformance\.now\b/],
  ["Math.random", /\bMath\.random\b/],
  ["crypto.randomUUID", /\brandomUUID\b/],
  ["fetch", /\bfetch\s*\(/],
  ["node:fs", /["'](?:node:)?fs(?:\/promises)?["']/],
  ["node:http", /["'](?:node:)?http2?["']/],
  ["process.env", /\bprocess\.env\b/],
  ["process global", /\bprocess\.(?:hrtime|pid|ppid|cwd|chdir|exit|kill|uptime|memoryUsage|nextTick|stdout|stderr|stdin|argv|version|versions)\b/],
  ["globalThis", /\bglobalThis\b/],
  ["timer", /\b(?:setTimeout|setInterval|setImmediate|queueMicrotask)\b/],
  ["eval", /\beval\s*\(/],
  ["Function constructor", /\bnew\s+Function\b/],
  ["require", /\brequire\s*\(/],
  ["createRequire", /\bcreateRequire\b/],
  ["dynamic import", /\bimport\s*\(\s*(?!["'])/],
  ["non-deterministic crypto", /\b(?:generateKeyPair|generateKeyPairSync|generatePrime|generatePrimeSync|randomBytes|randomInt|randomFill|randomFillSync|diffieHellman|webcrypto|subtle)\b/],
];

const isPkg = (s) => !s.startsWith(".") && !s.startsWith("/") && !s.startsWith("node:");
const pkgName = (s) => (s.startsWith("@") ? s.split("/").slice(0, 2).join("/") : s.split("/")[0]);

export function runGate1(ctx) {
  const { root, cellsDir, cells, allowlist, walkJs, strip, importsOf, trackLocal, rel, fail } = ctx;

  function checkPure(file, kind) {
    const src = fs.readFileSync(file, "utf8");
    const clean = strip(src);
    for (const [label, re] of FORBIDDEN) {
      if (re.test(clean)) fail(1, `${rel(file)}: forbidden "${label}"`);
    }
    for (const spec of importsOf(src)) {
      if (isPkg(spec)) {
        fail(1, `${rel(file)}: package "${spec}" forbidden in pure code`);
      } else if (spec.startsWith("node:")) {
        if (!(kind === "kernel" && spec === "node:crypto")) {
          fail(1, `${rel(file)}: built-in "${spec}" forbidden in ${kind}`);
        }
      } else {
        const target = rel(trackLocal(file, spec));
        const cellDir = rel(path.dirname(file));
        if (kind === "kernel" && !target.startsWith("kernel/")) {
          fail(1, `${rel(file)}: kernel cannot import "${spec}"`);
        }
        if (
          kind === "cell" &&
          (!target.startsWith(`${cellDir}/`) || !(target.endsWith("/contract.json")))
        ) {
          fail(1, `${rel(file)}: cell core may import only local contract.json`);
        }
      }
    }
  }

  for (const f of walkJs(path.join(root, "kernel"))) {
    if (!f.endsWith(".test.js")) checkPure(f, "kernel");
  }
  for (const name of cells) {
    const core = path.join(cellsDir, name, "core.js");
    if (fs.existsSync(core)) checkPure(core, "cell");
  }
  for (const f of walkJs(path.join(root, "shell", "adapters"))) {
    const pkgs = new Set();
    for (const s of importsOf(fs.readFileSync(f, "utf8"))) {
      trackLocal(f, s);
      if (isPkg(s)) pkgs.add(pkgName(s));
    }
    if (pkgs.size > 1) fail(1, `${rel(f)}: max 1 third-party package per adapter`);
    for (const p of pkgs) {
      if (!allowlist.has(p)) fail(1, `${rel(f)}: "${p}" not in charter.shellAllowlist`);
    }
  }
  for (const f of walkJs(path.join(root, "shell"))) {
    if (rel(f).startsWith("shell/adapters/")) continue;
    for (const s of importsOf(fs.readFileSync(f, "utf8"))) {
      trackLocal(f, s);
      if (isPkg(s)) fail(1, `${rel(f)}: import "${s}" via shell/adapters/`);
    }
  }
}
