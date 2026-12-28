import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import {
  addDaysIso,
  appendWaiver,
  buildMenuEntries,
  formatEntryDetail,
  formatToc,
} from "./guide-core.js";

const DEFAULT_WAIVER_DAYS = 14;

async function promptWaiver(rl, root, entry, today) {
  const pkgPath = path.join(root, "package.json");
  if (!fs.existsSync(pkgPath)) {
    console.log("No package.json found in current directory; cannot write waiver.");
    return false;
  }

  const defaultExpires = addDaysIso(today, DEFAULT_WAIVER_DAYS);
  const matchInput = (
    await rl.question(`Match substring [Enter for full message]: `)
  ).trim();
  const reason = (await rl.question("Reason (required, or empty to cancel): ")).trim();
  if (!reason) {
    console.log("Cancelled waiver creation.");
    return false;
  }

  const expiresInput = (
    await rl.question(`Expires YYYY-MM-DD [${defaultExpires}]: `)
  ).trim();
  const expires = expiresInput || defaultExpires;

  const currentPkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  let result;
  try {
    result = appendWaiver(currentPkg, entry, {
      reason,
      expires,
      match: matchInput || entry.msg,
    });
  } catch (err) {
    console.log(`Could not create waiver: ${err.message}`);
    return false;
  }

  console.log("\nPlanned waiver entry for package.json:");
  console.log(JSON.stringify(result.waiver, null, 2));
  const confirm = (await rl.question("Write waiver to package.json? [y/N]: "))
    .trim()
    .toLowerCase();
  if (confirm !== "y" && confirm !== "yes") {
    console.log("Cancelled waiver creation.");
    return false;
  }

  fs.writeFileSync(pkgPath, `${JSON.stringify(result.nextPkg, null, 2)}\n`);
  console.log("Saved waiver to package.json.");
  return true;
}

async function inspectEntry(rl, root, entry, today, { stepping = false } = {}) {
  console.log(`\n${formatEntryDetail(entry)}`);
  const options = [
    ...(entry.canWaive ? ["[w] create waiver"] : []),
    stepping ? "[n] next" : "[m] menu",
    "[q] quit",
  ];
  const answer = (await rl.question(`Action (${options.join(", ")}): `))
    .trim()
    .toLowerCase();

  if (answer === "w" && entry.canWaive) {
    const wrote = await promptWaiver(rl, root, entry, today);
    return { action: stepping ? "next" : "menu", wrote };
  }
  if (answer === "q") return { action: "quit", wrote: false };
  return { action: stepping ? "next" : "menu", wrote: false };
}

export async function runInteractiveGuide(
  checkResult,
  root = process.cwd(),
  {
    input = process.stdin,
    output = process.stdout,
    today = new Date().toISOString().slice(0, 10),
  } = {},
) {
  const entries = buildMenuEntries(checkResult);
  if (entries.length === 0) return false;

  let wroteWaiver = false;
  const rl = readline.createInterface({ input, output });
  try {
    while (true) {
      console.log(`\n${formatToc(entries)}`);
      const raw = (
        await rl.question(
          `\nChoose: number (1-${entries.length}), [a] step through all, or [q] quit: `,
        )
      )
        .trim()
        .toLowerCase();

      if (raw === "" || raw === "q") break;

      if (raw === "a") {
        let stopped = false;
        for (const entry of entries) {
          const { action, wrote } = await inspectEntry(rl, root, entry, today, {
            stepping: true,
          });
          if (wrote) wroteWaiver = true;
          if (action === "quit") {
            stopped = true;
            break;
          }
        }
        if (stopped) break;
        continue;
      }

      const num = Number(raw);
      const selected = Number.isInteger(num)
        ? entries.find((e) => e.index === num)
        : undefined;
      if (!selected) {
        console.log(`Enter a number from 1 to ${entries.length}, "a", or "q".`);
        continue;
      }

      const { action, wrote } = await inspectEntry(rl, root, selected, today);
      if (wrote) wroteWaiver = true;
      if (action === "quit") break;
    }
  } finally {
    rl.close();
  }
  return wroteWaiver;
}
