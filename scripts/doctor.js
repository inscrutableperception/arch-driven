import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const major = Number.parseInt(process.versions.node.split(".")[0], 10);
const issues = [];

if (major < 22) {
  issues.push(`Node ${process.version} detected; require Node >= 22.0.0.`);
}

let hooksPath = "";
try {
  hooksPath = execFileSync("git", ["config", "--get", "core.hooksPath"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
} catch {
  hooksPath = "";
}

if (hooksPath !== ".githooks") {
  issues.push(`Git pre-commit hook not active (core.hooksPath="${hooksPath || "(unset)"}"). Run: git config core.hooksPath .githooks`);
}

if (!fs.existsSync(path.resolve(".agents/hooks.json"))) {
  issues.push("Missing .agents/hooks.json agent hook configuration.");
}

if (issues.length > 0) {
  console.error("Doctor found setup issues:\n" + issues.map((i) => `  - ${i}`).join("\n"));
  process.exit(1);
}

console.log(`Environment OK (Node ${process.version}, hooksPath=${hooksPath}, .agents/hooks.json present).`);
execFileSync(process.execPath, ["scripts/check.js", "--no-interactive"], { stdio: "inherit" });
