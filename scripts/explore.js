import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { assertSchema } from "../kernel/validate.js";
import { listUnitDirs } from "./gen.js";

const MAX_EXHAUSTIVE = 256;
const MAX_STATES = 16;

function pairwiseObjects(propEntries) {
  const domains = propEntries.map(([k, sub]) => [k, domainOf(sub)]);
  const uncovered = new Set();
  for (let i = 0; i < domains.length; i++) {
    for (let j = i + 1; j < domains.length; j++) {
      for (let vi = 0; vi < domains[i][1].length; vi++) {
        for (let vj = 0; vj < domains[j][1].length; vj++) {
          uncovered.add(`${i}:${vi}|${j}:${vj}`);
        }
      }
    }
  }

  const rows = [];
  while (uncovered.size > 0 && rows.length < MAX_EXHAUSTIVE) {
    const first = uncovered.values().next().value;
    const [[i0, vi0], [j0, vj0]] = first.split("|").map((p) => p.split(":").map(Number));
    const chosen = new Array(domains.length).fill(0);
    chosen[i0] = vi0;
    chosen[j0] = vj0;

    for (let k = 0; k < domains.length; k++) {
      if (k === i0 || k === j0) continue;
      let bestVi = 0;
      let bestGain = -1;
      for (let vi = 0; vi < domains[k][1].length; vi++) {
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
    rows.push(Object.fromEntries(domains.map(([k, vals], idx) => [k, vals[chosen[idx]]])));
  }
  return rows;
}

function domainOf(schema) {
  if (!schema || typeof schema !== "object") return [null];
  if ("const" in schema) return [schema.const];
  if (Array.isArray(schema.enum)) return schema.enum;
  if (Array.isArray(schema.oneOf) || Array.isArray(schema.anyOf)) {
    const branches = schema.oneOf ?? schema.anyOf;
    const seen = new Set();
    const vals = [];
    for (const branch of branches) {
      for (const v of domainOf(branch)) {
        const key = JSON.stringify(v);
        if (seen.has(key)) continue;
        seen.add(key);
        vals.push(v);
        if (vals.length >= MAX_EXHAUSTIVE) return vals;
      }
    }
    return vals.length > 0 ? vals : [null];
  }

  if (schema.type === "boolean") return [true, false];
  if (schema.type === "integer") {
    const min = typeof schema.minimum === "number" ? schema.minimum : -1;
    const max = typeof schema.maximum === "number" ? schema.maximum : 1;
    const mid = Math.trunc((min + max) / 2);
    return [...new Set([min, mid, max].filter((n) => n >= min && n <= max))];
  }
  if (schema.type === "string") {
    const minLen = typeof schema.minLength === "number" ? schema.minLength : 0;
    const maxLen = typeof schema.maxLength === "number" ? schema.maxLength : Math.max(6, minLen);
    const short = minLen > 0 ? "a".repeat(minLen) : "";
    const sample = "sample".slice(0, maxLen).padEnd(minLen, "a");
    return [...new Set([short, sample])];
  }
  if (schema.type === "array") return [[], ["item"]];
  if (schema.type === "object") {
    const entries = Object.entries(schema.properties ?? {});
    if (entries.length === 0) return [{}];
    const total = entries.reduce((n, [, sub]) => n * domainOf(sub).length, 1);
    if (total <= MAX_EXHAUSTIVE) {
      let combos = [{}];
      for (const [k, sub] of entries) {
        const vals = domainOf(sub);
        combos = combos.flatMap((obj) => vals.map((v) => ({ ...obj, [k]: v })));
      }
      return combos;
    }
    return pairwiseObjects(entries);
  }
  return [null];
}

function flagCombos(deps) {
  if (deps.length <= 4) {
    return deps.reduce(
      (acc, d) => acc.flatMap((m) => [{ ...m, [d]: true }, { ...m, [d]: false }]),
      [{}],
    );
  }
  const allTrue = Object.fromEntries(deps.map((d) => [d, true]));
  const allFalse = Object.fromEntries(deps.map((d) => [d, false]));
  return [
    allTrue,
    allFalse,
    ...deps.map((d) => ({ ...allTrue, [d]: false })),
    ...deps.map((d) => ({ ...allFalse, [d]: true })),
  ];
}

function findSplitClusters(eventTrace) {
  const events = [...eventTrace.keys()];
  if (events.length < 2) return [];

  const tokenToEvents = new Map();
  for (const [evKey, info] of eventTrace) {
    const tokens = [
      ...[...info.effects].map((ef) => `effect:${ef}`),
      ...[...info.depsUsed].map((dep) => `dep:${dep}`),
      ...[...info.statuses].map((st) => `status:${st}`),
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

  return clusters.length > 1 ? clusters : [];
}

export async function exploreAll(root = process.cwd(), { quiet = false } = {}) {
  const dirs = listUnitDirs(root);

  const crashes = [];
  const unreachableStatuses = [];
  const unreachableEffects = [];
  const undeclaredEffects = [];
  const splitCandidates = [];

  for (const dir of dirs) {
    const cp = path.join(dir, "contract.json");
    const corePath = path.join(dir, "core.js");
    if (!fs.existsSync(cp) || !fs.existsSync(corePath)) continue;

    const doc = JSON.parse(fs.readFileSync(cp, "utf8"));
    const stat = fs.statSync(corePath);
    const { step } = await import(`${pathToFileURL(corePath).href}?m=${stat.mtimeMs}-${stat.size}`);
    const unit = doc.id ?? path.relative(root, dir);

    const declaredDeps = new Set(doc.deps ?? []);
    const allowedEffects = new Set(doc.effects ?? []);
    const reachedStatuses = new Set();
    const reachedEffects = new Set();
    const reportedUndeclared = new Set();
    const reportedCrashes = new Set();
    const eventTrace = new Map();
    const events = domainOf(doc.in);
    const combos = flagCombos(doc.deps ?? []);
    let runs = 0;

    function runTransition(prevState, event, available) {
      const evKey = typeof event?.type === "string" ? event.type : JSON.stringify(event);
      if (!eventTrace.has(evKey)) {
        eventTrace.set(evKey, { effects: new Set(), depsUsed: new Set(), statuses: new Set() });
      }
      const traceEntry = eventTrace.get(evKey);

      runs++;
      const trackedAvailable = new Proxy(available, {
        get(target, prop, receiver) {
          if (typeof prop === "string" && declaredDeps.has(prop)) {
            traceEntry.depsUsed.add(prop);
          }
          return Reflect.get(target, prop, receiver);
        },
      });

      let res;
      try {
        const stateCopy = structuredClone(prevState);
        res = step(stateCopy, event, { available: trackedAvailable });
        assertSchema(doc.out, res.state, `${unit}.out`);
      } catch (e) {
        const msg = `${unit}: crashed on prev=${JSON.stringify(prevState)} event=${JSON.stringify(event)} available=${JSON.stringify(available)} -> ${e.message}`;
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
      for (const ef of res.effects ?? []) {
        const efName = typeof ef === "string" ? ef : ef?.type;
        reachedEffects.add(efName);
        if (typeof efName === "string") traceEntry.effects.add(efName);
        if (!allowedEffects.has(efName) && !reportedUndeclared.has(efName)) {
          reportedUndeclared.add(efName);
          undeclaredEffects.push(`${unit} ${JSON.stringify(efName)}`);
        }
      }
      return res.state;
    }

    const nextStates = new Map();
    for (const event of events) {
      for (const available of combos) {
        const outState = runTransition({}, event, available);
        if (outState && typeof outState === "object" && nextStates.size < MAX_STATES) {
          const key = JSON.stringify(outState);
          if (key !== "{}" && !nextStates.has(key)) {
            nextStates.set(key, outState);
          }
        }
      }
    }

    for (const prevState of nextStates.values()) {
      for (const event of events) {
        for (const available of combos) {
          runTransition(prevState, event, available);
        }
      }
    }

    for (const st of doc.out?.properties?.status?.enum ?? []) {
      if (!reachedStatuses.has(st)) unreachableStatuses.push(`${unit} "${st}"`);
    }
    for (const ef of doc.effects ?? []) {
      if (!reachedEffects.has(ef)) unreachableEffects.push(`${unit} "${ef}"`);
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

  return { crashes, unreachableStatuses, unreachableEffects, undeclaredEffects, splitCandidates };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { crashes, unreachableStatuses, unreachableEffects, undeclaredEffects, splitCandidates } = await exploreAll();
  const issues = [
    ...crashes,
    ...(undeclaredEffects.length ? [`Undeclared effects: ${undeclaredEffects.join(", ")}`] : []),
    ...(unreachableEffects.length ? [`Unreachable effects: ${unreachableEffects.join(", ")}`] : []),
    ...(unreachableStatuses.length ? [`Unreachable out.status: ${unreachableStatuses.join(", ")}`] : []),
  ];
  if (issues.length > 0) {
    console.error(`Explore failed (${issues.length}):\n` + issues.map((i) => `  - ${i}`).join("\n"));
    process.exit(1);
  }
  console.log("All explored state combinations valid and reachable.");
  if (splitCandidates.length > 0) {
    console.warn("Advisories:\n" + splitCandidates.map((s) => `  - ${s}`).join("\n"));
  }
}
