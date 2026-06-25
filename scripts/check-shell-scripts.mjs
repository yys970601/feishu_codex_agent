import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

const root = process.cwd();

function commandExists(command, args) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    windowsHide: true
  });
  return result.error ? false : result.status === 0;
}

async function listFiles(dir, extension) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") {
      return [];
    }
    throw error;
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(extension))
    .map((entry) => path.join(dir, entry.name))
    .sort();
}

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    windowsHide: true
  });
  if (result.status !== 0) {
    process.stderr.write(result.stderr || result.stdout);
    process.exit(result.status || 1);
  }
}

const psFiles = await listFiles(path.join(root, "scripts", "windows"), ".ps1");
const shFiles = await listFiles(path.join(root, "scripts", "mac"), ".sh");
let psChecked = 0;
let shChecked = 0;

if (process.platform === "win32") {
  const powershell = commandExists("pwsh", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"])
    ? "pwsh"
    : "powershell";
  for (const file of psFiles) {
    run(powershell, [
      "-NoProfile",
      "-Command",
      `$errors = $null; [System.Management.Automation.Language.Parser]::ParseFile('${file.replace(/'/g, "''")}', [ref]$null, [ref]$errors) > $null; if ($errors.Count -gt 0) { $errors | Format-List; exit 1 }`
    ]);
    psChecked += 1;
  }
} else if (commandExists("pwsh", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"])) {
  for (const file of psFiles) {
    run("pwsh", [
      "-NoProfile",
      "-Command",
      `$errors = $null; [System.Management.Automation.Language.Parser]::ParseFile('${file.replace(/'/g, "''")}', [ref]$null, [ref]$errors) > $null; if ($errors.Count -gt 0) { $errors | Format-List; exit 1 }`
    ]);
    psChecked += 1;
  }
} else {
  console.warn("Skipping PowerShell syntax checks: pwsh is not available on this platform.");
}

if (commandExists("bash", ["--version"])) {
  for (const file of shFiles) {
    run("bash", ["-n", file]);
    shChecked += 1;
  }
} else {
  console.warn("Skipping macOS shell syntax checks: bash is not available.");
}

console.log(`Checked ${psChecked} PowerShell script(s) and ${shChecked} shell script(s).`);
