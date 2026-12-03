// Integration smoke test: real netcoredbg + real .NET app.
// Skips (not fails) when netcoredbg or dotnet are unavailable.
// Build the sample with: node tests/build-sample.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { execSync } from "node:child_process";
import { DbgSession } from "../src/session.mjs";

const NETCOREDBG = process.env.NETCOREDBG || `${process.env.HOME}/bin/netcoredbg/netcoredbg`;
const DOTNET = process.env.DOTNET_BIN || "dotnet";
const APP = new URL("../examples/buggy/publish/Buggy", import.meta.url).pathname;
const SRC = new URL("../examples/buggy/Program.cs", import.meta.url).pathname;
const SRC_DIR = new URL("../examples/buggy/", import.meta.url).pathname;

const has = (p) => { try { return existsSync(p); } catch { return false; } };
const hasDotnet = (() => { try { execSync(`${DOTNET} --version`, { stdio: "ignore" }); return true; } catch { return false; } })();
// A stale sample (binary older than its source) produces mis-mapped symbols.
const stale = has(APP) && has(SRC) && statSync(APP).mtimeMs < statSync(SRC).mtimeMs;
const skipReason = !has(NETCOREDBG) || !hasDotnet
  ? "needs netcoredbg + dotnet"
  : !has(APP)
    ? "sample not built — run: npm run build:sample"
    : stale
      ? "sample is stale — run: npm run build:sample"
      : false;

test("smoke: breakpoint -> inspect -> eval -> continue (netcoredbg)", { skip: skipReason, timeout: 120000 }, async () => {
  const s = new DbgSession({ netcoredbg: NETCOREDBG, cwd: SRC_DIR });
  await s.start();
  await s.launch({ program: APP });
  const { body } = await s.setBreakpoints(SRC, [23]);
  assert.ok(body.breakpoints.length === 1);
  await s.run(30000);
  assert.ok(s.lastStop, "should have stopped at breakpoint");
  assert.equal(s.lastStop.reason, "breakpoint");

  const frames = await s.stack();
  assert.ok(frames.length >= 1);
  assert.ok(frames[0].name.includes("CalculateLine"));

  const scopes = await s.vars(frames[0].frameId);
  assert.ok(scopes.some((sc) => sc.scope.toLowerCase() === "locals"));

  const ev = await s.eval("o.Qty * o.UnitPrice");
  assert.ok(ev.includes("= 30"), `expected eval to show 30, got: ${ev}`);

  // continue: CalculateLine is hit again (6 calls total: CalculateTotal + foreach).
  // Run until the app terminates.
  let stops = 0;
  let outcome = "stopped";
  for (let i = 0; i < 10 && outcome === "stopped"; i++) {
    const r = await s.run(30000);
    outcome = r.outcome;
    if (outcome === "stopped") stops++;
  }
  assert.equal(stops, 5, `expected 5 more breakpoint hits, got ${stops}`);
  assert.equal(outcome, "terminated");
  await s.stop();
});
