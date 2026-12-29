import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOTS = ["kernel", "cells", "shell", "scripts"];

function walkJs(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules" || entry.name === ".git") return [];
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walkJs(full) : /\.(?:js|mjs)$/.test(entry.name) ? [full] : [];
  });
}

const files = ROOTS.flatMap((dir) => walkJs(path.resolve(dir))).sort();
for (const file of files) {
  execFileSync(process.execPath, ["--check", file], { stdio: "inherit" });
}
console.log(`Syntax OK (${files.length} files checked).`);
