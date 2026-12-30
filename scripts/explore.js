import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { assertSchema, canonicalJson, checkSafePattern, deepFreeze } from "../kernel/validate.js";
import { listUnitDirs } from "./gen.js";

const MAX_EXHAUSTIVE = 256;
const MAX_STATES = 16;
const MAX_SEQUENCE_STATES = 16;

function isMainModule(metaUrl, argv1) {
  if (!argv1) return false;
  try {
    return metaUrl === pathToFileURL(fs.realpathSync(argv1)).href;
  } catch {
    return metaUrl === pathToFileURL(path.resolve(argv1)).href;
  }
}

function greedyPairwise(domains, maxRows = MAX_EXHAUSTIVE) {
  const uncovered = new Set();
  for (let i = 0; i < domains.length; i++) {
    for (let j = i + 1; j < domains.length; j++) {
      for (let vi = 0; vi < domains[i].length; vi++) {
        for (let vj = 0; vj < domains[j].length; vj++) {
          uncovered.add(`${i}:${vi}|${j}:${vj}`);
        }
      }
    }
  }

  const rows = [];
  while (uncovered.size > 0 && rows.length < maxRows) {
    const first = uncovered.values().next().value;
    const [[i0, vi0], [j0, vj0]] = first.split("|").map((p) => p.split(":").map(Number));
    const chosen = new Array(domains.length).fill(0);
    chosen[i0] = vi0;
    chosen[j0] = vj0;

    for (let k = 0; k < domains.length; k++) {
      if (k === i0 || k === j0) continue;
      let bestVi = 0;
      let bestGain = -1;
      for (let vi = 0; vi < domains[k].length; vi++) {
        let gain = 0;
        for (let other = 0; other < domains.length; other++) {
          if (other === k) continue;
          const pair = other < k ? `${other}:${chosen[other]}|${k}:${vi}` : `${k}:${vi}|${other}:${chosen[other]}`;
          if (uncovered.has(pair)) gain++;
        }
        if (gain > bestGain) {
          bestGain = gain;
          bestVi = vi;
        }
      }
      chosen[k] = bestVi;
    }

    for (let i = 0; i < domains.length; i++) {
      for (let j = i + 1; j < domains.length; j++) {
        uncovered.delete(`${i}:${chosen[i]}|${j}:${chosen[j]}`);
      }
    }
    rows.push(chosen.map((vi, idx) => domains[idx][vi]));
  }
  return { rows, truncated: uncovered.size > 0, remainingPairs: uncovered.size };
}

function pairwiseObjects(propEntries, onTruncate) {
  const keys = propEntries.map(([k]) => k);
  const domains = propEntries.map(([, sub]) => domainOf(sub, onTruncate));
  const { rows, truncated, remainingPairs } = greedyPairwise(domains, MAX_EXHAUSTIVE);
  if (truncated && onTruncate) {
    onTruncate(`pairwise object domain truncated at ${MAX_EXHAUSTIVE} rows (${remainingPairs} pairs uncovered)`);
  }
  return rows.map((vals) => Object.fromEntries(keys.map((k, idx) => [k, vals[idx]])));
}

function stringDomain(schema) {
  const minLen = typeof schema.minLength === "number" ? Math.max(0, schema.minLength) : 0;
  const maxLen = typeof schema.maxLength === "number" ? schema.maxLength : Math.max(10, minLen);
  const candidates = [
    minLen > 0 ? "a".repeat(minLen) : "",
    "sample",
    "a",
    "ping",
    "abc-1",
    "a_1",
    "2026-01-01",
    "item1",
  ]
    .map((s) => (s.length > maxLen ? s.slice(0, maxLen) : s))
    .map((s) => (s.length < minLen ? s.padEnd(minLen, "a") : s))
    .filter((s) => s.length >= minLen && s.length <= maxLen);

  const unique = [...new Set(candidates)];
  if (typeof schema.pattern === "string") {
    const checked = checkSafePattern(schema.pattern);
    if (checked.ok) {
      const matched = unique.filter((s) => checked.regex.test(s));
      if (matched.length > 0) return matched.slice(0, 2);
      // Last-resort alpha fallback if regex requires longer/specific prefix.
      return [unique[0] ?? "a"];
    }
  }
  return unique.slice(0, 2);
}

function arrayDomain(schema, onTruncate) {
  const minItems = typeof schema.minItems === "number" ? Math.max(0, schema.minItems) : 0;
  const maxItems = typeof schema.maxItems === "number" ? schema.maxItems : Math.max(2, minItems + 1);
  const itemVals = schema.items ? domainOf(schema.items, onTruncate) : ["item"];
  const uniqueItems = schema.uniqueItems === true;

  const buildSample = (len) => {
    const out = [];
    const seen = new Set();
    for (let i = 0; i < len; i++) {
      let chosen = itemVals[i % itemVals.length];
      if (uniqueItems) {
        const key = canonicalJson(chosen);
        if (seen.has(key)) {
          const alt = itemVals.find((v) => !seen.has(canonicalJson(v)));
          if (alt !== undefined) chosen = alt;
          else if (typeof chosen === "string") chosen = `${chosen}_${i}`;
          else if (typeof chosen === "number") chosen = chosen + i + 1;
          else break;
        }
        seen.add(canonicalJson(chosen));
      }
      out.push(chosen);
    }
    return out;
  };

  const lengths = [...new Set([minItems, Math.min(maxItems, Math.max(minItems, 1))].filter((n) => n >= minItems && n <= maxItems))];
  return lengths.map(buildSample);
}

export function domainOf(schema, onTruncate) {
  if (!schema || typeof schema !== "object") return [null];
  if ("const" in schema) return [schema.const];
  if (Array.isArray(schema.enum)) return schema.enum;
  if (Array.isArray(schema.oneOf) || Array.isArray(schema.anyOf)) {
    const branches = schema.oneOf ?? schema.anyOf;
    const seen = new Set();
    const vals = [];
    for (const branch of branches) {
      for (const v of domainOf(branch, onTruncate)) {
        const key = canonicalJson(v);
        if (seen.has(key)) continue;
        seen.add(key);
        vals.push(v);
        if (vals.length >= MAX_EXHAUSTIVE) {
          if (onTruncate) onTruncate(`union domain truncated at ${MAX_EXHAUSTIVE} values`);
          return vals;
        }
      }
    }
    return vals.length > 0 ? vals : [null];
  }

  if (schema.type === "null") return [null];
  if (schema.type === "boolean") return [true, false];
  if (schema.type === "integer") {
    const min = typeof schema.minimum === "number" ? Math.ceil(schema.minimum) : -1;
    const max = typeof schema.maximum === "number" ? Math.floor(schema.maximum) : 1;
    const mid = Math.trunc((min + max) / 2);
    return [...new Set([min, mid, max].filter((n) => n >= min && n <= max))];
  }
  if (schema.type === "number") {
    const min = typeof schema.minimum === "number" ? schema.minimum : -1.5;
    const max = typeof schema.maximum === "number" ? schema.maximum : 1.5;
    const mid = (min + max) / 2;
    return [...new Set([min, mid, max].filter((n) => n >= min && n <= max))];
  }
  if (schema.type === "string") return stringDomain(schema);
  if (schema.type === "array") return arrayDomain(schema, onTruncate);
  if (schema.type === "object") {
    const entries = Object.entries(schema.properties ?? {});
    if (entries.length === 0) return [{}];
    const total = entries.reduce((n, [, sub]) => n * domainOf(sub).length, 1);
    if (total <= MAX_EXHAUSTIVE) {
      let combos = [{}];
      for (const [k, sub] of entries) {
        const vals = domainOf(sub, onTruncate);
        combos = combos.flatMap((obj) => vals.map((v) => ({ ...obj, [k]: v })));
      }
      return combos;
    }
    return pairwiseObjects(entries, onTruncate);
  }
  return [null];
}

export function flagCombos(deps, onTruncate) {
  if (deps.length <= 4) {
    return deps.reduce(
      (acc, d) => acc.flatMap((m) => [{ ...m, [d]: true }, { ...m, [d]: false }]),
      [{}],
    );
  }
  const domains = deps.map(() => [true, false]);
  const { rows, truncated, remainingPairs } = greedyPairwise(domains, MAX_EXHAUSTIVE);
  if (truncated && onTruncate) {
    onTruncate(`dep flag pairwise matrix truncated (${remainingPairs} pairs uncovered)`);
  }
  const combos = rows.map((row) => Object.fromEntries(deps.map((d, i) => [d, row[i]])));
  // Always guarantee all-true and all-false baseline cases.
  const allTrue = Object.fromEntries(deps.map((d) => [d, true]));
  const allFalse = Object.fromEntries(deps.map((d) => [d, false]));
  const seen = new Set(combos.map((c) => canonicalJson(c)));
  for (const extra of [allTrue, allFalse]) {
    const k = canonicalJson(extra);
    if (!seen.has(k)) {
      seen.add(k);
      combos.push(extra);
    }
  }
  return combos;
}

export function findSplitClusters(eventTrace) {
  const events = [...eventTrace.keys()];
  if (events.length < 2) return [];

  // Count how many distinct events touch each status token; ignore statuses shared by ALL events
  // (e.g., universal "ok") so god-cells aren't collapsed into a single false cluster.
  const statusEventCounts = new Map();
  for (const info of eventTrace.values()) {
    for (const st of info.statuses) {
      statusEventCounts.set(st, (statusEventCounts.get(st) ?? 0) + 1);
    }
  }
  const ignoredStatuses = new Set(
    [...statusEventCounts.entries()]
      .filter(([, count]) => count === events.length)
      .map(([st]) => st),
  );

  const tokenToEvents = new Map();
  for (const [evKey, info] of eventTrace) {
    const tokens = [
      ...[...info.effects].map((ef) => `effect:${ef}`),
      ...[...info.depsUsed].map((dep) => `dep:${dep}`),
      ...[...info.statuses].filter((st) => !ignoredStatuses.has(st)).map((st) => `status:${st}`),
      ...[...(info.stateKeys ?? [])].map((sk) => `state:${sk}`),
    ];
    for (const tok of tokens) {
      if (!tokenToEvents.has(tok)) tokenToEvents.set(tok, []);
      tokenToEvents.get(tok).push(evKey);
    }
  }

  const adj = new Map(events.map((ev) => [ev, new Set()]));
  for (const group of tokenToEvents.values()) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        adj.get(group[i]).add(group[j]);
        adj.get(group[j]).add(group[i]);
      }
    }
  }

  const visited = new Set();
  const clusters = [];
  for (const start of events) {
    if (visited.has(start)) continue;
    const queue = [start];
    visited.add(start);
    const groupEvents = [];
    const effects = new Set();
    const depsUsed = new Set();
    const statuses = new Set();

    while (queue.length > 0) {
      const cur = queue.shift();
      groupEvents.push(cur);
      const info = eventTrace.get(cur);
      for (const ef of info.effects) effects.add(ef);
      for (const dep of info.depsUsed) depsUsed.add(dep);
      for (const st of info.statuses) statuses.add(st);
      for (const next of adj.get(cur)) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }

    clusters.push({
      events: groupEvents,
      effects: [...effects],
      depsUsed: [...depsUsed],
      statuses: [...statuses],
    });
  }

  if (clusters.length <= 1) return [];
  const hasDistinguishingSignal = clusters.some(
    (c) =>
      c.effects.length > 0 ||
      c.depsUsed.length > 0 ||
      c.statuses.some((st) => !ignoredStatuses.has(st)),
  );
  return hasDistinguishingSignal ? clusters : [];
}

export async function exploreAll(root = process.cwd(), { quiet = false } = {}) {
  const dirs = listUnitDirs(root);

  const crashes = [];
  const unreachableStatuses = [];
  const unreachableEffects = [];
  const undeclaredEffects = [];
  const invalidEffectShapes = [];
  const payloadErrors = [];
  const unreadDeps = [];
  const degradationErrors = [];
  const splitCandidates = [];
  const truncations = [];

  for (const dir of dirs) {
    const cp = path.join(dir, "contract.json");
    const corePath = path.join(dir, "core.js");
    if (!fs.existsSync(cp) || !fs.existsSync(corePath)) continue;

    const doc = JSON.parse(fs.readFileSync(cp, "utf8"));
    const stat = fs.statSync(corePath);
    const { step } = await import(`${pathToFileURL(corePath).href}?m=${stat.mtimeMs}-${stat.size}`);
    const unit = doc.id ?? path.relative(root, dir);

    const recordTruncate = (reason) => {
      const msg = `Exploration truncated: ${unit} — ${reason}`;
      if (!truncations.includes(msg)) truncations.push(msg);
    };

    const declaredDeps = new Set(doc.deps ?? []);
    const allowedEffects = new Set(doc.effects ?? []);
    const allDepsUsed = new Set();
    const reachedStatuses = new Set();
    const reachedEffects = new Set();
    const reportedUndeclared = new Set();
    const reportedBadShape = new Set();
    const reportedPayloadErr = new Set();
    const reportedDegradedErr = new Set();
    const reportedCrashes = new Set();
    const eventTrace = new Map();
    const events = domainOf(doc.in, recordTruncate);
    const combos = flagCombos(doc.deps ?? [], recordTruncate);
    let runs = 0;

    function runTransition(prevState, event, available) {
      const evKey = typeof event?.type === "string" ? event.type : canonicalJson(event);
      if (!eventTrace.has(evKey)) {
        eventTrace.set(evKey, { effects: new Set(), depsUsed: new Set(), statuses: new Set(), stateKeys: new Set() });
      }
      const traceEntry = eventTrace.get(evKey);

      runs++;
      const trackedAvailable = new Proxy(Object.freeze({ ...available }), {
        get(target, prop, receiver) {
          if (typeof prop === "string" && declaredDeps.has(prop)) {
            traceEntry.depsUsed.add(prop);
            allDepsUsed.add(prop);
          }
          return Reflect.get(target, prop, receiver);
        },
      });

      let res;
      try {
        const stateCopy = deepFreeze(structuredClone(prevState));
        const eventCopy = deepFreeze(structuredClone(event));
        res = step(stateCopy, eventCopy, Object.freeze({ available: trackedAvailable }));
        assertSchema(doc.out, res.state, `${unit}.out`);
      } catch (e) {
        const msg = `${unit}: crashed on prev=${canonicalJson(prevState)} event=${canonicalJson(event)} available=${canonicalJson(available)} -> ${e.message}`;
        if (!reportedCrashes.has(msg)) {
          reportedCrashes.add(msg);
          crashes.push(msg);
        }
        return null;
      }

      if (typeof res.state?.status === "string") {
        reachedStatuses.add(res.state.status);
        traceEntry.statuses.add(res.state.status);
      }
      if (res.state && typeof res.state === "object") {
        for (const key of Object.keys(res.state)) {
          if (key === "status") continue;
          if (canonicalJson(res.state[key]) !== canonicalJson(prevState?.[key])) {
            traceEntry.stateKeys.add(key);
          }
        }
      }
      for (const ef of res.effects ?? []) {
        if (!ef || typeof ef !== "object" || Array.isArray(ef) || typeof ef.type !== "string") {
          const msg = `${unit}: effect must be a { type, payload } object (got ${JSON.stringify(ef)})`;
          if (!reportedBadShape.has(msg)) {
            reportedBadShape.add(msg);
            invalidEffectShapes.push(msg);
          }
          continue;
        }
        const efName = ef.type;
        reachedEffects.add(efName);
        traceEntry.effects.add(efName);
        if (!allowedEffects.has(efName) && !reportedUndeclared.has(efName)) {
          reportedUndeclared.add(efName);
          undeclaredEffects.push(`${unit} ${JSON.stringify(efName)}`);
        } else if (doc.effectSchemas?.[efName]) {
          try {
            assertSchema(doc.effectSchemas[efName], ef.payload, `${unit}.effects.${efName}.payload`);
          } catch (e) {
            if (!reportedPayloadErr.has(e.message)) {
              reportedPayloadErr.add(e.message);
              payloadErrors.push(e.message);
            }
          }
        }
      }
      return res.state;
    }

    // Pass 1: initial empty state across all generated events and dep combos.
    const nextStates = new Map();
    const pass1Pairs = [];
    for (const event of events) {
      for (const available of combos) {
        const outState = runTransition({}, event, available);
        if (outState && typeof outState === "object") {
          const key = canonicalJson(outState);
          if (key !== "{}" && !nextStates.has(key) && nextStates.size < MAX_STATES) {
            nextStates.set(key, outState);
            pass1Pairs.push({ event, state: outState, available });
          }
        }
      }
    }

    // Pass 2: transitions from pass-1 states.
    const pass2States = new Map();
    for (const prevState of nextStates.values()) {
      for (const event of events) {
        for (const available of combos) {
          const outState = runTransition(prevState, event, available);
          if (outState && typeof outState === "object" && pass2States.size < MAX_SEQUENCE_STATES) {
            const key = canonicalJson(outState);
            if (!nextStates.has(key) && !pass2States.has(key)) {
              pass2States.set(key, outState);
            }
          }
        }
      }
    }

    // Pass 3: targeted multi-step edge sequences (duplicate/idempotent replay & reversed event pairs).
    for (const pair of pass1Pairs) {
      runTransition(pair.state, pair.event, pair.available);
    }
    if (events.length >= 2 && combos.length >= 1) {
      const baseAvail = combos[0];
      const sRev = runTransition({}, events[events.length - 1], baseAvail);
      if (sRev) runTransition(sRev, events[0], baseAvail);
    }
    for (const prevState of pass2States.values()) {
      runTransition(prevState, events[0], combos[0]);
    }

    for (const st of doc.out?.properties?.status?.enum ?? []) {
      if (!reachedStatuses.has(st)) unreachableStatuses.push(`${unit} "${st}"`);
    }
    for (const ef of doc.effects ?? []) {
      if (!reachedEffects.has(ef)) unreachableEffects.push(`${unit} "${ef}"`);
    }
    // Zero-cost unread-dep check reusing allDepsUsed recorded by the existing Proxy.
    for (const dep of doc.deps ?? []) {
      if (!allDepsUsed.has(dep)) unreadDeps.push(`${unit} "${dep}"`);
    }
    // Differential degradation check when degradedWhenAbsent is declared.
    if (doc.degradedWhenAbsent && typeof doc.degradedWhenAbsent === "object") {
      const baseAvail = Object.fromEntries((doc.deps ?? []).map((d) => [d, true]));
      for (const [depId, expectedStatus] of Object.entries(doc.degradedWhenAbsent)) {
        if (!declaredDeps.has(depId)) continue;
        const absentAvail = { ...baseAvail, [depId]: false };
        let sawDegraded = false;
        for (const ev of events) {
          const presentState = runTransition({}, ev, baseAvail);
          const absentState = runTransition({}, ev, absentAvail);
          if (presentState && absentState && absentState.status === expectedStatus) {
            sawDegraded = true;
          }
        }
        if (!sawDegraded) {
          const msg = `${unit}: absent dep "${depId}" never produced declared degraded status "${expectedStatus}"`;
          if (!reportedDegradedErr.has(msg)) {
            reportedDegradedErr.add(msg);
            degradationErrors.push(msg);
          }
        }
      }
    }

    const clusters = findSplitClusters(eventTrace);
    if (clusters.length > 1) {
      const summary = clusters
        .map((c, i) => {
          const touches = [...c.effects, ...c.depsUsed, ...c.statuses];
          const kind = c.effects.length === 0 && c.depsUsed.length === 0 ? "ui candidate" : "cell candidate";
          return `cluster ${i + 1} (${kind}) [${c.events.join(", ")}${touches.length ? ` -> ${touches.join(", ")}` : ""}]`;
        })
        .join("; ");
      splitCandidates.push(`Split candidate in ${unit}: ${summary}`);
    }

    if (!quiet) console.log(`Explored ${unit}: ${runs} combinations checked.`);
  }

  return {
    crashes,
    unreachableStatuses,
    unreachableEffects,
    undeclaredEffects,
    invalidEffectShapes,
    payloadErrors,
    unreadDeps,
    degradationErrors,
    splitCandidates,
    truncations,
  };
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const {
    crashes, unreachableStatuses, unreachableEffects, undeclaredEffects,
    invalidEffectShapes, payloadErrors, unreadDeps, degradationErrors,
    splitCandidates, truncations,
  } = await exploreAll();
  const issues = [
    ...crashes,
    ...invalidEffectShapes,
    ...payloadErrors,
    ...degradationErrors,
    ...(unreadDeps.length ? [`Unread deps: ${unreadDeps.join(", ")}`] : []),
    ...(undeclaredEffects.length ? [`Undeclared effects: ${undeclaredEffects.join(", ")}`] : []),
    ...(unreachableEffects.length ? [`Unreachable effects: ${unreachableEffects.join(", ")}`] : []),
    ...(unreachableStatuses.length ? [`Unreachable out.status: ${unreachableStatuses.join(", ")}`] : []),
  ];
  if (issues.length > 0) {
    console.error(`Explore failed (${issues.length}):\n` + issues.map((i) => `  - ${i}`).join("\n"));
    process.exit(1);
  }
  console.log("All explored state combinations valid and reachable.");
  const advisories = [...truncations, ...splitCandidates];
  if (advisories.length > 0) {
    console.warn("Advisories:\n" + advisories.map((s) => `  - ${s}`).join("\n"));
  }
}
