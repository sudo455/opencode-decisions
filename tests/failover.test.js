import test from "node:test";
import assert from "node:assert/strict";
import {
  activeSuspects,
  classifyProviderFailure,
  extractExecutionFailure,
  markSuspect,
  modelIDFromUnavailableMessage,
  planResume,
  pruneSuspects,
  shouldEventFailover,
} from "../plugins/opencode-decisions/lib/failover.js";
import {
  loadRecommendations,
  resolveModel,
} from "../plugins/opencode-decisions/lib/model-routing.js";

test("classifyProviderFailure: ECONNREFUSED message is a provider failure", () => {
  const r = classifyProviderFailure({ type: "api_error", message: "ECONNREFUSED 127.0.0.1:1234" });
  assert.equal(r.providerFailure, true);
});

test("classifyProviderFailure: 5xx, 429 and 408 statuses are provider failures", () => {
  for (const status of [408, 429, 500, 502, 503, 504]) {
    assert.equal(classifyProviderFailure({ status }).providerFailure, true, `status ${status}`);
  }
});

test("classifyProviderFailure: 401/403/404 are provider failures (dead account/model)", () => {
  for (const status of [401, 403, 404]) {
    assert.equal(classifyProviderFailure({ status }).providerFailure, true, `status ${status}`);
  }
});

test("classifyProviderFailure: queue-limit provider error is a provider failure", () => {
  const r = classifyProviderFailure({
    type: "ProviderInternal",
    message: 'router policy class "default" queue max_wait_ms limit reached',
  });
  assert.equal(r.providerFailure, true);
});

test("classifyProviderFailure: other 4xx are not provider failures", () => {
  for (const status of [400, 409, 422]) {
    assert.equal(classifyProviderFailure({ status }).providerFailure, false, `status ${status}`);
  }
});

test("classifyProviderFailure: context overflow and cancellation are not provider failures", () => {
  assert.equal(
    classifyProviderFailure({ message: "context length exceeded" }).providerFailure,
    false,
  );
  assert.equal(
    classifyProviderFailure({ message: "Request cancelled by user" }).providerFailure,
    false,
  );
  assert.equal(classifyProviderFailure(undefined).providerFailure, false);
  assert.equal(classifyProviderFailure(null).providerFailure, false);
  assert.equal(classifyProviderFailure({}).providerFailure, false);
});

test("classifyProviderFailure: provider.unknown / disposed plugin is a provider failure", () => {
  // Verified live 2026-12-10: google/antigravity-* failed with
  // {type: "provider.unknown", message: "Antigravity plugin has been disposed"}.
  assert.equal(
    classifyProviderFailure({
      type: "provider.unknown",
      message: "Antigravity plugin has been disposed",
    }).providerFailure,
    true,
  );
  assert.equal(
    classifyProviderFailure({ type: "provider.not_found", message: "no such model" })
      .providerFailure,
    true,
  );
  assert.equal(
    classifyProviderFailure({ message: "Some plugin has been disposed" }).providerFailure,
    true,
  );
});

test("suspects: mark, prune expired, list active", () => {
  const now = 1_700_000_000_000;
  let suspects = markSuspect({}, "a/b", now, 60_000);
  assert.equal(suspects["a/b"], now + 60_000);
  suspects = markSuspect(suspects, "c/d", now + 30_000, 60_000);
  assert.deepEqual(activeSuspects(suspects, now + 45_000).sort(), ["a/b", "c/d"]);
  assert.deepEqual(activeSuspects(suspects, now + 61_000), ["c/d"]);
  assert.deepEqual(pruneSuspects(suspects, now + 91_000), {});
  assert.deepEqual(markSuspect({}, "", now, 1000), {});
  assert.deepEqual(markSuspect({}, "a/b", now, 0), {});
});

const PAYLOAD = {
  generated_at: "2026-12-10T00:00:00Z",
  catalogue_hash: "x",
  archetypes: [
    {
      id: "reliable-execution",
      label: "Reliable execution",
      picks: {
        best: "lmstudio/openai/gpt-oss-20b",
        best_subscription: "lmstudio/openai/gpt-oss-20b",
        best_unlimited: null,
        best_local: "lmstudio/openai/gpt-oss-20b",
      },
      results: [
        { model_id: "lmstudio/openai/gpt-oss-20b", access: "local" },
        { model_id: "opencode-go/minimax-m3", access: "subscription", requests_per_5h: 1000 },
        { model_id: "ollama-cloud/gpt-oss:120b", access: "local" },
      ],
      results_paused: [],
    },
  ],
};
const RECS = loadRecommendations(PAYLOAD);
const LIVE = new Set([
  "lmstudio/openai/gpt-oss-20b",
  "opencode-go/minimax-m3",
  "ollama-cloud/gpt-oss:120b",
]);

test("resolveModel failover walk skips the failed top pick", () => {
  const resolved = resolveModel({
    recommendations: RECS,
    archetype: "reliable-execution",
    liveModels: LIVE,
    exclude: ["lmstudio/openai/gpt-oss-20b"],
    walkRanked: true,
  });
  assert.equal(resolved.modelID, "opencode-go/minimax-m3");
  assert.equal(resolved.pickKey, "failover");
});

test("resolveModel failover walk returns null when everything is excluded/dead", () => {
  const resolved = resolveModel({
    recommendations: RECS,
    archetype: "reliable-execution",
    liveModels: LIVE,
    exclude: [...LIVE],
    walkRanked: true,
  });
  assert.equal(resolved, null);
});

test("resolveModel exclude also applies to bare model ids", () => {
  const resolved = resolveModel({
    recommendations: RECS,
    archetype: "reliable-execution",
    liveModels: LIVE,
    exclude: ["gpt-oss-20b"],
    walkRanked: true,
  });
  assert.equal(resolved.modelID, "opencode-go/minimax-m3");
});

test("classifyProviderFailure: live-logged failures that previously fell through", () => {
  // Verified live 2026-12-10 in opencode.log: each of these killed a turn
  // with reason "unclassified" and no failover before the pattern additions.
  const cases = [
    { message: "Quota protection: All 1 account(s) are over 90% usage for gemini. Quota resets in 163h 12m" },
    { type: "AI.Error", message: "Provider returned error" },
    { type: "not_found_error", message: "The requested resource was not found: /v4/ai/chat/completions" },
    { message: "Upstream request failed: [not_found_error] The requested resource was not found" },
    { type: "provider.transport", message: "fetch failed" },
  ];
  for (const error of cases) {
    assert.equal(classifyProviderFailure(error).providerFailure, true, JSON.stringify(error));
  }
});

test("classifyProviderFailure: non-provider wins even with provider-ish words", () => {
  assert.equal(
    classifyProviderFailure({ type: "provider.unknown", message: "maximum context length exceeded" })
      .providerFailure,
    false,
  );
  assert.equal(
    classifyProviderFailure({ message: "invalid request: provider returned error in body" })
      .providerFailure,
    false,
  );
});

test("planResume: fresh state allows and counts, cap blocks, window resets", () => {
  const now = 1_700_000_000_000;
  const first = planResume(null, now, { max: 3, windowMs: 600_000 });
  assert.equal(first.allowed, true);
  assert.deepEqual(first.next, { count: 1, windowStart: now });

  const second = planResume(first.next, now + 1000, { max: 3, windowMs: 600_000 });
  assert.equal(second.allowed, true);
  assert.deepEqual(second.next, { count: 2, windowStart: now });

  const third = planResume(second.next, now + 2000, { max: 3, windowMs: 600_000 });
  assert.equal(third.allowed, true);
  const fourth = planResume(third.next, now + 3000, { max: 3, windowMs: 600_000 });
  assert.equal(fourth.allowed, false);
  assert.deepEqual(fourth.next, { count: 3, windowStart: now });

  // Window expired: fresh budget.
  const afterWindow = planResume(third.next, now + 600_000, { max: 3, windowMs: 600_000 });
  assert.equal(afterWindow.allowed, true);
  assert.deepEqual(afterWindow.next, { count: 1, windowStart: now + 600_000 });

  // max 0 disables; garbage state treated as fresh; clock skew resets.
  assert.equal(planResume(null, now, { max: 0, windowMs: 600_000 }).allowed, false);
  assert.equal(planResume({ count: "x", windowStart: "y" }, now, { max: 3 }).allowed, true);
  assert.equal(planResume({ count: 3, windowStart: now + 5000 }, now, { max: 3 }).allowed, true);
});

test("modelIDFromUnavailableMessage parses the no-route message", () => {
  // Verified live 2026-12-10: provider.no-route error message shape.
  assert.equal(
    modelIDFromUnavailableMessage("Model unavailable: lmstudio/openai/gpt-oss-20b"),
    "lmstudio/openai/gpt-oss-20b",
  );
  assert.equal(modelIDFromUnavailableMessage("model unavailable: opencode-go/minimax-m3."), "opencode-go/minimax-m3");
  assert.equal(modelIDFromUnavailableMessage("some other error"), null);
  assert.equal(modelIDFromUnavailableMessage(undefined), null);
  assert.equal(modelIDFromUnavailableMessage(42), null);
});

test("extractExecutionFailure reads the verified session.execution.failed shape", () => {
  const event = {
    id: "evt_1",
    type: "session.execution.failed",
    data: {
      sessionID: "ses_x",
      error: { type: "provider.no-route", message: "Model unavailable: lmstudio/openai/gpt-oss-20b" },
    },
  };
  const out = extractExecutionFailure(event);
  assert.equal(out.sessionID, "ses_x");
  assert.equal(out.error.type, "provider.no-route");
  assert.equal(out.modelID, null);

  const withModel = extractExecutionFailure({
    data: {
      sessionID: "ses_y",
      error: { type: "provider.internal", status: 503 },
      model: { providerID: "console-nvidia", id: "moonshotai/kimi-k3.1-pro" },
    },
  });
  assert.equal(withModel.modelID, "console-nvidia/moonshotai/kimi-k3.1-pro");

  assert.deepEqual(extractExecutionFailure(null), { sessionID: null, error: null, modelID: null });
  assert.deepEqual(extractExecutionFailure({}), { sessionID: null, error: null, modelID: null });
});

test("provider.no-route classifies as a provider failure (event failover trigger)", () => {
  const verdict = classifyProviderFailure({
    type: "provider.no-route",
    message: "Model unavailable: lmstudio/openai/gpt-oss-20b",
  });
  assert.equal(verdict.providerFailure, true);
  assert.equal(verdict.reason, "type-provider.no-route");
});

test("shouldEventFailover dedupes the two trigger paths within the window", () => {
  const now = 1_700_000_000_000;
  assert.equal(shouldEventFailover({ now, lastFailoverAt: null }), true);
  assert.equal(shouldEventFailover({ now, lastFailoverAt: "garbage" }), true);
  assert.equal(shouldEventFailover({ now, lastFailoverAt: now - 5_000 }), false);
  assert.equal(shouldEventFailover({ now, lastFailoverAt: now - 61_000 }), true);
  // Clock skew: timestamp in the future counts as recent.
  assert.equal(shouldEventFailover({ now, lastFailoverAt: now + 5_000 }), false);
  // Custom window respected.
  assert.equal(shouldEventFailover({ now, lastFailoverAt: now - 5_000, windowMs: 1000 }), true);
});

test("shouldEventFailover dedupes per failed model, not per session", () => {
  const now = 1_700_000_000_000;
  const stored = { failedModelID: "lmstudio/openai/gpt-oss-20b", at: now - 5_000 };
  // Same model inside the window: suppressed (the other trigger handled it).
  assert.equal(
    shouldEventFailover({ now, lastFailoverAt: stored, failedModelID: "lmstudio/openai/gpt-oss-20b" }),
    false,
  );
  // Different model inside the window: still fails over. Verified live
  // 2026-12-10 — per-session dedupe killed a genuine antigravity failover.
  assert.equal(
    shouldEventFailover({ now, lastFailoverAt: stored, failedModelID: "google/antigravity-gemini-4-hydrogen-high" }),
    true,
  );
  // Same model after the window: allowed again.
  assert.equal(
    shouldEventFailover({
      now,
      lastFailoverAt: { failedModelID: stored.failedModelID, at: now - 61_000 },
      failedModelID: stored.failedModelID,
    }),
    true,
  );
  // Legacy bare timestamp suppresses any model (rollout compatibility).
  assert.equal(
    shouldEventFailover({ now, lastFailoverAt: now - 5_000, failedModelID: "google/antigravity-gemini-4-hydrogen-high" }),
    false,
  );
});
