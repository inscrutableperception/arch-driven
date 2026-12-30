import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Independent sentinel manifest: lives outside the gates it watches so accidental
// deletion of a guardrail prints why it mattered according to CHARTER.md.
export const GUARDRAILS = Object.freeze([
  {
    path: "CHARTER.md",
    rationale: "Single source of truth defining unit shape, purity, dependencies, and gates for humans and agents.",
  },
  {
    path: "PRESERVATION.md",
    rationale: "Documents cell retirement, archive verification, and the node:sqlite stability promotion trigger.",
  },
  {
    path: "scripts/check.js",
    rationale: "Single zero-dependency gatekeeper entrypoint used identically by devs, git hooks, agents, and CI.",
  },
  {
    path: "scripts/diagnostics.js",
    rationale: "Maps every diagnostic code 1:1 to a plain-language explanation and fix recipe, preventing regex drift.",
  },
  {
    path: "scripts/tokenize.js",
    rationale: "Zero-dependency ECMAScript tokenizer powering purity, export, env-read, and test-mock enforcement.",
  },
  {
    path: "scripts/contract.js",
    rationale: "Validates uniform cell contract.json manifests including typed effectSchemas and degradedWhenAbsent.",
  },
  {
    path: "scripts/gen.js",
    rationale: "Deterministic codegen and version-bump planner preventing hand-edited drift in wiring and env examples.",
  },
  {
    path: "scripts/explore.js",
    rationale: "Multi-pass pure state explorer checking absent-dep degradation, unread deps, and unreachable outcomes.",
  },
  {
    path: "scripts/gates/gate1.js",
    rationale: "Enforces one-way imports, 3-tier pure globals, 1-package adapters, and the no-mocks rule in tests.",
  },
  {
    path: "scripts/gates/gate2.js",
    rationale: "Validates fixtures, PII scrubbing, input immutability, typed effect payloads, and absent-dep sweeps.",
  },
  {
    path: "scripts/gates/gate3.js",
    rationale: "Verifies shell/wiring.gen.js and env-example files stay synchronized with source manifests.",
  },
  {
    path: "scripts/gates/gate4.js",
    rationale: "Blocks cell/shell/root orphans, unused fixtures, unused exports, dangling refs, and handler drift.",
  },
  {
    path: "scripts/gates/gate5.js",
    rationale: "Enforces schema evolution, upcast.js, deprecation sunset dates, waiver expiry, and advisory aging.",
  },
  {
    path: ".githooks/pre-commit",
    rationale: "Blocks bad commits locally using the exact same check:ci command as CI and agent hooks.",
  },
  {
    path: ".github/workflows/ci.yml",
    rationale: "Merge gate ensuring syntax, architectural checks, and tests pass on every PR and push.",
  },
  {
    path: ".agents/hooks.json",
    rationale: "Binds AI coding-agent edit/commit verification to the exact same single gate command.",
  },
]);

export function checkGuardrails(root = process.cwd()) {
  const missing = [];
  for (const g of GUARDRAILS) {
    if (!fs.existsSync(path.join(root, g.path))) {
      missing.push({
        path: g.path,
        message: `Missing guardrail "${g.path}" — why it matters: ${g.rationale}`,
      });
    }
  }
  return { ok: missing.length === 0, missing };
}

test("sentinel: all core guardrails exist in the repository", () => {
  const res = checkGuardrails(process.cwd());
  assert.equal(res.ok, true, res.missing.map((m) => m.message).join("\n"));
});

test("sentinel: deleting a core guardrail reports plain-language CHARTER rationale", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arch-driven-sentinel-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  for (const g of GUARDRAILS) {
    if (g.path === "scripts/gates/gate1.js") continue;
    const full = path.join(dir, g.path);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "// present\n");
  }

  const res = checkGuardrails(dir);
  assert.equal(res.ok, false);
  assert.equal(res.missing.length, 1);
  assert.match(res.missing[0].message, /Missing guardrail "scripts\/gates\/gate1\.js"/);
  assert.match(res.missing[0].message, /one-way imports/i);
  assert.match(res.missing[0].message, /no-mocks/i);
});
