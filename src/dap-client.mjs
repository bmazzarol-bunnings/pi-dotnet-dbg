// Minimal DAP (Debug Adapter Protocol) client over stdio with Content-Length framing.
// Works with netcoredbg (--interpreter=vscode), dotnet-debug, or any DAP adapter.

export class DapClient {
  /**
   * @param {object} io - { stdin: Writable, stdout: Readable } (a child process or PassThrough pair)
   */
  constructor(io) {
    this.io = io;
    this.seq = 1;
    this.pending = new Map();
    this.handlers = [];
    this.buffer = Buffer.alloc(0);
    this.fatal = null; // set once the stream becomes unusable
    if (io.stdout) io.stdout.on("data", (d) => this.onData(d));
    io.stdin.on("error", () => this.#fatal(new Error("adapter stdin closed")));
    io.stdout?.on("error", (e) => this.#fatal(e));
  }

  // Stream-level failure: reject every waiter and stop processing.
  #fatal(error) {
    if (this.fatal) return;
    this.fatal = error;
    for (const [seq, p] of [...this.pending]) {
      this.pending.delete(seq);
      p.reject(new Error(`adapter died: ${error.message}`));
    }
    this.handlers = [];
  }

  onData(data) {
    if (this.fatal) return;
    this.buffer = Buffer.concat([this.buffer, data]);
    for (;;) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      const m = /Content-Length: (\d+)/i.exec(this.buffer.subarray(0, headerEnd).toString());
      if (!m) {
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }
      const len = parseInt(m[1], 10);
      if (this.buffer.length < headerEnd + 4 + len) return;
      let body;
      try {
        body = JSON.parse(this.buffer.subarray(headerEnd + 4, headerEnd + 4 + len).toString());
      } catch (e) {
        this.#fatal(new Error(`DAP: bad JSON: ${e.message}`));
        return;
      }
      this.buffer = this.buffer.subarray(headerEnd + 4 + len);
      this.dispatch(body);
    }
  }

  dispatch(msg) {
    if (msg.type === "response") {
      const p = this.pending.get(msg.request_seq);
      if (!p) return;
      this.pending.delete(msg.request_seq);
      if (msg.success) p.resolve(msg);
      else p.reject(new Error(msg.message || `DAP ${msg.command} failed`));
    } else if (msg.type === "event") {
      for (const h of [...this.handlers]) h(msg);
    }
  }

  /** Send a DAP request and await its response. */
  request(command, args = {}, timeoutMs = 15000) {
    if (this.fatal) return Promise.reject(this.fatal);
    const seq = this.seq++;
    // Register pending BEFORE writing: fast in-process adapters can answer
    // synchronously, so the response handler must already find the waiter.
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(seq);
        reject(new Error(`timeout: ${command}`));
      }, timeoutMs);
      t.unref?.(); // a slow adapter must not keep the host process alive
      this.pending.set(seq, {
        resolve: (m) => { clearTimeout(t); resolve(m); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
      const payload = JSON.stringify({ seq, type: "request", command, arguments: args });
      this.io.stdin.write(`Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`);
    });
  }

  /** Subscribe to DAP events. Returns an unsubscribe function. */
  onEvent(fn) {
    this.handlers.push(fn);
    return () => { this.handlers = this.handlers.filter((x) => x !== fn); };
  }

  /** Await the next DAP event with the given name. */
  waitEvent(event, pred = () => true, timeoutMs = 20000) {
    if (this.fatal) return Promise.reject(this.fatal);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { unsub(); reject(new Error(`timeout waiting for ${event}`)); }, timeoutMs);
      t.unref?.();
      const h = (msg) => {
        if (msg.event === event && pred(msg.body)) {
          clearTimeout(t);
          unsub();
          resolve(msg.body);
        }
      };
      const unsub = this.onEvent(h);
    });
  }
}

/** Frame a DAP message for writing to an adapter stdin. */
export function frame(msg) {
  const payload = JSON.stringify(msg);
  return `Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`;
}
