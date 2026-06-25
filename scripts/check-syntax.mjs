import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

const root = process.cwd();
const skippedDirs = new Set(["node_modules", ".git", "logs", "runtime", ".codex_tmp", ".idea"]);
const files = [];

async function collect(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (skippedDirs.has(entry.name)) {
      continue;
    }
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collect(target);
      continue;
    }
    if (entry.isFile() && target.endsWith(".mjs")) {
      files.push(target);
    }
  }
}

await collect(root);

for (const file of files.sort()) {
  const result = spawnSync(process.execPath, ["--check", file], {
    cwd: root,
    encoding: "utf8"
  });
  if (result.status !== 0) {
    process.stderr.write(result.stderr || result.stdout);
    process.exit(result.status || 1);
  }
}

console.log(`Checked ${files.length} JavaScript module file(s).`);
