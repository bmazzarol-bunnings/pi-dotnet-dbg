// Pi extension: headless .NET debugging via netcoredbg (DAP).
//
// Typical agent flow:
//   dbg_launch (program ./App or 'dotnet' + args=['App.dll'])
//   dbg_break (source path, lines)
//   dbg_run          -> waits for stop, returns stack
//   dbg_stack / dbg_vars / dbg_eval  -> inspect
//   dbg_run / dbg_step -> move on
//   dbg_output / dbg_status -> diagnostics
//   dbg_stop
//
// Multiple concurrent sessions supported via the `session` parameter.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { DbgSession } from "../src/session.mjs";

const sessions = new Map<string, DbgSession>();
const SessionParam = Type.Optional(
  Type.String({ description: "Session name (default 'main'). Lets you debug more than one app at a time." }),
);
const get = (name?: string): DbgSession => sessions.get(name || "main");
const need = (name?: string): DbgSession => {
  const s = get(name);
  if (!s) throw new Error(`no session '${name || "main"}' — call dbg_launch or dbg_attach first`);
  return s;
};
const text = (s: string) => ({ content: [{ type: "text" as const, text: s }], details: {} });

const fmtStack = (frames: Awaited<ReturnType<DbgSession["stack"]>>) =>
  frames.map((f) => `#${f.index} ${f.name}  ${f.file}:${f.line}  [frame=${f.frameId}]`).join("\n");

export default function (pi: ExtensionAPI) {
  pi.on("session_shutdown", async () => {
    for (const s of sessions.values()) await s.stop();
    sessions.clear();
  });

  pi.registerTool({
    name: "dbg_launch",
    label: "Debug Launch",
    description: "Start a .NET program under netcoredbg. Execution does NOT begin — set breakpoints with dbg_break, then dbg_run.",
    parameters: Type.Object({
      program: Type.String({ description: "Executable: apphost path, or 'dotnet' with args=['path/App.dll']" }),
      args: Type.Optional(Type.Array(Type.String())),
      cwd: Type.Optional(Type.String()),
      session: SessionParam,
    }),
    async execute(_id, p: Static<{ program: string; args?: string[]; cwd?: string; session?: string }>) {
      try {
        const name = p.session || "main";
        if (sessions.has(name)) throw new Error(`session '${name}' exists — dbg_stop it first`);
        const s = new DbgSession({ cwd: p.cwd });
        sessions.set(name, s);
        await s.start();
        await s.launch({ program: p.program, args: p.args, cwd: p.cwd });
        return text(`Session '${name}' launched (pid ${s.proc?.pid}), not yet running.\nNext: dbg_break, then dbg_run.`);
      } catch (e: any) { return text(`launch failed: ${e.message}`); }
    },
  });

  pi.registerTool({
    name: "dbg_attach",
    label: "Debug Attach",
    description: "Attach netcoredbg to a running .NET process by PID. Pauses it for inspection.",
    parameters: Type.Object({
      pid: Type.Integer({ description: "PID of the running .NET process" }),
      session: SessionParam,
    }),
    async execute(_id, p: { pid: number; session?: string }) {
      try {
        const name = p.session || "main";
        if (sessions.has(name)) throw new Error(`session '${name}' exists — dbg_stop it first`);
        const s = new DbgSession();
        sessions.set(name, s);
        await s.start();
        await s.attach(p.pid);
        if (s.lastThreadId) {
          return text(`Session '${name}' attached to ${p.pid}, paused.\n${fmtStack(await s.stack())}`);
        }
        return text(`Session '${name}' attached to ${p.pid}. Set breakpoints (dbg_break) and dbg_run.`);
      } catch (e: any) { return text(`attach failed: ${e.message}`); }
    },
  });

  pi.registerTool({
    name: "dbg_break",
    label: "Breakpoint",
    description: "Set source breakpoint(s): absolute file path + line numbers (optional per-line condition).",
    parameters: Type.Object({
      path: Type.String({ description: "Absolute path to source file" }),
      lines: Type.Array(Type.Integer(), { description: "Line numbers" }),
      conditions: Type.Optional(Type.Array(Type.String())),
      session: SessionParam,
    }),
    async execute(_id, p: { path: string; lines: number[]; conditions?: string[]; session?: string }) {
      try {
        const { body } = await need(p.session).setBreakpoints(p.path, p.lines, p.conditions);
        return text((body.breakpoints ?? []).map((b: any) => `line ${b.line}: ${b.verified ? "verified" : b.message ?? "pending"}`).join("\n"));
      } catch (e: any) { return text(`break failed: ${e.message}`); }
    },
  });

  pi.registerTool({
    name: "dbg_run",
    label: "Debug Run",
    description: "Start execution (first call) or continue (after a stop). Waits for the next breakpoint/exception/termination and returns the stack.",
    parameters: Type.Object({ session: SessionParam }),
    async execute(_id, p: { session?: string }) {
      try {
        const r = await need(p.session).run(20000);
        if (r.outcome === "stopped") {
          const s = need(p.session);
          return text(`Stopped (${r.stop?.reason}).\n${fmtStack(await s.stack())}`);
        }
        const s = need(p.session);
        return text(`${r.outcome}.\nOutput so far:\n${s.output.slice(-2000) || "(none)"}`);
      } catch (e: any) { return text(`run failed: ${e.message}`); }
    },
  });

  pi.registerTool({
    name: "dbg_step",
    label: "Debug Step",
    description: "Step over/into/out one instruction. Must be stopped.",
    parameters: Type.Object({
      kind: Type.Union([Type.Literal("over"), Type.Literal("in"), Type.Literal("out")]),
      session: SessionParam,
    }),
    async execute(_id, p: { kind: "over" | "in" | "out"; session?: string }) {
      try {
        const r = await need(p.session).step(p.kind);
        if (r.outcome === "stopped") {
          const s = need(p.session);
          return text(`Stopped.\n${fmtStack(await s.stack())}`);
        }
        return text(r.outcome);
      } catch (e: any) { return text(`step failed: ${e.message}`); }
    },
  });

  pi.registerTool({
    name: "dbg_stack",
    label: "Debug Stack",
    description: "Call stack of the stopped thread, with frame IDs for dbg_vars/dbg_eval.",
    parameters: Type.Object({ session: SessionParam }),
    async execute(_id, p: { session?: string }) {
      try { return text(fmtStack(await need(p.session).stack())); } catch (e: any) { return text(e.message); }
    },
  });

  pi.registerTool({
    name: "dbg_vars",
    label: "Debug Vars",
    description: "Locals/arguments at a stack frame (frame ID from dbg_stack). Defaults to top frame.",
    parameters: Type.Object({
      frame: Type.Optional(Type.Integer({ description: "Frame ID from dbg_stack" })),
      session: SessionParam,
    }),
    async execute(_id, p: { frame?: number; session?: string }) {
      try {
        const s = need(p.session);
        const frames = await s.stack();
        const fid = p.frame ?? frames[0].frameId;
        const scopes = await s.vars(fid);
        return text(scopes.map((sc) => `-- ${sc.scope} --\n${sc.variables.join("\n") || "(none)"}`).join("\n"));
      } catch (e: any) { return text(e.message); }
    },
  });

  pi.registerTool({
    name: "dbg_eval",
    label: "Debug Eval",
    description: "Evaluate a C# expression in a frame (defaults to top frame).",
    parameters: Type.Object({
      expression: Type.String(),
      frame: Type.Optional(Type.Integer()),
      session: SessionParam,
    }),
    async execute(_id, p: { expression: string; frame?: number; session?: string }) {
      try { return text(await need(p.session).eval(p.expression, p.frame)); } catch (e: any) { return text(`eval failed: ${e.message}`); }
    },
  });

  pi.registerTool({
    name: "dbg_output",
    label: "Debug Output",
    description: "Program stdout/stderr captured so far.",
    parameters: Type.Object({ session: SessionParam }),
    async execute(_id, p: { session?: string }) {
      const s = get(p.session);
      return text(s?.output || "(no output yet)");
    },
  });

  pi.registerTool({
    name: "dbg_status",
    label: "Debug Status",
    description: "Debug session state.",
    parameters: Type.Object({ session: SessionParam }),
    async execute(_id, p: { session?: string }) {
      const s = get(p.session);
      return text(s ? JSON.stringify(s.status, null, 2) : `no session '${p.session || "main"}'`);
    },
  });

  pi.registerTool({
    name: "dbg_stop",
    label: "Debug Stop",
    description: "End a debug session and kill the debugged process.",
    parameters: Type.Object({ session: SessionParam }),
    async execute(_id, p: { session?: string }) {
      const name = p.session || "main";
      const s = sessions.get(name);
      if (!s) return text(`no session '${name}'`);
      await s.stop();
      sessions.delete(name);
      return text(`session '${name}' ended`);
    },
  });
}
