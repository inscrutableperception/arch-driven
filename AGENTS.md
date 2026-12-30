# AGENTS.md

Compact map for AI coding agents working in `arch-driven`. Rules live in `CHARTER.md` and are enforced by `npm run check:ci`.

## Standard Loop
1. Read `CHARTER.md` before changing boundaries or contracts.
2. Scaffold new cells via `npm run new-cell -- <name>` (never invent extra files inside `cells/<name>/`).
3. Regenerate derived wiring after contract edits: `npm run gen`.
4. Verify with `npm run check:json`, `npm run build`, and `npm test`.
5. Fix root causes—never silence failures with stubs, fake defaults, or workarounds.

## Non-Negotiable Constraints
- **Zero dependencies:** No runtime packages or `devDependencies` (no TypeScript, `checkJs`, or `jose`). Use built-in `node:*` modules only.
- **No root clutter:** Do not add root-level PoC scripts, `events.ndjson`, or `keys/`. Keep root entries limited to the Gate 4 allowlist.
- **Pure cells & kernel:** `cells/*/core.js` imports local `contract.json` only; return plain JSON without mutating inputs; `kernel/` allows `node:crypto` (`createHash` only).
- **Contract loosening requires human approval:** Do not weaken `contract.json` constraints (`additionalProperties: false`, enums, `required`, bounds, or `effectSchemas`) relative to `HEAD`. Neither a version bump nor an agent-added note/waiver clears `G5_CONTRACT_LOOSENING`.
- **Fixture integrity:** Do not rewrite an existing saved fixture's `expect` block to match buggy `core.js` output (`G5_FIXTURE_SHIFT`).
- **Grader subprocess boundary:** `shell/grader.js` preserves its exact stdin/stdout JSON contract (`{ artifact: { quiz: { answer } }, submission: { choice } }` → `{ passed, score }` exit `0`, or `{ error }` exit `1`). Translate richer `v2` cell fields strictly in `shell/effects.js`.
- **Transcript signing:** Use built-in `node:crypto` Ed25519 inside `shell/` with keys outside version control (derived under `DATA_DIR` or ephemeral in tests).
