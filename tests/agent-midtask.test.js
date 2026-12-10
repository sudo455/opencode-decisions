import test from "node:test";
import assert from "node:assert/strict";
import { applyDecision, shouldReclassify } from "../plugins/opencode-decisions/lib/agent-midtask.js";

const LIVE = [
  { id: "build" },
  { id: "plan" },
  { id: "researcher" },
  { id: "security-auditor" },
];

test("shouldReclassify: non-trigger below period does not fire", () => {
  const r = shouldReclassify({ toolCount: 0 }, { tool: "read" }, { triggerTools: ["shell"], every: 3 });
  assert.equal(r.should, false);
  assert.deepEqual(r.state, { toolCount: 1 });
});

test("shouldReclassify: period hit triggers regardless of tool", () => {
  const r = shouldReclassify({ toolCount: 4 }, { tool: "read" }, { triggerTools: ["shell"], every: 5 });
  assert.equal(r.should, true);
  assert.deepEqual(r.state, { toolCount: 0 });
});

test("shouldReclassify: trigger tool fires even when period not hit", () => {
  const r = shouldReclassify({ toolCount: 1 }, { tool: "shell" }, { triggerTools: ["shell"], every: 10 });
  assert.equal(r.should, true);
  assert.deepEqual(r.state, { toolCount: 0 });
});

test("shouldReclassify: skips own decision tools (counter still advances)", () => {
  const r = shouldReclassify({ toolCount: 4 }, { tool: "decisions.switch_agent" }, { triggerTools: ["shell"], every: 5 });
  assert.equal(r.should, false);
  assert.deepEqual(r.state, { toolCount: 5 }); // counted toward period but did not trigger
});

test("shouldReclassify: missing event/tool handled safely", () => {
  const r = shouldReclassify({ toolCount: 2 }, null, { triggerTools: ["shell"], every: 5 });
  assert.equal(r.should, false);
  assert.deepEqual(r.state, { toolCount: 2 });
});

test("shouldReclassify: defaults when state is undefined", () => {
  const r = shouldReclassify(undefined, { tool: "shell" }, { triggerTools: ["shell"], every: 5 });
  assert.equal(r.should, true);
  assert.deepEqual(r.state, { toolCount: 0 });
});

test("applyDecision: keep choice → keep action", () => {
  const r = applyDecision({ choice: "keep", confidence: 1 }, "build", LIVE, { minConfidence: 0.65 });
  assert.equal(r.action, "keep");
});

test("applyDecision: undefined answer → keep", () => {
  const r = applyDecision(undefined, "build", LIVE, { minConfidence: 0.65 });
  assert.equal(r.action, "keep");
});

test("applyDecision: same agent → same", () => {
  const r = applyDecision({ choice: "build", confidence: 0.9 }, "build", LIVE, { minConfidence: 0.65 });
  assert.equal(r.action, "same");
});

test("applyDecision: different agent with high confidence → switch", () => {
  const r = applyDecision({ choice: "plan", confidence: 0.8 }, "build", LIVE, { minConfidence: 0.65 });
  assert.equal(r.action, "switch");
  assert.equal(r.agent, "plan");
  assert.equal(r.confidence, 0.8);
});

test("applyDecision: different agent with low confidence → low-confidence", () => {
  const r = applyDecision({ choice: "plan", confidence: 0.4 }, "build", LIVE, { minConfidence: 0.65 });
  assert.equal(r.action, "low-confidence");
  assert.equal(r.agent, "plan");
  assert.equal(r.confidence, 0.4);
  assert.equal(r.threshold, 0.65);
});

test("applyDecision: unknown agent id → invalid", () => {
  const r = applyDecision({ choice: "does-not-exist", confidence: 0.9 }, "build", LIVE, { minConfidence: 0.65 });
  assert.equal(r.action, "invalid");
});

test("applyDecision: missing confidence defaults to 1 (switch)", () => {
  const r = applyDecision({ choice: "plan" }, "build", LIVE, { minConfidence: 0.65 });
  assert.equal(r.action, "switch");
});

test("applyDecision: empty liveAgents → invalid", () => {
  const r = applyDecision({ choice: "plan", confidence: 0.9 }, "build", [], { minConfidence: 0.65 });
  assert.equal(r.action, "invalid");
});

test("applyDecision: liveAgents is not an array → invalid", () => {
  const r = applyDecision({ choice: "plan", confidence: 0.9 }, "build", null, { minConfidence: 0.65 });
  assert.equal(r.action, "invalid");
});
