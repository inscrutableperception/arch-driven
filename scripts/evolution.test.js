import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { generateAll } from "./gen.js";
import { runCheck } from "./check.js";
import { baseCell, makeRepo } from "./qa-tmp-repo.js";

test("charter.waivers downgrades active errors to advisories and blocks expired waivers", async (t) => {
  const dir = makeRepo(t, {
    ...baseCell("comments", {
      contract: {
        out: {
          type: "object",
          required: ["status"],
          properties: { status: { type: "string", enum: ["ok", "unavailable"] } },
        },
      },
      core: `export function step() { return { state: { status: "ok" }, effects: [] }; }\n`,
    }),
  });

  const pkgPath = path.join(dir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  pkg.charter.waivers = [
    {
      gate: 2,
      match: `Unreachable out.status: comments "unavailable"`,
      reason: "Pending fallback rollout",
      expires: "2027-01-15",
    },
  ];
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));

  const active = await runCheck(dir, { today: "2027-01-15" });
  assert.equal(active.ok, true, active.errors.join("\n"));
  assert.ok(
    active.advisories.some((a) => a.startsWith("Active waiver (expires 2027-01-15):")),
    `missing active waiver advisory in: ${JSON.stringify(active.advisories)}`,
  );

  const expired = await runCheck(dir, { today: "2027-01-16" });
  assert.equal(expired.ok, false);
  assert.match(expired.errors.join("\n"), /Expired waiver \(2027-01-15\)/);
});

test("reports non-blocking advisories when shell files exceed line or branch caps", async (t) => {
  const fillerLines = Array.from({ length: 205 }, (_, i) => `const v${i} = ${i};`).join("\n");
  const branchLines = Array.from(
    { length: 22 },
    (_, i) => `if (v${i} === ${i}) { void v${i}; }`,
  ).join("\n");

  const dir = makeRepo(t, {
    "shell/server.js": [
      `import { assertSchema } from "../kernel/validate.js";`,
      `import { UNITS } from "./wiring.gen.js";`,
      `import { append_event } from "./effects.js";`,
      `import { step as catalogStep } from "../cells/catalog/core.js";`,
      `void assertSchema; void UNITS; void append_event; void catalogStep;`,
      fillerLines,
      branchLines,
      "",
    ].join("\n"),
  });

  const res = await runCheck(dir);
  assert.equal(res.ok, true, res.errors.join("\n"));
  assert.ok(
    res.advisories.some((a) => a.startsWith("Large shell file: shell/server.js has ")),
    `missing line-count advisory in: ${JSON.stringify(res.advisories)}`,
  );
  assert.ok(
    res.advisories.some((a) => a.startsWith("High shell branching: shell/server.js has ")),
    `missing branching advisory in: ${JSON.stringify(res.advisories)}`,
  );
});

test("auto-bumps contract version on schema change and enforces kernel/upcast.js for version > 1", async (t) => {
  const dir = makeRepo(t, {
    ...baseCell("comments"),
  });

  const contractPath = path.join(dir, "cells", "comments", "contract.json");
  const edited = JSON.parse(fs.readFileSync(contractPath, "utf8"));
  edited.in.properties.body = { type: "string" };
  fs.writeFileSync(contractPath, JSON.stringify(edited, null, 2));

  const unbumped = await runCheck(dir);
  assert.equal(unbumped.ok, false);
  assert.match(unbumped.errors.join("\n"), /comments: in\/out schema changed at v1/);

  generateAll(dir);
  const afterGen = JSON.parse(fs.readFileSync(contractPath, "utf8"));
  assert.equal(afterGen.version, 2);

  const missingUpcast = await runCheck(dir);
  assert.equal(missingUpcast.ok, false);
  assert.match(missingUpcast.errors.join("\n"), /requires kernel\/upcast\.js exporting upcast/);

  fs.writeFileSync(
    path.join(dir, "kernel", "upcast.js"),
    `export function upcast(_unitId, _fromVersion, event) { return { body: "", ...event }; }\n`,
  );
  const fixed = await runCheck(dir);
  assert.equal(fixed.ok, true, fixed.errors.join("\n"));
});
