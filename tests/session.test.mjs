import { test } from "node:test";
import assert from "node:assert/strict";
import { appendCapped } from "../src/session.mjs";

test("session: appendCapped appends while under the cap", () => {
  assert.equal(appendCapped("ab", "cd", 100), "abcd");
});

test("session: appendCapped trims old output, keeps the tail", () => {
  let out = "";
  for (let i = 0; i < 2000; i++) out = appendCapped(out, "x".repeat(1000), 60000);
  assert.ok(out.length <= 60000, "stays within the cap");
  assert.ok(out.includes("truncated"));
  assert.ok(out.endsWith("x".repeat(1000)), "most recent chunk must survive");
});
