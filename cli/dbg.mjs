#!/usr/bin/env node
// Interactive .NET debugger CLI (netcoredbg under the hood).
//
// Usage:
//   node cli/dbg.mjs launch <program> [args...]   # start, enter REPL
//   node cli/dbg.mjs attach <pid>                 # attach, enter REPL
//
// REPL commands:
//   break <path> <line>[,<line>...]   continue    step|s|si|so
//   stack                             vars [frame] eval <expr>
//   output                            status      quit

import { createInterface } from "node:readline";
import { DbgSession } from "../src/session.mjs";
import { formatStack, formatScopes } from "../src/format.mjs";
import { resolve } from "node:path";

const [mode, target, ...rest] = process.argv.slice(2);
if (!mode || !target || !["launch", "attach"].includes(mode)) {
  console.log("usage: dbg.mjs launch <program> [args...] | dbg.mjs attach <pid>");
  process.exit(1);
}

const s = new DbgSession();
await s.start();
if (mode === "launch") {
  await s.launch({ program: target, args: rest });
} else {
  await s.attach(parseInt(target, 10));
}
console.log(`debugger ready (pid ${s.proc?.pid})`);

const print = (x) => console.log(x);

const rl = createInterface({ input: process.stdin, output: process.stdout });
const ask = () => rl.question("dbg> ");

// Ctrl+C: release the debuggee instead of orphaning it.
let shuttingDown = false;
process.on("SIGINT", () => {
  if (shuttingDown) process.exit(1);
  shuttingDown = true;
  console.log("\ninterrupted — stopping debugger");
  s.stop().finally(() => process.exit(130));
});

for (;;) {
  const line = (await ask()).trim();
  if (!line) continue;
  const [cmd, ...args] = line.split(/\s+/);
  try {
    switch (cmd) {
      case "quit":
        await s.stop();
        rl.close();
        process.exit(0);
      case "break": {
        if (args.length < 2) throw new Error("break <path> <line>[,<line>...]");
        const path = resolve(args[0]);
        const lines = args[1].split(",").map((l) => parseInt(l, 10));
        const { body } = await s.setBreakpoints(path, lines);
        print((body.breakpoints ?? []).map((b) => `line ${b.line}: ${b.verified ? "verified" : "pending"}`).join("\n"));
        break;
      }
      case "continue":
      case "c": {
        const r = await s.run(15000);
        print(r.outcome === "stopped" ? `stopped (${r.stop.reason})\n${formatStack(await s.stack())}` : r.outcome);
        break;
      }
      case "step":
      case "s":
      case "si":
      case "so": {
        const kind = cmd === "si" ? "in" : cmd === "so" ? "out" : "over";
        const r = await s.step(kind);
        print(r.outcome === "stopped" ? formatStack(await s.stack()) : r.outcome);
        break;
      }
      case "stack":
        print(formatStack(await s.stack()));
        break;
      case "vars": {
        const frames = await s.stack();
        const fid = args[0] ? parseInt(args[0], 10) : frames[0].frameId;
        print(formatScopes(await s.vars(fid)));
        break;
      }
      case "eval": {
        if (!args.join(" ")) throw new Error("eval <expr>");
        print(await s.eval(args.join(" ")));
        break;
      }
      case "output":
        print(s.output || "(no output yet)");
        break;
      case "status":
        print(JSON.stringify(s.status, null, 2));
        break;
      default:
        print(`unknown command: ${cmd} (break, continue, step/si/so, stack, vars, eval, output, status, quit)`);
    }
  } catch (e) {
    print(`error: ${e.message}`);
  }
}
