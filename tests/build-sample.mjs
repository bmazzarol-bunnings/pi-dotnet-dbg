// Build the sample app (self-contained publish). Usage: node tests/build-sample.mjs
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";

const dir = new URL("../examples/buggy/", import.meta.url).pathname;
const dotnet = process.env.DOTNET_BIN || "dotnet";

try {
  execSync(`${dotnet} --version`, { stdio: "ignore" });
} catch {
  console.log("dotnet not found — skipping build");
  process.exit(0);
}

execSync(`${dotnet} publish -c Release -r linux-x64 --self-contained true -o publish`, { cwd: dir, stdio: "inherit" });
if (!existsSync(`${dir}publish/Buggy`)) {
  console.error("build did not produce publish/Buggy");
  process.exit(1);
}
console.log("sample built:", `${dir}publish/Buggy`);
