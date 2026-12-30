import test from "node:test";
import assert from "node:assert/strict";
import {
  addDaysIso,
  appendForbiddenGlobal,
  appendPureGlobal,
  appendWaiver,
  buildMenuEntries,
  explainDiagnosticCode,
  explainMessage,
  extractUnknownGlobal,
  formatEntryDetail,
  formatReport,
} from "./guide-core.js";

test("buildMenuEntries preserves real gate numbers and marks waiver eligibility", () => {
  const entries = buildMenuEntries({
    groupedErrors: [
      {
        gate: 4,
        title: "Wire shell/effects.js and shell/server.js",
        items: ["Dead handlers: append_event (remove from shell/effects.js or declare in contract.json)"],
      },
      {
        gate: 2,
        title: "Update contract.json / core.js / fixtures",
        items: [
          `Expired waiver (2026-12-01): gate 2 "old" (stale)`,
          `charter.waivers[0]: requires { gate: 1..4, match: string, reason: string, expires: "YYYY-MM-DD" }`,
        ],
      },
    ],
    advisories: [
      "Empty fixtures: cells/catalog (optional: save { state, event, context, expect } snapshots from shell/)",
    ],
  });

  assert.equal(entries.length, 4);
  assert.equal(entries[0].index, 1);
  assert.equal(entries[0].kind, "error");
  assert.equal(entries[0].gate, 4);
  assert.equal(entries[0].canWaive, true);

  assert.equal(entries[1].gate, 2);
  assert.equal(entries[1].canWaive, false);
  assert.equal(entries[2].canWaive, false);

  assert.equal(entries[3].index, 4);
  assert.equal(entries[3].kind, "advisory");
  assert.equal(entries[3].gate, null);
  assert.equal(entries[3].canWaive, false);
});

test("explainDiagnosticCode reads directly from central DIAGNOSTIC_RULES and marks loosening non-waivable", () => {
  const known = explainDiagnosticCode("G4_DEAD_HANDLER");
  assert.match(known.why, /shell\/effects\.js/);
  assert.match(known.how, /Delete the unused export/);
  assert.equal(known.waivable, true);

  const loosening = explainDiagnosticCode("G5_CONTRACT_LOOSENING");
  assert.equal(loosening.waivable, false);
  assert.match(loosening.how, /human/i);

  const shift = explainDiagnosticCode("G5_FIXTURE_SHIFT");
  assert.equal(shift.waivable, false);

  const unknown = explainMessage("Some future custom rule");
  assert.match(unknown.why, /CHARTER\.md/);
  assert.match(unknown.how, /npm run check/);
});

test("formatReport and formatEntryDetail render numbered menu and explanation blocks", () => {
  const checkResult = {
    unitCount: 2,
    groupedErrors: [
      {
        gate: 3,
        title: "Regenerate derived files",
        items: ["shell/wiring.gen.js: out of sync with contract.json files"],
      },
    ],
    diagnostics: [
      { code: "G3_GEN_SYNC", severity: "error", message: "shell/wiring.gen.js: out of sync with contract.json files" },
      { code: "ADV_UNUSED_KERNEL_FILE", severity: "advisory", message: "Unused files: kernel/sha256.js (import or delete)" },
    ],
    advisories: ["Unused files: kernel/sha256.js (import or delete)"],
  };
  const entries = buildMenuEntries(checkResult);

  const report = formatReport(checkResult, entries);
  assert.match(report, /CHARTER check failed \(1 error, 1 advisory\):/);
  assert.match(report, /\[1\] Gate 3: shell\/wiring\.gen\.js: out of sync/);
  assert.match(report, /\[2\] Unused files: kernel\/sha256\.js/);

  const detail = formatEntryDetail(entries[0]);
  assert.match(detail, /^\[1\] Gate 3 — Regenerate derived files/m);
  assert.match(detail, /Message: shell\/wiring\.gen\.js/);
  assert.match(detail, /Why:/);
  assert.match(detail, /Fix:/);
});

test("addDaysIso shifts UTC calendar dates across month and year boundaries", () => {
  assert.equal(addDaysIso("2026-12-28", 14), "2027-01-11");
  assert.throws(() => addDaysIso("2026-02-30", 7), /Invalid date/);
  assert.throws(() => addDaysIso("2026-12-28", 1.5), /Invalid date/);
});

test("appendWaiver returns a new package object without mutating input and rejects invalid calls", () => {
  const [errorEntry, advisoryEntry] = buildMenuEntries({
    groupedErrors: [
      {
        gate: 4,
        title: "Wire shell/effects.js and shell/server.js",
        items: ["Dead handlers: append_event"],
      },
    ],
    advisories: ["Starter TODOs: cells/catalog/core.js"],
  });

  const originalPkg = {
    name: "century-poc",
    charter: { shellAllowlist: ["jose"] },
  };
  const { nextPkg, waiver } = appendWaiver(originalPkg, errorEntry, {
    reason: "Migrating handler into cell contract",
    expires: "2027-01-11",
    match: "Dead handlers: append_event",
  });

  assert.equal(originalPkg.charter.waivers, undefined);
  assert.deepEqual(waiver, {
    gate: 4,
    match: "Dead handlers: append_event",
    reason: "Migrating handler into cell contract",
    expires: "2027-01-11",
  });
  assert.deepEqual(nextPkg.charter.shellAllowlist, ["jose"]);
  assert.deepEqual(nextPkg.charter.waivers, [waiver]);

  assert.throws(
    () => appendWaiver(originalPkg, advisoryEntry, { reason: "No", expires: "2027-01-11" }),
    /Only waivable blocking gate errors/,
  );
  assert.throws(
    () => appendWaiver(originalPkg, errorEntry, { reason: "   ", expires: "2027-01-11" }),
    /reason must be non-empty/,
  );
  assert.throws(
    () => appendWaiver(originalPkg, errorEntry, { reason: "Valid", expires: "2027-02-30" }),
    /valid YYYY-MM-DD date/,
  );
});

test("guide-core handles unknown global classification helpers without mutating input", () => {
  assert.equal(extractUnknownGlobal(`cells/demo/core.js: unknown global "MyCustomHelper"`), "MyCustomHelper");
  assert.equal(extractUnknownGlobal(`cells/demo/core.js: forbidden "Date"`), null);

  const entries = buildMenuEntries({
    groupedErrors: [
      {
        gate: 1,
        title: "Fix pure-code boundaries & imports",
        items: [`cells/demo/core.js: unknown global "MyCustomHelper"`],
      },
    ],
    advisories: [],
  });
  assert.equal(entries[0].unknownGlobal, "MyCustomHelper");
  assert.equal(entries[0].canClassifyGlobal, true);
  assert.equal(entries[0].canWaive, true);

  const basePkg = { name: "century-poc", charter: { pureGlobals: [], forbiddenGlobals: ["BadOne"] } };
  const addedPure = appendPureGlobal(basePkg, "BadOne");
  assert.deepEqual(basePkg.charter.pureGlobals, []);
  assert.deepEqual(basePkg.charter.forbiddenGlobals, ["BadOne"]);
  assert.deepEqual(addedPure.nextPkg.charter.pureGlobals, ["BadOne"]);
  assert.deepEqual(addedPure.nextPkg.charter.forbiddenGlobals, []);

  const addedDeny = appendForbiddenGlobal(addedPure.nextPkg, "BadOne");
  assert.deepEqual(addedDeny.nextPkg.charter.pureGlobals, []);
  assert.deepEqual(addedDeny.nextPkg.charter.forbiddenGlobals, ["BadOne"]);

  assert.throws(() => appendPureGlobal(basePkg, "123-invalid"), /Invalid global identifier/);
  assert.throws(() => appendForbiddenGlobal(basePkg, ""), /Invalid global identifier/);
});
