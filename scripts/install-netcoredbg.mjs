// Download the latest netcoredbg release for this platform into ./vendor/.
// Usage: node scripts/install-netcoredbg.mjs [target-dir]
// Requires: curl, tar (or unzip), find, cp, chmod — all present on Linux/macOS.
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";

const targetDir = process.argv[2] || new URL("../vendor", import.meta.url).pathname;
const PLATFORMS = {
  "linux-x64": "linux-amd64.tar.gz",
  "linux-arm64": "linux-arm64.tar.gz",
  "darwin-arm64": "osx-arm64.zip",
};
const key = `${process.platform}-${process.arch}`;
const platform = PLATFORMS[key];

if (!platform) {
  console.error(`unsupported platform: ${key}`);
  console.error(`supported: ${Object.keys(PLATFORMS).join(", ")}`);
  process.exit(1);
}

// Resolve the latest release tag via the GitHub API (no git dependency).
const rel = await fetch("https://api.github.com/repos/Samsung/netcoredbg/releases/latest", {
  headers: { "user-agent": "pi-dotnet-dbg", accept: "application/vnd.github+json" },
});
if (!rel.ok) throw new Error(`could not resolve latest netcoredbg tag: HTTP ${rel.status}`);
const { tag_name: latest } = await rel.json();
if (!latest) throw new Error("could not resolve latest netcoredbg tag");

const url = `https://github.com/Samsung/netcoredbg/releases/download/${latest}/netcoredbg-${platform}`;
console.log(`netcoredbg ${latest} (${platform})`);
console.log(url);

mkdirSync(targetDir, { recursive: true });
const tmp = `${targetDir}.tmp-${Date.now()}`;
mkdirSync(tmp);

const dl = spawnSync("curl", ["-sL", "-o", `${tmp}/pkg`, url]);
if (dl.status !== 0) throw new Error(`download failed: ${dl.stderr}`);

const ext = platform.endsWith(".zip") ? "zip" : "tar";
const ex = ext === "zip"
  ? spawnSync("unzip", ["-q", `${tmp}/pkg`, "-d", tmp])
  : spawnSync("tar", ["xzf", `${tmp}/pkg`, "-C", tmp]);
if (ex.status !== 0) throw new Error(`extract failed`);

// find the binary
const find = spawnSync("find", [tmp, "-name", "netcoredbg", "-type", "f"], { encoding: "utf8" });
const bin = (find.stdout || "").trim().split("\n")[0];
if (!bin) throw new Error("netcoredbg binary not found in package");

rmSync(targetDir, { recursive: true, force: true });
mkdirSync(targetDir, { recursive: true });
spawnSync("cp", ["-r", `${tmp}/.`, targetDir]);
rmSync(tmp, { recursive: true, force: true });
spawnSync("chmod", ["+x", `${targetDir}/netcoredbg`]);

const check = spawnSync(`${targetDir}/netcoredbg`, ["--version"], { encoding: "utf8" });
console.log((check.stdout || "") + (check.stderr || ""));
console.log(`installed: ${targetDir}/netcoredbg`);
