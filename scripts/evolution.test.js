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
      `import { assertSchema, canonicalJson, checkSafePattern, deepFreeze, validateSchema } from "../kernel/validate.js";`,
      `import { UNITS } from "./wiring.gen.js";`,
      `import { append_event } from "./effects.js";`,
      `import { step as catalogStep } from "../cells/catalog/core.js";`,
      `void assertSchema; void canonicalJson; void checkSafePattern; void deepFreeze; void validateSchema; void UNITS; void append_event; void catalogStep;`,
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
  fs.writeFileSync(
    path.join(dir, "shell", "server.js"),
    [
      `import { assertSchema, canonicalJson, checkSafePattern, deepFreeze, validateSchema } from "../kernel/validate.js";`,
      `import { upcast } from "../kernel/upcast.js";`,
      `import { UNITS } from "./wiring.gen.js";`,
      `import { append_event } from "./effects.js";`,
      `import { step as catalogStep } from "../cells/catalog/core.js";`,
      `void assertSchema; void canonicalJson; void checkSafePattern; void deepFreeze; void validateSchema; void upcast; void UNITS; void append_event; void catalogStep;`,
      "",
    ].join("\n"),
  );
  const fixed = await runCheck(dir);
  assert.equal(fixed.ok, true, fixed.errors.join("\n"));
});

test("deprecated lifecycle warns between date and disableDate and fails on disableDate", async (t) => {
  const dir = makeRepo(t, {
    ...baseCell("legacy", {
      contract: {
        deprecated: {
          date: "2027-01-10",
          disableDate: "2027-02-01",
          reason: "Replaced by v2",
          replacement: "catalog",
        },
      },
    }),
  });

  const before = await runCheck(dir, { today: "2027-01-09" });
  assert.equal(before.ok, true, before.errors.join("\n"));
  assert.ok(!before.advisories.some((a) => a.includes("Deprecated cell: legacy")));

  const during = await runCheck(dir, { today: "2027-01-15" });
  assert.equal(during.ok, true, during.errors.join("\n"));
  assert.ok(
    during.advisories.some((a) =>
      a.startsWith("Deprecated cell: legacy (since 2027-01-10, disables 2027-02-01)"),
    ),
    `missing deprecated advisory in: ${JSON.stringify(during.advisories)}`,
  );

  const disabled = await runCheck(dir, { today: "2027-02-01" });
  assert.equal(disabled.ok, false);
  assert.match(disabled.errors.join("\n"), /Disabled cell: legacy \(disabled 2027-02-01\)/);
});

test("check and gen --dry-run are read-only and never mutate contract.json", async (t) => {
  const dir = makeRepo(t, { ...baseCell("comments") });
  const contractPath = path.join(dir, "cells", "comments", "contract.json");
  const edited = JSON.parse(fs.readFileSync(contractPath, "utf8"));
  edited.in.properties.extra = { type: "string" };
  fs.writeFileSync(contractPath, JSON.stringify(edited, null, 2));

  const res = await runCheck(dir);
  assert.equal(res.ok, false);
  assert.equal(JSON.parse(fs.readFileSync(contractPath, "utf8")).version, 1);

  const dry = generateAll(dir, { dryRun: true });
  assert.equal(dry.bumps.length, 1);
  assert.equal(dry.bumps[0].to, 2);
  assert.equal(JSON.parse(fs.readFileSync(contractPath, "utf8")).version, 1);
});

test("blocks Gate 4 when shell/ reads process.env outside shell/env.js", async (t) => {
  const dir = makeRepo(t, {
    "shell/server.js": [
      `import { assertSchema } from "../kernel/validate.js";`,
      `import { UNITS } from "./wiring.gen.js";`,
      `import { append_event } from "./effects.js";`,
      `import { step as catalogStep } from "../cells/catalog/core.js";`,
      `const port = process.env.PORT ?? 3000;`,
      `void assertSchema; void UNITS; void append_event; void catalogStep; void port;`,
      "",
    ].join("\n"),
  });

  const res = await runCheck(dir);
  assert.equal(res.ok, false);
  assert.match(res.errors.join("\n"), /Unregistered process\.env read: shell\/server\.js/);
});

test("contract validation enforces pattern, minimum, minLength, and number", async (t) => {
  const dir = makeRepo(t, {
    ...baseCell("comments", {
      contract: {
        version: 0,
        nav: { group: "", order: "bad", label: "Comments" },
      },
    }),
  });

  const res = await runCheck(dir);
  const err = res.errors.join("\n");
  assert.equal(res.ok, false);
  assert.match(err, /version: expected >= 1/);
  assert.match(err, /nav\.group: expected length >= 1/);
  assert.match(err, /nav\.order: expected number/);
});
