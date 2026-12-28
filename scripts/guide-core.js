const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const EXPLANATION_RULES = [
  {
    match: /^forbidden "/,
    why: "Pure modules (kernel/ and cells/*/core.js) must return the same output for the same inputs without reading host state or clocks.",
    how: "Pass timestamps, random IDs, or environment values into step(state, event, context) from shell/ instead of calling host globals directly.",
  },
  {
    match: /cell core may import only local contract\.json/,
    why: "Direct cross-cell imports couple sibling slices together and break one-command cell deletion.",
    how: "Remove the import, declare the sibling ID in this cell's contract.json \"deps\", and read context.available.<sibling> inside step().",
  },
  {
    match: /not in charter\.shellAllowlist/,
    why: "Third-party packages are restricted to single-package adapters under shell/adapters/ and explicitly allowlisted in package.json.",
    how: "Add the package name to package.json charter.shellAllowlist (if approved) or replace it with a Node built-in.",
  },
  {
    match: /in\/out schema changed at v\d+/,
    why: "Changing contract.json \"in\" or \"out\" alters the event/state shape compared to the baseline schemaHash.",
    how: "Run `node scripts/gen.js` to auto-bump integer \"version\" and refresh shell/wiring.gen.js, then add an upcast branch in kernel/upcast.js.",
  },
  {
    match: /requires kernel\/upcast\.js exporting upcast/,
    why: "Any unit above v1 must keep older recorded events replayable through kernel/upcast.js.",
    how: "Create or update kernel/upcast.js to export `upcast(unitId, fromVersion, event)` returning a plain event object.",
  },
  {
    match: /^Undeclared effects:/,
    why: "A cell emitted an effect name that is not listed in its contract.json \"effects\" allowlist.",
    how: "Add the effect name to that unit's contract.json \"effects\" (and export a matching handler in shell/effects.js), or remove it from core.js.",
  },
  {
    match: /^Unreachable effects:/,
    why: "Two-pass state exploration never saw core.js emit one of the effects declared in contract.json.",
    how: "Emit the effect on a reachable branch in core.js, narrow contract.json \"in\" enums, or remove the unused effect from contract.json.",
  },
  {
    match: /^Unreachable out\.status:/,
    why: "Two-pass state exploration never reached one of the status strings listed in contract.json out.properties.status.enum.",
    how: "Return that status on a valid transition in core.js or remove it from contract.json.",
  },
  {
    match: /^Expired waiver \(/,
    why: "Temporary waivers under package.json charter.waivers are time-boxed and become blocking errors once today > expires.",
    how: "Fix the underlying gate error and delete the waiver entry from package.json (or extend expires only if still actively blocked).",
  },
  {
    match: /out of sync with contract\.json files/,
    why: "shell/wiring.gen.js no longer matches the current contract.json and core.js files on disk.",
    how: "Run `node scripts/gen.js` to regenerate shell/wiring.gen.js.",
  },
  {
    match: /^Missing handlers:/,
    why: "At least one contract.json declares an effect that shell/effects.js does not export.",
    how: "Export a matching handler function from shell/effects.js or remove the effect from contract.json.",
  },
  {
    match: /^Dead handlers:/,
    why: "shell/effects.js exports a handler function that no contract.json currently declares.",
    how: "Delete the unused export from shell/effects.js or declare it in the emitting unit's contract.json \"effects\".",
  },
  {
    match: /dangling ref to cells\//,
    why: "Code still references a cell directory that has been deleted or renamed.",
    how: "Remove the stale reference or update it to the replacement cell path.",
  },
  {
    match: /^Unused waiver \(remove\)/,
    why: "This waiver in package.json charter.waivers no longer matches any error.",
    how: "Delete the entry from package.json charter.waivers.",
  },
  {
    match: /^Active waiver /,
    why: "A temporary exception in package.json charter.waivers is currently suppressing a blocking gate error.",
    how: "Resolve the underlying error before the waiver's expiration date so the entry can be removed.",
  },
  {
    match: /^High (?:deps|effects) count:/,
    why: "Units with many sibling dependencies or effects accumulate coupling and become harder to delete cleanly.",
    how: "Consider splitting unrelated transitions into separate cells when convenient.",
  },
  {
    match: /^Split candidate in /,
    why: "Two-pass exploration found event groups inside one cell that share no effects, deps, or output statuses.",
    how: "If those flows change for different reasons, split them into separate cells (or a UI component for ui candidates).",
  },
  {
    match: /^(?:Large shell file|High shell branching):/,
    why: "shell/server.js and shell/effects.js stay easiest to maintain when they only wire I/O and delegate decisions to cells/.",
    how: "Move pure conditionals and data transformations into a transform or aggregator cell.",
  },
  {
    match: /^Empty fixtures:/,
    why: "No captured { state, event, context, expect } JSON snapshots are saved under fixtures/ yet.",
    how: "Optionally capture real traffic locally with CAPTURE_FIXTURES=1 (ignored in production), scrub private values, and save under cells/<name>/fixtures/.",
  },
  {
    match: /^Unwired cells:/,
    why: "The cell passes contract checks on its own, though shell/server.js has not imported its core.js yet.",
    how: "Import and dispatch the cell when ready, or delete cells/<name>/ if obsolete.",
  },
  {
    match: /^Unused files:/,
    why: "The listed files are not imported by any active entrypoint.",
    how: "Import them where needed or delete them to avoid dead code.",
  },
  {
    match: /^Starter TODOs:/,
    why: "Line 1 of core.js still contains the scaffolded starter TODO comment.",
    how: "Remove line 1 once step() implements the cell's real contract.json behavior.",
  },
];

function isValidIsoDate(str) {
  if (typeof str !== "string" || !ISO_DATE_RE.test(str)) return false;
  const parsed = new Date(`${str}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === str;
}

export function explainMessage(msg) {
  const hit = EXPLANATION_RULES.find((rule) => rule.match.test(msg));
  if (hit) return { why: hit.why, how: hit.how };
  return {
    why: "This check enforces a rule defined in CHARTER.md.",
    how: "Inspect the referenced file and contract.json, then re-run `node scripts/check.js`.",
  };
}

export function buildMenuEntries(checkResult) {
  const entries = [];
  let index = 1;

  for (const [idx, group] of (checkResult?.groupedErrors ?? []).entries()) {
    const gate = Number.isInteger(group.gate) ? group.gate : idx + 1;
    for (const msg of group.items ?? []) {
      const { why, how } = explainMessage(msg);
      entries.push({
        index: index++,
        kind: "error",
        gate,
        stageTitle: group.title ?? `Gate ${gate}`,
        msg,
        why,
        how,
        canWaive:
          !msg.startsWith("Expired waiver (") &&
          !msg.startsWith("charter.waivers["),
      });
    }
  }

  for (const msg of checkResult?.advisories ?? []) {
    const { why, how } = explainMessage(msg);
    entries.push({
      index: index++,
      kind: "advisory",
      gate: null,
      stageTitle: "Advisory (non-blocking)",
      msg,
      why,
      how,
      canWaive: false,
    });
  }

  return entries;
}

export function formatToc(entries) {
  const errors = entries.filter((e) => e.kind === "error");
  const advisories = entries.filter((e) => e.kind === "advisory");
  const lines = [
    `CHARTER Guide — ${errors.length} error${errors.length === 1 ? "" : "s"}, ${advisories.length} advisor${advisories.length === 1 ? "y" : "ies"}`,
  ];

  if (errors.length > 0) {
    lines.push("", "Errors (blocking — eligible for temporary waiver):");
    for (const e of errors) {
      lines.push(`  [${e.index}] Gate ${e.gate}: ${e.msg}`);
    }
  }

  if (advisories.length > 0) {
    lines.push("", "Advisories (non-blocking — informational only):");
    for (const e of advisories) {
      lines.push(`  [${e.index}] ${e.msg}`);
    }
  }

  return lines.join("\n");
}

export function formatEntryDetail(entry) {
  const header =
    entry.kind === "error"
      ? `[${entry.index}] Gate ${entry.gate} — ${entry.stageTitle}`
      : `[${entry.index}] ${entry.stageTitle}`;
  return [
    header,
    `  Message: ${entry.msg}`,
    `  Why:     ${entry.why}`,
    `  Fix:     ${entry.how}`,
  ].join("\n");
}

export function addDaysIso(isoDate, days) {
  if (!isValidIsoDate(isoDate) || !Number.isInteger(days)) {
    throw new Error(`Invalid date or day offset: ${isoDate}, ${days}`);
  }
  const base = new Date(`${isoDate}T00:00:00Z`);
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

export function appendWaiver(pkg, entry, { reason, expires, match = entry?.msg }) {
  if (!entry || entry.kind !== "error" || !entry.canWaive) {
    throw new Error("Only waivable blocking gate errors can receive a waiver.");
  }
  const cleanMatch = typeof match === "string" ? match.trim() : "";
  const cleanReason = typeof reason === "string" ? reason.trim() : "";
  if (!cleanMatch) throw new Error("Waiver match substring must be non-empty.");
  if (!cleanReason) throw new Error("Waiver reason must be non-empty.");
  if (!isValidIsoDate(expires)) {
    throw new Error(`Waiver expires must be a valid YYYY-MM-DD date (got "${expires}").`);
  }

  const waiver = {
    gate: entry.gate,
    match: cleanMatch,
    reason: cleanReason,
    expires,
  };
  const prevCharter = pkg?.charter && typeof pkg.charter === "object" ? pkg.charter : {};
  const prevWaivers = Array.isArray(prevCharter.waivers) ? prevCharter.waivers : [];

  return {
    nextPkg: {
      ...pkg,
      charter: {
        ...prevCharter,
        waivers: [...prevWaivers, waiver],
      },
    },
    waiver,
  };
}