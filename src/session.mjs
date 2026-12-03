// High-level .NET debug session on top of netcoredbg's DAP interface.
//
// Flow: new DbgSession() -> start() -> launch()/attach() -> setBreakpoints()
//       -> run() [configDone + wait for stop] -> stack()/vars()/eval() -> run() ... -> stop()

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { DapClient } from "./dap-client.mjs";

const DEFAULT_NETCOREDBG = `${process.env.HOME}/bin/netcoredbg/netcoredbg`;
// Cap captured program output so long-running apps can't grow the session
// without bound; keep the most recent characters.
const MAX_OUTPUT = 1024 * 1024;

/** Append a chunk to captured output, trimming to the most recent `max` chars. */
export function appendCapped(existing, chunk, max = MAX_OUTPUT) {
  let out = existing + chunk;
  if (out.length > max) {
    out = `…[truncated]\n` + out.slice(-(max - 4096));
  }
  return out;
}

export class DbgSession {
  /**
   * @param {object} opts
   * @param {string} [opts.netcoredbg] - path to netcoredbg binary
   * @param {string} [opts.cwd] - working directory for the debuggee
   * @param {NodeJS.ProcessEnv} [opts.env] - environment for the debugger process
   */
  constructor(opts = {}) {
    this.netcoredbg = opts.netcoredbg || process.env.NETCOREDBG || DEFAULT_NETCOREDBG;
    this.cwd = opts.cwd || process.cwd();
    this.env = { ...process.env, ...opts.env, DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: "1" };
    this.proc = null;
    this.dap = null;
    this.output = "";
    this.lastThreadId = null;
    this.lastStop = null;
    this.configDone = false;
    this.exited = null;
  }

  #appendOutput(chunk) {
    this.output = appendCapped(this.output, chunk);
  }

  static binaryExists(path) {
    try { return existsSync(path); } catch { return false; }
  }

  async start() {
    if (this.proc) throw new Error("session already started");
    if (!DbgSession.binaryExists(this.netcoredbg)) {
      throw new Error(`netcoredbg not found at ${this.netcoredbg} (set NETCOREDBG or run scripts/install-netcoredbg.mjs)`);
    }
    this.proc = spawn(this.netcoredbg, ["--interpreter=vscode"], { cwd: this.cwd, env: this.env });
    this.dap = new DapClient(this.proc);
    this.proc.stderr?.on("data", (d) => this.#appendOutput(d.toString()));
    this.dap.onEvent((m) => { if (m.event === "output" && m.body?.output) this.#appendOutput(m.body.output); });
    this.proc.on("exit", (code) => { this.exited = code; });

    const initP = this.dap.waitEvent("initialized", () => true, 20000);
    await this.dap.request("initialize", { clientID: "pi-dotnet-dbg", adapterID: "netcoredbg" }, 20000);
    await initP;
    return this;
  }

  /**
   * Start a program under the debugger. Execution does not begin until run()
   * (configurationDone) — set breakpoints in between.
   */
  async launch({ program, args = [], cwd } = {}) {
    if (!this.dap) throw new Error("call start() first");
    const launchP = this.dap.request("launch", {
      name: ".NET", type: "coreclr",
      program, args, cwd: cwd || this.cwd,
    }, 30000);
    await launchP.catch((e) => { this.output += `\n[launch error] ${e.message}\n`; });
    return this;
  }

  async attach(pid) {
    if (!this.dap) throw new Error("call start() first");
    const stopP = this.#armStop();
    const attachP = this.dap.request("attach", { pid }, 30000);
    await attachP.catch((e) => { this.output += `\n[attach error] ${e.message}\n`; });
    // attach pauses; grab the initial stop
    await this.#settleStop(stopP, 8000);
    return this;
  }

  setBreakpoints(path, lines, conditions = []) {
    if (!this.dap) throw new Error("call start() first");
    const bps = lines.map((line, i) => (conditions[i] ? { line, condition: conditions[i] } : { line }));
    return this.dap.request("setBreakpoints", { source: { path }, breakpoints: bps });
  }

  /**
   * First call: configurationDone (execution starts). Later calls: continue.
   * Waits for the next stop / termination / timeout.
   * @returns {Promise<{outcome: string, stop?: object}>}
   */
  async run(timeoutMs = 15000) {
    if (!this.dap) throw new Error("call start() first");
    // Arm the stop waiter BEFORE the command: a fast adapter can deliver the
    // response and the stopped event in the same chunk.
    const stopP = this.#armStop();
    if (!this.configDone) {
      this.configDone = true;
      await this.dap.request("configurationDone");
    } else if (this.lastThreadId) {
      this.dap.request("continue", { threadId: this.lastThreadId }).catch(() => {});
    }
    const outcome = await this.#settleStop(stopP, timeoutMs);
    return { outcome, stop: this.lastStop };
  }

  step(kind, timeoutMs = 15000) {
    if (!this.lastThreadId) throw new Error("not stopped — run() first");
    const stopP = this.#armStop();
    const cmd = kind === "over" ? "next" : kind === "in" ? "stepIn" : "stepOut";
    this.dap.request(cmd, { threadId: this.lastThreadId }).catch(() => {});
    return this.#settleStop(stopP, timeoutMs).then((outcome) => ({ outcome, stop: this.lastStop }));
  }

  async stack(threadId = this.lastThreadId, levels = 12) {
    if (!threadId) throw new Error("not stopped");
    const { body } = await this.dap.request("stackTrace", { threadId, startFrame: 0, levels });
    return body.stackFrames.map((f, i) => ({
      index: i,
      frameId: DbgSession.frameIdOf(f),
      name: f.name,
      file: f.source?.name?.split("/").pop() ?? "?",
      line: f.line,
      raw: f,
    }));
  }

  async vars(frameId) {
    const { body: scopes } = await this.dap.request("scopes", { frameId });
    const out = [];
    for (const s of scopes.scopes ?? []) {
      out.push({ scope: s.name, variables: [] });
      if (s.variablesReference) {
        try {
          const { body } = await this.dap.request("variables", { variablesReference: s.variablesReference });
          out[out.length - 1].variables = (body.variables ?? []).slice(0, 40)
            .map((v) => `${v.name} = ${v.value}${v.type ? ` : ${v.type}` : ""}`);
        } catch (e) {
          out[out.length - 1].variables = [`(error: ${e.message})`];
        }
      }
    }
    return out;
  }

  async eval(expression, frameId) {
    if (!this.lastThreadId) throw new Error("not stopped — run() first");
    const st = await this.stack();
    const fid = frameId ?? st[0].frameId;
    const { body } = await this.dap.request("evaluate", { expression, frameId: fid, context: "repl" });
    return `${expression} = ${body.result}${body.type ? ` : ${body.type}` : ""}`;
  }

  get status() {
    return {
      started: !!this.proc,
      pid: this.proc?.pid ?? null,
      running: !!this.proc && !this.lastStop && this.exited === null,
      stopped: this.lastStop ? { reason: this.lastStop.reason, threadId: this.lastStop.threadId } : null,
      exited: this.exited,
    };
  }

  async stop() {
    // Ask the adapter to end the debuggee first; SIGKILL is the fallback when
    // it doesn't comply (killing netcoredbg alone would leave the app running).
    try {
      await this.dap?.request("disconnect", { terminateDebuggee: true }, 3000).catch(() => {});
    } catch {}
    try {
      if (this.proc && this.exited === null) this.proc.kill("SIGKILL");
    } catch {}
    this.proc = null;
    this.dap = null;
    this.lastStop = null;
    this.lastThreadId = null;
    this.configDone = false;
  }

  // netcoredbg 3.x frames use `id`; DAP standard uses `frameId`
  static frameIdOf(frame) {
    return frame.id ?? frame.frameId;
  }

  // Subscribe a one-shot handler that resolves when the next "stopped" event
  // arrives. Must be armed before sending the command that may cause the stop.
  #armStop() {
    if (!this.dap) throw new Error("session not started");
    let unsub;
    const promise = new Promise((resolve) => {
      unsub = this.dap.onEvent((m) => {
        if (m.event === "stopped") {
          unsub();
          this.lastStop = m.body;
          this.lastThreadId = m.body.threadId;
          resolve("stopped");
        }
      });
    });
    // Always detach: a stop that never arrives (timeout/terminate) must not
    // leave a stale handler that re-fires on a later stop.
    promise.finally(unsub);
    return promise;
  }

  async #settleStop(stopP, timeoutMs) {
    let endUnsub;
    const endP = new Promise((resolve) => {
      endUnsub = this.dap.onEvent((m) => {
        if (m.event === "terminated") {
          endUnsub();
          this.lastStop = null;
          resolve("terminated");
        }
      });
    });
    let timer;
    const timerP = new Promise((resolve) => {
      timer = setTimeout(() => resolve("running"), timeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([stopP, endP, timerP]);
    } finally {
      clearTimeout(timer);
      endUnsub();
    }
  }
}
