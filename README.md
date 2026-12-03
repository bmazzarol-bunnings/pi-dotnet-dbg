# pi-dotnet-dbg

Headless .NET debugging for coding agents. Wraps [netcoredbg](https://github.com/Samsung/netcoredbg) (via the Debug Adapter Protocol) as:

- **pi extension** — `dbg_*` tools an agent uses to launch/attach, break, step, inspect, and eval C# with no IDE
- **CLI** — interactive human debugger in your terminal
- **plain JS library** — `DapClient` (DAP framing) and `DbgSession` (session state machine), reusable for MCP servers, other agents, or your own tooling

```
agent decides where to break + what to inspect (reads your source with its own tools)
        |
        v
  dbg_launch -> dbg_break -> dbg_run -> dbg_stack / dbg_vars / dbg_eval -> ...
        |
        v
  netcoredbg (DAP over stdio) -> CoreCLR
```

## Install

```bash
git clone https://github.com/bmazzarol-bunnings/pi-dotnet-dbg
cd pi-dotnet-dbg
node scripts/install-netcoredbg.mjs   # downloads netcoredbg into ./vendor/
export NETCOREDBG="$PWD/vendor/netcoredbg"
```

As a pi package: `pi install git:github.com/bmazzarol-bunnings/pi-dotnet-dbg`
(the `pi.extensions` field in package.json auto-registers the extension).

Requirements: Node 18+, netcoredbg (auto-installed), .NET runtime for the app you debug.

## Pi extension tools

| tool | what it does |
|---|---|
| `dbg_launch` | start a program under netcoredbg (does not begin execution) |
| `dbg_attach` | attach to a running .NET process by PID |
| `dbg_break` | source breakpoints (path + lines, optional conditions) |
| `dbg_run` | start (configDone) / continue; waits for next stop, returns stack |
| `dbg_step` | step over / into / out |
| `dbg_stack` | call stack with frame IDs |
| `dbg_vars` | locals/args at a frame |
| `dbg_eval` | evaluate a C# expression in a frame |
| `dbg_output` | captured stdout/stderr |
| `dbg_status` | session state |
| `dbg_stop` | end session, kill debuggee |

All tools take an optional `session` name for concurrent debug sessions.

Agent flow:

```
dbg_launch { program: "./publish/MyApp" }
dbg_break  { path: "/abs/src/Program.cs", lines: [42] }
dbg_run                          # -> stopped, stack
dbg_vars / dbg_eval { expression: "x + y" }
dbg_run                          # -> continue
dbg_stop
```

## CLI

```bash
node cli/dbg.mjs launch ./publish/MyApp
dbg> break /abs/src/Program.cs 42
dbg> continue
dbg> stack
dbg> vars
dbg> eval o.Qty * o.UnitPrice
dbg> step
dbg> quit
```

## Library

```js
import { DbgSession } from "pi-dotnet-dbg";
import { DapClient, frame } from "pi-dotnet-dbg/dap";

const s = new DbgSession({ netcoredbg: process.env.NETCOREDBG });
await s.start();
await s.launch({ program: "./publish/MyApp" });
await s.setBreakpoints("/abs/Program.cs", [42]);
const { outcome } = await s.run();
if (outcome === "stopped") {
  const frames = await s.stack();
  console.log(await s.eval("o.Qty * o.UnitPrice"));
}
await s.stop();
```

`DapClient` is adapter-agnostic — point it at any DAP adapter (dotnet-debug, vsdbg, others).

## Notes & gotchas

- **netcoredbg 3.x**: DAP mode is `--interpreter=vscode`. Stack frames use `id`, not the DAP-standard `frameId` (handled for you). Execution starts at `configurationDone`, not at `launch`.
- **ICU**: netcoredbg's managed symbol reader needs either libicu or invariant globalization. `DbgSession` sets `DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1` automatically; add `<InvariantGlobalization>true</InvariantGlobalization>` to apps that hit ICU errors at startup on minimal hosts.
- **Runtime resolution**: on multi-SDK hosts (nix, some distros) framework-dependent apps launched under the debugger can dlopen a broken/older runtime from another install and die with `dlopen() error: GLIBC_X not found`. Self-contained publish (`dotnet publish -r linux-x64 --self-contained`) sidesteps it entirely.
- **netcoredbg outlives the debuggee** — wait for the `terminated` event before disconnecting.

## Tests

```bash
npm run test:framing   # unit: DAP framing against an in-memory fake adapter (always runs)
npm run test:smoke     # integration: real netcoredbg + real app (skips if tools missing)
npm run test           # both
```

CI (`.github/workflows/ci.yml`):
- **unit** — every push/PR
- **smoke** — installs dotnet 8 + netcoredbg, builds the sample, runs the scripted breakpoint→eval→continue scenario
- **e2e** — full agent loop: `pi -p` with the extension, agent must find and fix the planted bug (verified by grep). Manual dispatch only (needs an `ANTHROPIC_API_KEY` repo secret).

## Sample

`examples/buggy/` — .NET 8 console app with a planted bug (`CalculateLine` divides instead of multiplies). Build: `npm run build:sample`.

## Roadmap

- exception breakpoints + `noBreak`
- multi-session hardening, session persistence across pi restarts
- k8s/ssh/docker transport (pipe program wrapper)
- `dotnet-dump` post-mortem fallback (no live process)
- MCP server frontend (same `DbgSession`, different wire)
- Windows/macOS smoke in CI
