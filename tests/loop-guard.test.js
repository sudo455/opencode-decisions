import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeToolArgs,
  fingerprint,
  similarity,
  recordCall,
  attachOutcome,
  outputHash,
  detectLoop,
  loopWarning,
} from "../plugins/opencode-decisions/lib/loop-guard.js";

const call = (tool, args) => ({
  tool,
  fingerprint: fingerprint(tool, args),
  text: JSON.stringify(args ?? ""),
});

test("normalizeToolArgs sorts keys and strips volatile fields", () => {
  assert.equal(
    normalizeToolArgs({ b: 1, a: 2, timestamp: 123 }),
    normalizeToolArgs({ a: 2, b: 1, timestamp: 999 }),
  );
  assert.equal(normalizeToolArgs({ a: { d: 4, c: 3 } }), '{"a":{"c":3,"d":4}}');
  assert.equal(normalizeToolArgs(null), "");
  assert.equal(normalizeToolArgs("x"), "x");
});

test("fingerprint is stable across key order and differs across args", () => {
  assert.equal(fingerprint("shell", { cmd: "ls", cwd: "/" }), fingerprint("shell", { cwd: "/", cmd: "ls" }));
  assert.notEqual(fingerprint("shell", { cmd: "ls" }), fingerprint("shell", { cmd: "pwd" }));
  assert.notEqual(fingerprint("shell", { cmd: "ls" }), fingerprint("read", { cmd: "ls" }));
});

test("similarity compares token sets", () => {
  assert.equal(similarity("npm test --watch", "npm test --watch"), 1);
  assert.equal(similarity("npm test", "docker build"), 0);
  const partial = similarity("file src/a.js line 10", "file src/a.js line 12");
  assert.ok(partial > 0.5 && partial < 1);
});

test("recordCall appends and caps at the window size", () => {
  let history = [];
  for (let i = 0; i < 5; i += 1) {
    history = recordCall(history, call("shell", { i }), { window: 3 });
  }
  assert.equal(history.length, 3);
  assert.equal(history[2].tool, "shell");
});

test("attachOutcome fills the last matching pending entry only", () => {
  const fp = fingerprint("shell", { cmd: "ls" });
  let history = recordCall([], { tool: "shell", fingerprint: fp, text: "{}" });
  history = recordCall(history, { tool: "shell", fingerprint: fp, text: "{}" });
  history = attachOutcome(history, { fingerprint: fp, outcome: "ok", outputHash: "h1" });
  assert.equal(history[0].outcome, undefined);
  assert.equal(history[1].outcome, "ok");
  assert.equal(history[1].outputHash, "h1");
});

const completed = (tool, args, outcome, hash) => ({
  ...call(tool, args),
  outcome,
  outputHash: hash,
});

test("three identical successful calls with the same output are a loop", () => {
  const history = [
    completed("shell", { cmd: "ls" }, "ok", "h"),
    completed("shell", { cmd: "ls" }, "ok", "h"),
    completed("shell", { cmd: "ls" }, "ok", "h"),
  ];
  const result = detectLoop(history);
  assert.equal(result.looped, true);
  assert.equal(result.kind, "repeat");
  assert.equal(result.count, 3);
});

test("repeats with different output are not a loop", () => {
  const history = [
    completed("shell", { cmd: "npm test" }, "ok", "h1"),
    completed("shell", { cmd: "npm test" }, "ok", "h2"),
    completed("shell", { cmd: "npm test" }, "ok", "h3"),
  ];
  assert.equal(detectLoop(history).looped, false);
});

test("an intervening edit resets the run (test reruns stay allowed)", () => {
  const history = [
    completed("shell", { cmd: "npm test" }, "ok", "h"),
    completed("shell", { cmd: "npm test" }, "ok", "h"),
    completed("edit", { file: "a.js" }, "ok", "e"),
    completed("shell", { cmd: "npm test" }, "ok", "h"),
    completed("shell", { cmd: "npm test" }, "ok", "h"),
  ];
  assert.equal(detectLoop(history).looped, false);
});

test("failed retries are allowed up to maxRetries, then flagged", () => {
  const fail = () => completed("shell", { cmd: "broken" }, "error", "err");
  assert.equal(detectLoop([fail(), fail()]).looped, false);
  const result = detectLoop([fail(), fail(), fail()]);
  assert.equal(result.looped, true);
  assert.equal(result.kind, "retry");
});

test("a retry after failure followed by success is not a loop", () => {
  const history = [
    completed("shell", { cmd: "curl x" }, "error", "e1"),
    completed("shell", { cmd: "curl x" }, "error", "e1"),
    completed("shell", { cmd: "curl x" }, "ok", "h1"),
  ];
  assert.equal(detectLoop(history).looped, false);
});

test("alternating A,B,A,B is flagged", () => {
  const history = [
    completed("read", { file: "a" }, "ok", "1"),
    completed("shell", { cmd: "check" }, "ok", "2"),
    completed("read", { file: "a" }, "ok", "3"),
    completed("shell", { cmd: "check" }, "ok", "4"),
  ];
  const result = detectLoop(history);
  assert.equal(result.looped, true);
  assert.equal(result.kind, "alternate");
});

test("compress storm is flagged", () => {
  const history = [
    completed("compress", { from: 1, to: 5 }, "ok", "c1"),
    completed("compress", { from: 6, to: 9 }, "ok", "c2"),
    completed("compress", { from: 10, to: 12 }, "ok", "c3"),
  ];
  const result = detectLoop(history);
  assert.equal(result.looped, true);
  assert.equal(result.kind, "compress");
});

test("a single compress is not a loop", () => {
  const history = [completed("compress", { from: 1, to: 5 }, "ok", "c1")];
  assert.equal(detectLoop(history).looped, false);
});

test("pending entries without outcome are ignored", () => {
  const history = [
    completed("shell", { cmd: "ls" }, "ok", "h"),
    completed("shell", { cmd: "ls" }, "ok", "h"),
    call("shell", { cmd: "ls" }),
  ];
  assert.equal(detectLoop(history).looped, false);
});

test("loopWarning describes each loop kind", () => {
  assert.match(loopWarning({ looped: true, kind: "repeat", tool: "shell", count: 3 }), /repeated 3 times/);
  assert.match(loopWarning({ looped: true, kind: "retry", tool: "shell", count: 3 }), /failed 3 times/);
  assert.match(loopWarning({ looped: true, kind: "alternate", tool: "read" }), /alternating/);
  assert.match(loopWarning({ looped: true, kind: "compress" }), /compression repeated/);
  assert.equal(loopWarning({ looped: false }), null);
});

test("outputHash is stable for equal output and differs otherwise", () => {
  assert.equal(outputHash("same"), outputHash("same"));
  assert.notEqual(outputHash("a"), outputHash("b"));
  assert.equal(outputHash({ b: 1, a: 2 }), outputHash({ a: 2, b: 1 }));
});
