// Pure guide core: menu entries, explanations, formatting, ISO date math, and
// non-mutating config transforms for [p] pure global, [b] block global, and [w] waive.

import { styleText } from "node:util";
import { isValidIsoDate } from "./contract.js";
import { DIAGNOSTIC_RULES, lookupDiagnosticRule } from "./diagnostics.js";

export const DEFAULT_WAIVER_DAYS = 14;
export const STAGE_TITLES = {
  1: "Fix pure-code boundaries & imports",
  2: "Update contract.json / core.js / fixtures",
  3: "Regenerate derived files → run: npm run gen",
  4: "Wire shell/effects.js and shell/server.js",
  5: "Review contract loosening, fixture shifts & seams (human approval)",
};

const VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const UNKNOWN_GLOBAL_RE = /: unknown global "([A-Za-z_$][A-Za-z0-9_$]*)"$/;

export function extractUnknownGlobal(msg) {
  const match = typeof msg === "string" ? msg.match(UNKNOWN_GLOBAL_RE) : null;
  return match ? match[1] : null;
}

export function explainDiagnosticCode(code) {
  const rule = lookupDiagnosticRule(code);
  if (rule) return { why: rule.why, how: rule.how, waivable: rule.waivable !== false };
  return {
    why: "This check enforces a rule defined in CHARTER.md.",
    how: "Inspect the referenced file and contract.json, then re-run `npm run check`.",
    waivable: false,
  };
}

export function explainMessage(codeOrMsg) {
  if (lookupDiagnosticRule(codeOrMsg)) {
    const { why, how } = explainDiagnosticCode(codeOrMsg);
    return { why, how };
  }
  return {
    why: "This check enforces a rule defined in CHARTER.md.",
    how: "Inspect the referenced file and contract.json, then re-run `npm run check`.",
  };
}

export function buildMenuEntries(checkResult) {
  const entries = [];
  let index = 1;
  const diagByMsg = new Map();
  for (const d of checkResult?.diagnostics ?? []) {
    if (d && typeof d.message === "string" && !diagByMsg.has(d.message)) {
      diagByMsg.set(d.message, d);
    }
  }

  for (const [idx, group] of (checkResult?.groupedErrors ?? []).entries()) {
    const gate = Number.isInteger(group.gate) ? group.gate : idx + 1;
    for (const rawItem of group.items ?? []) {
      const msg = typeof rawItem === "string" ? rawItem : rawItem.msg;
      const diag = typeof rawItem === "object" && rawItem?.code
        ? rawItem
        : diagByMsg.get(msg);
      const code = diag?.code ?? null;
      const rule = code ? DIAGNOSTIC_RULES[code] : null;
      const { why, how } = code ? explainDiagnosticCode(code) : explainMessage(msg);
      const unknownGlobal = gate === 1 ? extractUnknownGlobal(msg) : null;
      const ruleWaivable = rule ? rule.waivable !== false : true;
      entries.push({
        index: index++,
        kind: "error",
        code,
        gate,
        stageTitle: group.title ?? STAGE_TITLES[gate] ?? `Gate ${gate}`,
        msg,
        why,
        how,
        unknownGlobal,
        canClassifyGlobal: Boolean(unknownGlobal),
        canWaive:
          ruleWaivable &&
          gate !== 5 &&
          !msg.startsWith("Expired waiver (") &&
          !msg.startsWith("charter.waivers["),
      });
    }
  }

  const advDiags = (checkResult?.diagnostics ?? []).filter((d) => d.severity === "advisory");
  const advList = advDiags.length > 0
    ? advDiags.map((d) => ({ code: d.code, msg: d.message }))
    : (checkResult?.advisories ?? []).map((msg) => ({ code: diagByMsg.get(msg)?.code ?? null, msg }));

  for (const item of advList) {
    const { why, how } = item.code ? explainDiagnosticCode(item.code) : explainMessage(item.msg);
    entries.push({
      index: index++,
      kind: "advisory",
      code: item.code,
      gate: null,
      stageTitle: "Advisory (non-blocking)",
      msg: item.msg,
      why,
      how,
      unknownGlobal: null,
      canClassifyGlobal: false,
      canWaive: false,
    });
  }

  return entries;
}

export function formatReport(checkResult, entries = buildMenuEntries(checkResult)) {
  const errors = entries.filter((e) => e.kind === "error");
  const advisories = entries.filter((e) => e.kind === "advisory");
  const lines = [];

  if (errors.length === 0) {
    lines.push(styleText("green", `CHARTER check passed (${checkResult.unitCount} contracts verified).`));
  } else {
    lines.push(styleText("red", `CHARTER check failed (${errors.length} error${errors.length === 1 ? "" : "s"}, ${advisories.length} advisor${advisories.length === 1 ? "y" : "ies"}):`));
    lines.push("", styleText(["red", "bold"], "Errors (blocking — eligible for temporary waiver):"));
    for (const e of errors) lines.push(styleText("red", `  [${e.index}] Gate ${e.gate}: ${e.msg}`));
  }

  if (advisories.length > 0) {
    lines.push("", styleText(["yellow", "bold"], "Advisories (non-blocking):"));
    for (const e of advisories) lines.push(styleText("yellow", `  [${e.index}] ${e.msg}`));
  }

  return lines.join("\n");
}

export function formatEntryDetail(entry) {
  const header =
    entry.kind === "error"
      ? styleText(["red", "bold"], `[${entry.index}] Gate ${entry.gate} — ${entry.stageTitle}`)
      : styleText(["yellow", "bold"], `[${entry.index}] ${entry.stageTitle}`);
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

export function appendPureGlobal(pkg, name) {
  const clean = typeof name === "string" ? name.trim() : "";
  if (!VALID_IDENT_RE.test(clean)) {
    throw new Error(`Invalid global identifier: "${name}"`);
  }
  const prevCharter = pkg?.charter && typeof pkg.charter === "object" ? pkg.charter : {};
  const prevPure = Array.isArray(prevCharter.pureGlobals) ? prevCharter.pureGlobals : [];
  const prevDeny = Array.isArray(prevCharter.forbiddenGlobals) ? prevCharter.forbiddenGlobals : [];
  const nextPure = prevPure.includes(clean) ? [...prevPure] : [...prevPure, clean].sort();
  const nextDeny = prevDeny.filter((g) => g !== clean);
  return {
    name: clean,
    nextPkg: {
      ...pkg,
      charter: {
        ...prevCharter,
        pureGlobals: nextPure,
        ...(prevDeny.length > 0 || nextDeny.length > 0 ? { forbiddenGlobals: nextDeny } : {}),
      },
    },
  };
}

export function appendForbiddenGlobal(pkg, name) {
  const clean = typeof name === "string" ? name.trim() : "";
  if (!VALID_IDENT_RE.test(clean)) {
    throw new Error(`Invalid global identifier: "${name}"`);
  }
  const prevCharter = pkg?.charter && typeof pkg.charter === "object" ? pkg.charter : {};
  const prevDeny = Array.isArray(prevCharter.forbiddenGlobals) ? prevCharter.forbiddenGlobals : [];
  const prevPure = Array.isArray(prevCharter.pureGlobals) ? prevCharter.pureGlobals : [];
  const nextDeny = prevDeny.includes(clean) ? [...prevDeny] : [...prevDeny, clean].sort();
  const nextPure = prevPure.filter((g) => g !== clean);
  return {
    name: clean,
    nextPkg: {
      ...pkg,
      charter: {
        ...prevCharter,
        forbiddenGlobals: nextDeny,
        ...(prevPure.length > 0 || nextPure.length > 0 ? { pureGlobals: nextPure } : {}),
      },
    },
  };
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

  const waiver = { gate: entry.gate, match: cleanMatch, reason: cleanReason, expires };
  const prevCharter = pkg?.charter && typeof pkg.charter === "object" ? pkg.charter : {};
  const prevWaivers = Array.isArray(prevCharter.waivers) ? prevCharter.waivers : [];

  return {
    nextPkg: {
      ...pkg,
      charter: { ...prevCharter, waivers: [...prevWaivers, waiver] },
    },
    waiver,
  };
}
