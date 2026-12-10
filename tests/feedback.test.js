import test from "node:test";
import assert from "node:assert/strict";
import { makeStorage } from "./helpers.js";
import {
  alreadyRecorded,
  markRecorded,
  extractOutcome,
  extractFinalState,
  buildOutcomeEntry,
  shouldFlagFailure,
  buildFailureEntry,
  recordOutcome,
} from "../plugins/opencode-decisions/lib/feedback.js";

test("alreadyRecorded returns false for missing key, true after markRecorded", async () => {
  const storage = makeStorage();
  assert.equal(await alreadyRecorded(storage, "s1"), false);
  await markRecorded(storage, "s1");
  assert.equal(await alreadyRecorded(storage, "s1"), true);
});

test("extractOutcome handles {data: {outcome}} and {outcome} shapes", () => {
  assert.equal(extractOutcome({ data: { outcome: "succeeded" } }), "succeeded");
  assert.equal(extractOutcome({ outcome: "failed" }), "failed");
  assert.equal(extractOutcome({ data: {} }), undefined);
  assert.equal(extractOutcome(null), undefined);
});

test("extractFinalState extracts model and agent from both shapes", () => {
  const r1 = extractFinalState({ data: { model: "m1", agent: "a1" } });
  assert.deepEqual(r1, { model: "m1", agent: "a1" });
  const r2 = extractFinalState({ model: "m2", agent: "a2" });
  assert.deepEqual(r2, { model: "m2", agent: "a2" });
  const r3 = extractFinalState(null);
  assert.deepEqual(r3, { model: undefined, agent: undefined });
});

test("buildOutcomeEntry constructs the ledger entry with correct counts", () => {
  const entry = buildOutcomeEntry({
    sessionID: "s1",
    outcome: "succeeded",
    modelSwitches: [{}, {}, {}],
    agentSwitches: [{}],
    finalModel: "opencode-go/gemini-4-argon",
    finalAgent: "build",
  });
  assert.equal(entry.kind, "routing-outcome");
  assert.equal(entry.sessionID, "s1");
  assert.equal(entry.outcome, "succeeded");
  assert.equal(entry.modelSwitches, 3);
  assert.equal(entry.agentSwitches, 1);
  assert.equal(entry.finalModel, "opencode-go/gemini-4-argon");
  assert.equal(entry.finalAgent, "build");
  assert.ok(entry.at);
});

test("buildOutcomeEntry handles null/undefined arrays as 0 counts", () => {
  const entry = buildOutcomeEntry({
    sessionID: "s2",
    outcome: "failed",
    modelSwitches: null,
    agentSwitches: undefined,
    finalModel: null,
    finalAgent: null,
  });
  assert.equal(entry.modelSwitches, 0);
  assert.equal(entry.agentSwitches, 0);
});

test("shouldFlagFailure returns true only for failed + switches", () => {
  assert.equal(shouldFlagFailure("succeeded", [{}], [{}]), false);
  assert.equal(shouldFlagFailure("failed", [], []), false);
  assert.equal(shouldFlagFailure("failed", null, null), false);
  assert.equal(shouldFlagFailure("failed", [{}], []), true);
  assert.equal(shouldFlagFailure("failed", [], [{}]), true);
  assert.equal(shouldFlagFailure("failed", [{}], [{}]), true);
});

test("buildFailureEntry constructs the audit entry", () => {
  const entry = buildFailureEntry({
    sessionID: "s3",
    outcome: "failed",
    modelSwitches: [{}, {}],
    agentSwitches: [{}],
  });
  assert.equal(entry.kind, "audit");
  assert.equal(entry.audit, "routing-failure");
  assert.equal(entry.sessionID, "s3");
  assert.equal(entry.outcome, "failed");
  assert.equal(entry.modelSwitches, 2);
  assert.equal(entry.agentSwitches, 1);
});

test("recordOutcome records succeeded outcome without failure flag", async () => {
  const storage = makeStorage();
  const ledgerEntries = [];
  const ctx = {
    storage,
    session: {
      get: async () => ({
        data: {
          outcome: "succeeded",
          model: "opencode-go/gemini-4-argon",
          agent: "build",
        },
      }),
    },
  };
  const ledger = {
    query: async () => [],
    record: async (entry) => ledgerEntries.push(entry),
  };

  const result = await recordOutcome({ ctx, ledger, event: { sessionID: "s1" } });

  assert.equal(result.recorded, true);
  assert.equal(result.outcome, "succeeded");
  assert.equal(result.failure, false);
  assert.equal(ledgerEntries.length, 1);
  assert.equal(ledgerEntries[0].kind, "routing-outcome");
  assert.equal(await alreadyRecorded(storage, "s1"), true);
});

test("recordOutcome records failed outcome with failure flag when switches exist", async () => {
  const storage = makeStorage();
  const ledgerEntries = [];
  const ctx = {
    storage,
    session: {
      get: async () => ({ data: { outcome: "failed", model: "m1", agent: "a1" } }),
    },
  };
  const ledger = {
    query: async ({ kind }) => (kind === "model-switch" ? [{}, {}] : [{}]),
    record: async (entry) => ledgerEntries.push(entry),
  };

  const result = await recordOutcome({ ctx, ledger, event: { sessionID: "s2" } });

  assert.equal(result.recorded, true);
  assert.equal(result.outcome, "failed");
  assert.equal(result.failure, true);
  assert.equal(ledgerEntries.length, 2);
  assert.equal(ledgerEntries[0].kind, "routing-outcome");
  assert.equal(ledgerEntries[1].kind, "audit");
  assert.equal(ledgerEntries[1].audit, "routing-failure");
});

test("recordOutcome skips failed outcome with no switches (no failure flag)", async () => {
  const storage = makeStorage();
  const ledgerEntries = [];
  const ctx = {
    storage,
    session: {
      get: async () => ({ data: { outcome: "failed" } }),
    },
  };
  const ledger = {
    query: async () => [],
    record: async (entry) => ledgerEntries.push(entry),
  };

  const result = await recordOutcome({ ctx, ledger, event: { sessionID: "s3" } });

  assert.equal(result.recorded, true);
  assert.equal(result.failure, false);
  assert.equal(ledgerEntries.length, 1);
  assert.equal(ledgerEntries[0].kind, "routing-outcome");
});

test("recordOutcome is idempotent (second call returns already-recorded)", async () => {
  const storage = makeStorage();
  const ledgerEntries = [];
  const ctx = {
    storage,
    session: {
      get: async () => ({ data: { outcome: "succeeded" } }),
    },
  };
  const ledger = {
    query: async () => [],
    record: async (entry) => ledgerEntries.push(entry),
  };

  const r1 = await recordOutcome({ ctx, ledger, event: { sessionID: "s4" } });
  const r2 = await recordOutcome({ ctx, ledger, event: { sessionID: "s4" } });

  assert.equal(r1.recorded, true);
  assert.equal(r2.recorded, false);
  assert.equal(r2.reason, "already-recorded");
  assert.equal(ledgerEntries.length, 1);
});

test("recordOutcome returns no-outcome when session has no outcome yet", async () => {
  const storage = makeStorage();
  const ledgerEntries = [];
  const ctx = {
    storage,
    session: {
      get: async () => ({ data: {} }),
    },
  };
  const ledger = {
    query: async () => [],
    record: async (entry) => ledgerEntries.push(entry),
  };

  const result = await recordOutcome({ ctx, ledger, event: { sessionID: "s5" } });

  assert.equal(result.recorded, false);
  assert.equal(result.reason, "no-outcome");
  assert.equal(ledgerEntries.length, 0);
  assert.equal(await alreadyRecorded(storage, "s5"), false);
});

test("recordOutcome handles missing sessionID gracefully", async () => {
  const storage = makeStorage();
  const ledger = { query: async () => [], record: async () => {} };
  const ctx = { storage, session: { get: async () => ({}) } };

  const result = await recordOutcome({ ctx, ledger, event: {} });

  assert.equal(result.recorded, false);
  assert.equal(result.reason, "no-sessionID");
});
