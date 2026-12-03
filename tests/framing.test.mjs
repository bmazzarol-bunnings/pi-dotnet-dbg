import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { DapClient, frame } from "../src/dap-client.mjs";

// In-memory fake DAP adapter: echoes responses + emits a stopped event.
function makeAdapter() {
  const adapterToClient = new PassThrough();
  const clientToAdapter = new PassThrough();
  const buf = { cur: Buffer.alloc(0) };
  const responses = [];
  let stoppedSent = false;

  clientToAdapter.on("data", (d) => {
    buf.cur = Buffer.concat([buf.cur, d]);
    for (;;) {
      const he = buf.cur.indexOf("\r\n\r\n");
      if (he === -1) return;
      const len = parseInt(/Content-Length: (\d+)/i.exec(buf.cur.subarray(0, he).toString())[1], 10);
      if (buf.cur.length < he + 4 + len) return;
      const msg = JSON.parse(buf.cur.subarray(he + 4, he + 4 + len).toString());
      buf.cur = buf.cur.subarray(he + 4 + len);
      responses.push(msg);
      if (msg.command === "initialize") {
        adapterToClient.write(frame({ seq: 100, type: "response", request_seq: msg.seq, success: true, command: "initialize", body: {} }));
        adapterToClient.write(frame({ seq: 101, type: "event", event: "initialized", body: {} }));
      } else if (msg.command === "configurationDone") {
        adapterToClient.write(frame({ seq: 102, type: "response", request_seq: msg.seq, success: true, command: "configurationDone", body: {} }));
        if (!stoppedSent) {
          stoppedSent = true;
          adapterToClient.write(frame({ seq: 103, type: "event", event: "stopped", body: { reason: "breakpoint", threadId: 7 } }));
        }
      } else {
        adapterToClient.write(frame({ seq: 100 + msg.seq, type: "response", request_seq: msg.seq, success: true, command: msg.command, body: {} }));
      }
    }
  });

  return { client: new DapClient({ stdin: clientToAdapter, stdout: adapterToClient }), responses };
}

test("framing: request/response round trip", async () => {
  const { client, responses } = makeAdapter();
  const resp = await client.request("initialize", { clientID: "test" }, 2000);
  assert.equal(resp.success, true);
  assert.equal(resp.command, "initialize");
  assert.equal(responses[0].command, "initialize");
  assert.equal(responses[0].type, "request");
  assert.ok(Number.isInteger(responses[0].seq));
});

test("framing: sequential request ids increment", async () => {
  const { client, responses } = makeAdapter();
  await client.request("initialize", {}, 2000);
  const a = await client.request("setBreakpoints", {}, 2000);
  const b = await client.request("configurationDone", {}, 2000);
  assert.equal(a.request_seq + 1, b.request_seq);
  assert.ok(responses[1].seq < responses[2].seq);
});

test("framing: failed response rejects with message", async () => {
  const adapterToClient = new PassThrough();
  const clientToAdapter = new PassThrough();
  clientToAdapter.on("data", (d) => {
    const he = d.indexOf("\r\n\r\n");
    const len = parseInt(/Content-Length: (\d+)/i.exec(d.subarray(0, he).toString())[1], 10);
    const msg = JSON.parse(d.subarray(he + 4, he + 4 + len).toString());
    adapterToClient.write(frame({ seq: 900, type: "response", request_seq: msg.seq, success: false, command: msg.command, message: "boom" }));
  });
  const client = new DapClient({ stdin: clientToAdapter, stdout: adapterToClient });
  await assert.rejects(client.request("launch", {}, 2000), /boom/);
});

test("framing: multiple messages in one chunk", async () => {
  const adapterToClient = new PassThrough();
  const clientToAdapter = new PassThrough();
  let queue = [];
  let flushing = false;
  clientToAdapter.on("data", (d) => {
    const he = d.indexOf("\r\n\r\n");
    const len = parseInt(/Content-Length: (\d+)/i.exec(d.subarray(0, he).toString())[1], 10);
    const msg = JSON.parse(d.subarray(he + 4, he + 4 + len).toString());
    // batch responses so they arrive as one coalesced chunk
    queue.push(frame({ seq: 900 + msg.seq, type: "response", request_seq: msg.seq, success: true, command: msg.command, body: {} }));
    if (!flushing) {
      flushing = true;
      setImmediate(() => {
        adapterToClient.write(Buffer.concat(queue.map((s) => Buffer.from(s))));
        queue = [];
        flushing = false;
      });
    }
  });
  const client = new DapClient({ stdin: clientToAdapter, stdout: adapterToClient });
  const [p1, p2] = [client.request("x"), client.request("y")];
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.command, "x");
  assert.equal(r2.command, "y");
});

test("framing: waitEvent resolves on matching event", async () => {
  const { client } = makeAdapter();
  // subscribe BEFORE triggering: events can arrive synchronously
  const stopP = client.waitEvent("stopped", () => true, 2000);
  client.request("configurationDone", {}, 2000).catch(() => {});
  const body = await stopP;
  assert.equal(body.reason, "breakpoint");
  assert.equal(body.threadId, 7);
});

test("framing: waitEvent times out", async () => {
  const { client } = makeAdapter();
  await assert.rejects(client.waitEvent("terminated", () => true, 300), /timeout/);
});

test("framing: onEvent unsubscribe works", async () => {
  const { client } = makeAdapter();
  let count = 0;
  const unsub = client.onEvent((m) => { if (m.event === "initialized") count++; });
  await client.request("initialize", {}, 2000);
  assert.equal(count, 1);
  unsub();
  client.request("initialize", {}, 2000).catch(() => {});
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(count, 1);
});

test("framing: corrupt frame rejects pending without throwing", async () => {
  const adapterToClient = new PassThrough();
  const clientToAdapter = new PassThrough();
  clientToAdapter.on("data", () => {
    adapterToClient.write("Content-Length: 10\r\n\r\n{not json!");
  });
  const client = new DapClient({ stdin: clientToAdapter, stdout: adapterToClient });
  await assert.rejects(client.request("launch", {}, 2000), /bad JSON|adapter/);
  // subsequent requests fail fast on the fatal state
  await assert.rejects(client.request("continue", {}, 2000), /bad JSON|adapter|timeout/);
});

test("framing: adapter stdout error rejects pending requests", async () => {
  const adapterToClient = new PassThrough();
  const clientToAdapter = new PassThrough();
  const client = new DapClient({ stdin: clientToAdapter, stdout: adapterToClient });
  const p = client.request("launch", {}, 5000);
  p.catch(() => {});
  adapterToClient.destroy(new Error("pipe broke"));
  await assert.rejects(p, /adapter died|pipe broke/);
});
