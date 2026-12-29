// Interactive readline guide shell. Only writes package.json after explicit user confirmation.

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { styleText } from "node:util";
import {
  DEFAULT_WAIVER_DAYS,
  addDaysIso,
  appendForbiddenGlobal,
  appendPureGlobal,
  appendWaiver,
  formatEntryDetail,
  formatReport,
} from "./guide-core.js";

function readPackageJson(root) {
  const pkgPath = path.join(root, "package.json");
  if (!fs.existsSync(pkgPath)) return null;
  return { pkgPath, pkg: JSON.parse(fs.readFileSync(pkgPath, "utf8")) };
}

async function confirmWrite(rl, pkgPath, nextPkg, summaryLabel) {
  const confirm = (await rl.question(`Write ${summaryLabel} to package.json? [y/N]: `)).trim().toLowerCase();
  if (confirm !== "y" && confirm !== "yes") {
    console.log("Cancelled.");
    return false;
  }
  fs.writeFileSync(pkgPath, `${JSON.stringify(nextPkg, null, 2)}\n`);
  console.log(styleText("green", `Saved ${summaryLabel} to package.json.`));
  return true;
}

async function promptClassifyGlobal(rl, root, globalName, mode) {
  const loaded = readPackageJson(root);
  if (!loaded) {
    console.log("No package.json found; cannot save global classification.");
    return false;
  }
  let result;
  try {
    result = mode === "pure"
      ? appendPureGlobal(loaded.pkg, globalName)
      : appendForbiddenGlobal(loaded.pkg, globalName);
  } catch (err) {
    console.log(styleText("red", `Could not update charter globals: ${err.message}`));
    return false;
  }
  const key = mode === "pure" ? "charter.pureGlobals" : "charter.forbiddenGlobals";
  console.log(`\nPlanned update: add "${result.name}" to ${key}`);
  return confirmWrite(rl, loaded.pkgPath, result.nextPkg, key);
}

async function promptWaiver(rl, root, entry, today) {
  const loaded = readPackageJson(root);
  if (!loaded) {
    console.log("No package.json found; cannot write waiver.");
    return false;
  }

  const defaultExpires = addDaysIso(today, DEFAULT_WAIVER_DAYS);
  const matchInput = (await rl.question("Match substring [Enter for full message]: ")).trim();
  const reason = (await rl.question("Reason (required, empty to cancel): ")).trim();
  if (!reason) {
    console.log("Cancelled.");
    return false;
  }
  const expires = (await rl.question(`Expires YYYY-MM-DD [${defaultExpires}]: `)).trim() || defaultExpires;

  let result;
  try {
    result = appendWaiver(loaded.pkg, entry, { reason, expires, match: matchInput || entry.msg });
  } catch (err) {
    console.log(styleText("red", `Could not create waiver: ${err.message}`));
    return false;
  }

  console.log("\nPlanned waiver entry for package.json:\n" + JSON.stringify(result.waiver, null, 2));
  return confirmWrite(rl, loaded.pkgPath, result.nextPkg, "waiver");
}

async function inspectEntry(rl, root, entry, today, { stepping = false } = {}) {
  console.log(`\n${formatEntryDetail(entry)}`);
  const options = [
    ...(entry.canClassifyGlobal ? ["[p] allow pure", "[b] block"] : []),
    ...(entry.canWaive ? ["[w] waive"] : []),
    stepping ? "[n] next" : "[m] menu",
    "[q] quit",
  ];
  const answer = (await rl.question(`Action (${options.join(", ")}): `)).trim().toLowerCase();
  if (answer === "p" && entry.canClassifyGlobal) {
    const wrote = await promptClassifyGlobal(rl, root, entry.unknownGlobal, "pure");
    return { action: stepping ? "next" : "menu", wrote };
  }
  if (answer === "b" && entry.canClassifyGlobal) {
    const wrote = await promptClassifyGlobal(rl, root, entry.unknownGlobal, "block");
    return { action: stepping ? "next" : "menu", wrote };
  }
  if (answer === "w" && entry.canWaive) {
    const wrote = await promptWaiver(rl, root, entry, today);
    return { action: stepping ? "next" : "menu", wrote };
  }
  if (answer === "q") return { action: "quit", wrote: false };
  return { action: stepping ? "next" : "menu", wrote: false };
}

export async function runInteractive(checkResult, entries, root, today) {
  let wroteConfig = false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    let firstPass = true;
    while (true) {
      if (!firstPass) console.log(`\n${formatReport(checkResult, entries)}`);
      firstPass = false;
      const raw = (await rl.question(`\nInspect [1-${entries.length}], [a] all, or [q] quit: `)).trim().toLowerCase();
      if (raw === "" || raw === "q") break;

      if (raw === "a") {
        let stopped = false;
        for (const entry of entries) {
          const { action, wrote } = await inspectEntry(rl, root, entry, today, { stepping: true });
          if (wrote) wroteConfig = true;
          if (action === "quit") {
            stopped = true;
            break;
          }
        }
        if (stopped) break;
        continue;
      }

      const num = Number(raw);
      const selected = Number.isInteger(num) ? entries.find((e) => e.index === num) : undefined;
      if (!selected) {
        console.log(`Enter a number from 1 to ${entries.length}, "a", or "q".`);
        continue;
      }
      const { action, wrote } = await inspectEntry(rl, root, selected, today);
      if (wrote) wroteConfig = true;
      if (action === "quit") break;
    }
  } finally {
    rl.close();
  }
  return wroteConfig;
}
