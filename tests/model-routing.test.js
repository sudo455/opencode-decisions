import test from "node:test";
import assert from "node:assert/strict";
import {
  ACCESS_PICKS,
  ARCHETYPE_IDS,
  archetypeChoices,
  budgetUsed,
  candidateDescription,
  eligibleModels,
  freeModelKeys,
  idPredicate,
  isFreeModel,
  liveModelKeys,
  loadRecommendations,
  modelKey,
  pruneBudget,
  quotaExceeded,
  quotaWindows,
  recordAssignment,
  resolveModel,
  selectArchetype,
  shouldSwitch,
  splitModelId,
  switchOnCooldown,
} from "../plugins/opencode-decisions/lib/model-routing.js";

const PAYLOAD = {
  generated_at: "2026-12-06T18:20:34+00:00",
  catalogue_hash: "abc123",
  archetypes: [
    {
      id: "code-review",
      label: "Code review & real-repo patching",
      picks: {
        best: "opencode-go/gemini-4-argon",
        best_subscription: "opencode-go/gemini-4-argon",
        best_unlimited: null,
        best_local: "ollama/kimi-k2.7-code:cloud",
      },
      results: [
        { model_id: "opencode-go/gemini-4-argon", access: "subscription", requests_per_5h: 440 },
        { model_id: "ollama/kimi-k2.7-code:cloud", access: "local" },
      ],
      results_paused: [{ model_id: "opencode/claude-sonnet-5", access: "paused" }],
    },
    {
      id: "sre-devops",
      label: "SRE / DevOps & infrastructure work",
      picks: {
        best: "opencode-go/glm-5.3",
        best_subscription: "opencode-go/glm-5.3",
        best_unlimited: null,
        best_local: null,
      },
      results: [{ model_id: "opencode-go/glm-5.3", access: "subscription", requests_per_5h: 220 }],
    },
    {
      id: "fast-scouting",
      label: "Fast scouting",
      picks: {
        best: "opencode-go/minimax-m3",
        best_subscription: "opencode-go/minimax-m3",
        best_unlimited: null,
        best_local: null,
      },
      results: [{ model_id: "opencode-go/minimax-m3", access: "subscription", requests_per_5h: 1000 }],
    },
  ],
};

const RECS = loadRecommendations(PAYLOAD);
const LIVE = new Set([
  "opencode-go/gemini-4-argon",
  "opencode-go/glm-5.3",
  "opencode-go/minimax-m3",
  "ollama/kimi-k2.7-code:cloud",
]);

test("loadRecommendations indexes archetypes and rejects malformed payloads", () => {
  assert.equal(RECS.byId.size, 3);
  assert.equal(RECS.byId.get("code-review").picks.best, "opencode-go/gemini-4-argon");
  assert.equal(loadRecommendations(null), null);
  assert.equal(loadRecommendations({ archetypes: [] }), null);
  assert.equal(loadRecommendations("{not json"), null);
});

test("archetypeChoices always covers every known archetype with a label", () => {
  const choices = archetypeChoices(RECS);
  assert.equal(choices.length, ARCHETYPE_IDS.length);
  assert.deepEqual(choices.map((choice) => choice.value), [...ARCHETYPE_IDS]);
  assert.equal(choices.find((choice) => choice.value === "code-review").description, "Code review & real-repo patching");
  assert.equal(choices.find((choice) => choice.value === "multimodal").description, "Multimodal (screenshots, diagrams, images)");
});

test("selectArchetype prefers explicit archetype, then images, agent, and task", () => {
  assert.equal(selectArchetype({ archetype: "sre-devops", task: "docs" }), "sre-devops");
  assert.equal(selectArchetype({ archetype: "not-real", task: "docs" }), "docs-knowledge-work");
  assert.equal(selectArchetype({ hasImages: true, task: "fix" }), "multimodal");
  assert.equal(selectArchetype({ agent: "security-auditor", task: "review" }), "security-audit");
  assert.equal(selectArchetype({ agent: "sre-helper", task: "review" }), "sre-devops");
  assert.equal(selectArchetype({ task: "review" }), "code-review");
  assert.equal(selectArchetype({ task: "unknown" }), "reliable-execution");
});

test("splitModelId keeps slashes inside the model id", () => {
  assert.deepEqual(splitModelId("opencode-go/gemini-4-argon"), {
    providerID: "opencode-go",
    id: "gemini-4-argon",
  });
  assert.deepEqual(splitModelId("lmstudio/openai/gpt-oss-20b"), {
    providerID: "lmstudio",
    id: "openai/gpt-oss-20b",
  });
  assert.equal(splitModelId("no-slash"), null);
  assert.equal(splitModelId("/leading"), null);
  assert.equal(splitModelId("trailing/"), null);
});

test("liveModelKeys accepts both arrays and {data} responses", () => {
  assert.deepEqual([...liveModelKeys([{ providerID: "a", id: "b" }])], ["a/b"]);
  assert.deepEqual([...liveModelKeys({ data: [{ providerID: "a", id: "b" }] })], ["a/b"]);
  assert.equal(modelKey({ provider: "a", modelID: "b" }), "a/b");
  assert.equal(modelKey(null), "");
});

test("resolveModel picks the best live model for the archetype", () => {
  const resolved = resolveModel({ recommendations: RECS, archetype: "code-review", liveModels: LIVE });
  assert.equal(resolved.modelID, "opencode-go/gemini-4-argon");
  assert.equal(resolved.providerID, "opencode-go");
  assert.equal(resolved.id, "gemini-4-argon");
  assert.equal(resolved.pickKey, "best");
  assert.equal(resolved.result.requests_per_5h, 440);
});

test("resolveModel falls through to a live local model when subscription models are absent", () => {
  const resolved = resolveModel({
    recommendations: RECS,
    archetype: "code-review",
    liveModels: new Set(["ollama/kimi-k2.7-code:cloud"]),
  });
  assert.equal(resolved.modelID, "ollama/kimi-k2.7-code:cloud");
  assert.equal(resolved.pickKey, "best_local");
});

test("resolveModel never selects a paused model", () => {
  const resolved = resolveModel({
    recommendations: RECS,
    archetype: "code-review",
    liveModels: new Set(["opencode-go/gemini-4-argon", "ollama/kimi-k2.7-code:cloud"]),
    paused: ["gemini-4-argon"],
  });
  assert.equal(resolved.modelID, "ollama/kimi-k2.7-code:cloud");
});

test("resolveModel honours the 5h budget cap and falls back", () => {
  const now = 1_000_000;
  const budget = { "opencode-go/gemini-4-argon": { requestsPer5h: 10 } };
  const stamps = Array.from({ length: 8 }, (_, index) => now - index * 1000);
  const resolved = resolveModel({
    recommendations: RECS,
    archetype: "code-review",
    liveModels: LIVE,
    budget,
    budgetState: { "opencode-go/gemini-4-argon": stamps },
    now,
  });
  assert.equal(resolved.modelID, "ollama/kimi-k2.7-code:cloud");
  const fresh = resolveModel({
    recommendations: RECS,
    archetype: "code-review",
    liveModels: LIVE,
    budget,
    budgetState: { "opencode-go/gemini-4-argon": stamps.slice(0, 7) },
    now,
  });
  assert.equal(fresh.modelID, "opencode-go/gemini-4-argon");
});

test("resolveModel returns null when nothing callable matches", () => {
  assert.equal(resolveModel({ recommendations: RECS, archetype: "code-review", liveModels: new Set() }), null);
  assert.equal(resolveModel({ recommendations: RECS, archetype: "unknown", liveModels: LIVE }), null);
  assert.equal(resolveModel({ recommendations: RECS, archetype: "code-review" }), null);
});

test("local access only ever picks the local model", () => {
  assert.deepEqual([...ACCESS_PICKS.local], ["best_local"]);
  const resolved = resolveModel({
    recommendations: RECS,
    archetype: "code-review",
    access: "local",
    liveModels: LIVE,
  });
  assert.equal(resolved.modelID, "ollama/kimi-k2.7-code:cloud");
  assert.equal(resolved.pickKey, "best_local");
});

test("resolveModel honours an allowlist by walking ranked results", () => {
  const resolved = resolveModel({
    recommendations: RECS,
    archetype: "code-review",
    liveModels: LIVE,
    allow: ["ollama/kimi-k2.7-code:cloud"],
  });
  assert.equal(resolved.modelID, "ollama/kimi-k2.7-code:cloud");
  assert.equal(resolved.pickKey, "allowlist");

  const bare = resolveModel({
    recommendations: RECS,
    archetype: "code-review",
    liveModels: LIVE,
    allow: ["gemini-4-argon"],
  });
  assert.equal(bare.modelID, "opencode-go/gemini-4-argon");

  const empty = resolveModel({
    recommendations: RECS,
    archetype: "code-review",
    liveModels: LIVE,
    allow: [],
  });
  assert.equal(empty.pickKey, "best");
});

test("resolveModel allowlist that matches nothing returns null (no switch)", () => {
  assert.equal(
    resolveModel({
      recommendations: RECS,
      archetype: "code-review",
      liveModels: LIVE,
      allow: ["opencode-go/glm-5.3"],
    }),
    null,
  );
});

test("resolveModel deny list excludes models and falls through picks", () => {
  const resolved = resolveModel({
    recommendations: RECS,
    archetype: "code-review",
    liveModels: LIVE,
    deny: ["gemini-4-argon"],
  });
  assert.equal(resolved.modelID, "ollama/kimi-k2.7-code:cloud");
  assert.equal(resolved.pickKey, "best_local");
});

test("shouldSwitch uses first prompt, archetype change, and confidence hysteresis", () => {
  assert.equal(shouldSwitch({ nextArchetype: "code-review", firstPrompt: true }), true);
  assert.equal(shouldSwitch({ currentArchetype: "code-review", nextArchetype: "code-review", confidence: 0.99 }), false);
  assert.equal(shouldSwitch({ currentArchetype: "code-review", nextArchetype: "sre-devops", confidence: 0.5 }), false);
  assert.equal(shouldSwitch({ currentArchetype: "code-review", nextArchetype: "sre-devops", confidence: 0.8 }), true);
  assert.equal(shouldSwitch({ currentArchetype: "code-review", nextArchetype: "sre-devops" }), true);
  assert.equal(shouldSwitch({ nextArchetype: "" }), false);
});

test("budget state prunes old assignments and records new ones", () => {
  const now = 10 * 60 * 60 * 1000;
  const state = {
    "opencode-go/gemini-4-argon": [now - 6 * 60 * 60 * 1000, now - 60 * 1000],
    "opencode-go/glm-5.3": [now - 7 * 60 * 60 * 1000],
  };
  const pruned = pruneBudget(state, now);
  assert.deepEqual(Object.keys(pruned), ["opencode-go/gemini-4-argon"]);
  assert.equal(budgetUsed(state, "opencode-go/gemini-4-argon", now), 1);
  assert.equal(budgetUsed(state, "opencode-go/glm-5.3", now), 0);
  const next = recordAssignment(pruned, "opencode-go/glm-5.3", now);
  assert.equal(budgetUsed(next, "opencode-go/glm-5.3", now), 1);
  assert.equal(budgetUsed(pruned, "opencode-go/glm-5.3", now), 0);
  assert.deepEqual(Object.keys(state), ["opencode-go/gemini-4-argon", "opencode-go/glm-5.3"]);
});

test("isFreeModel treats zero-cost tiers and -free ids as free, missing cost as paid", () => {
  assert.equal(isFreeModel({ id: "x-free", cost: [{ input: 1, output: 2 }] }), true);
  assert.equal(isFreeModel({ id: "zero", cost: [{ input: 0, output: 0 }] }), true);
  assert.equal(isFreeModel({ id: "legacy", cost: { input: 0, output: 0 } }), true);
  assert.equal(isFreeModel({ id: "priced", cost: [{ input: 0.1, output: 0 }] }), false);
  assert.equal(
    isFreeModel({ id: "mixed", cost: [{ input: 0, output: 0 }, { input: 1, output: 0 }] }),
    false,
  );
  assert.equal(isFreeModel({ id: "nocost" }), false);
  assert.equal(isFreeModel(null), false);
});

test("isFreeModel never treats console-* BYOK zero cost as free (false-free fix)", () => {
  const zero = [{ input: 0, output: 0 }];
  // BYOK console providers report placeholder 0/0 but bill externally.
  assert.equal(
    isFreeModel({ providerID: "console-nvidia", id: "moonshotai/kimi-k3.1-pro", cost: zero }),
    false,
  );
  assert.equal(
    isFreeModel({ providerID: "console-openrouter", id: "some/model", cost: zero }),
    false,
  );
  assert.equal(
    isFreeModel({ provider: "console-nvidia2", id: "moonshotai/kimi-k3.1-pro", cost: zero }),
    false,
  );
  // Genuine first-party / local zero cost stays free.
  assert.equal(isFreeModel({ providerID: "opencode-go", id: "beam-contributor", cost: zero }), true);
  assert.equal(isFreeModel({ providerID: "opencode", id: "big-pickle", cost: zero }), true);
  assert.equal(isFreeModel({ providerID: "lmstudio", id: "openai/gpt-oss-20b", cost: zero }), true);
  // Explicit -free suffix still wins on any provider.
  assert.equal(isFreeModel({ providerID: "console-nvidia", id: "x-free", cost: zero }), true);
  // freeModelKeys must exclude console-* zero-cost models entirely.
  const keys = freeModelKeys([
    { providerID: "console-nvidia", id: "moonshotai/kimi-k3.1-pro", cost: zero },
    { providerID: "lmstudio", id: "openai/gpt-oss-20b", cost: zero },
  ]);
  assert.equal(keys.size, 1);
  assert.ok(keys.has("lmstudio/openai/gpt-oss-20b"));
});

test("deny substring bans every Gemini variant but lets gemma through", () => {
  const denied = idPredicate(["gemini"], { substring: true });
  // Every live Gemini ID shape (verified against /api/model 2026-12-10).
  assert.equal(denied("google/antigravity-gemini-4-hydrogen-high", "antigravity-gemini-4-hydrogen-high"), true);
  assert.equal(denied("google/gemini-4-neon", "gemini-4-neon"), true);
  assert.equal(denied("google/gemini-3.1-pro-preview", "gemini-3.1-pro-preview"), true);
  assert.equal(denied("some-provider/GEMINI-2.5-FLASH", "GEMINI-2.5-FLASH"), true);
  // Gemma models must NOT match: they do not contain "gemini".
  assert.equal(denied("google/gemma-4-31b-it", "gemma-4-31b-it"), false);
  assert.equal(denied("console-nvidia/google/google-paligemma", "google/google-paligemma"), false);
  assert.equal(denied("ollama/gemma4:31b-cloud", "gemma4:31b-cloud"), false);
  // Exact-match predicates (allowlist) are unaffected by substring entries.
  const exact = idPredicate(["gemini"]);
  assert.equal(exact("google/antigravity-gemini-4-hydrogen-high", "antigravity-gemini-4-hydrogen-high"), false);
  assert.equal(exact("google/gemini", "gemini"), true);
});

test("freeModelKeys collects only free models from live catalogue shapes", () => {
  const models = [
    { providerID: "opencode-go", id: "minimax-m3", cost: [{ input: 0.3, output: 1.2 }] },
    { providerID: "opencode-go", id: "beam-free" },
    { providerID: "opencode", id: "zero", cost: [{ input: 0, output: 0 }] },
  ];
  const keys = freeModelKeys(models);
  assert.equal(keys.size, 2);
  assert.ok(keys.has("opencode-go/beam-free"));
  assert.ok(keys.has("opencode/zero"));
  assert.equal(freeModelKeys({ data: models }).size, 2);
});

test("quotaWindows normalizes percent-used rows into remaining fractions", () => {
  const windows = quotaWindows({
    rolling: { percent: 3, limited: false, resetsAt: 1 },
    weekly: { percent: 81, limited: false, resetsAt: 2 },
    monthly: { percent: 120, limited: true, resetsAt: 3 },
  });
  assert.equal(windows.length, 3);
  assert.equal(windows[0].window, "rolling");
  assert.ok(Math.abs(windows[0].remaining - 0.97) < 1e-9);
  assert.ok(Math.abs(windows[1].remaining - 0.19) < 1e-9);
  assert.equal(windows[2].remaining, 0);
  assert.equal(windows[2].limited, true);
  assert.equal(quotaWindows(null).length, 0);
  assert.equal(quotaWindows({ weekly: {} })[0].remaining, 1);
});

test("quotaExceeded flags windows at or below the floor and exhausted windows", () => {
  const windows = quotaWindows({
    rolling: { percent: 3 },
    weekly: { percent: 81 },
    monthly: { percent: 66 },
  });
  const hit = quotaExceeded(windows, 0.35);
  assert.deepEqual(hit.map((entry) => entry.window), ["weekly", "monthly"]);
  assert.equal(quotaExceeded(windows, 0.1).length, 0);
  assert.equal(quotaExceeded(windows, 0).length, 0);
  assert.equal(quotaExceeded([{ window: "rolling", remaining: 0.9, limited: true }], 0.35).length, 1);
});

test("switchOnCooldown respects the first prompt, zero cooldown and elapsed time", () => {
  const now = 1_000_000;
  assert.equal(switchOnCooldown({ lastSwitchAt: now - 1, cooldownMs: 600, now }), true);
  assert.equal(switchOnCooldown({ lastSwitchAt: now - 601, cooldownMs: 600, now }), false);
  assert.equal(
    switchOnCooldown({ lastSwitchAt: now - 1, cooldownMs: 600, now, firstPrompt: true }),
    false,
  );
  assert.equal(switchOnCooldown({ lastSwitchAt: now - 1, cooldownMs: 0, now }), false);
  assert.equal(switchOnCooldown({ lastSwitchAt: 0, cooldownMs: 600, now }), false);
});

test("resolveModel with freeOnly skips paid picks and lands on the free fallback", () => {
  const resolved = resolveModel({
    recommendations: RECS,
    archetype: "code-review",
    access: "included",
    liveModels: LIVE,
    freeModels: new Set(["ollama/kimi-k2.7-code:cloud"]),
    freeOnly: true,
  });
  assert.equal(resolved.modelID, "ollama/kimi-k2.7-code:cloud");
  assert.equal(resolved.pickKey, "free-quota");
});

test("resolveModel with freeOnly returns null when no free model is live", () => {
  const resolved = resolveModel({
    recommendations: RECS,
    archetype: "code-review",
    access: "included",
    liveModels: LIVE,
    freeModels: new Set(),
    freeOnly: true,
  });
  assert.equal(resolved, null);
});

test("eligibleModels preserves ranked order and applies hard filters", () => {
  const all = eligibleModels({ recommendations: RECS, archetype: "code-review", liveModels: LIVE });
  assert.deepEqual(
    all.map((c) => c.modelID),
    ["opencode-go/gemini-4-argon", "ollama/kimi-k2.7-code:cloud"],
  );
  assert.equal(all[0].providerID, "opencode-go");
  assert.equal(all[0].id, "gemini-4-argon");

  const denied = eligibleModels({
    recommendations: RECS,
    archetype: "code-review",
    liveModels: LIVE,
    deny: ["gemini-4-argon"],
  });
  assert.deepEqual(denied.map((c) => c.modelID), ["ollama/kimi-k2.7-code:cloud"]);

  const paused = eligibleModels({
    recommendations: RECS,
    archetype: "code-review",
    liveModels: LIVE,
    paused: ["gemini-4-argon"],
  });
  assert.deepEqual(paused.map((c) => c.modelID), ["ollama/kimi-k2.7-code:cloud"]);

  const limited = eligibleModels({
    recommendations: RECS,
    archetype: "code-review",
    liveModels: LIVE,
    limit: 1,
  });
  assert.equal(limited.length, 1);
  assert.equal(limited[0].modelID, "opencode-go/gemini-4-argon");
});

test("eligibleModels with freeOnly keeps only free models", () => {
  const rows = eligibleModels({
    recommendations: RECS,
    archetype: "code-review",
    liveModels: LIVE,
    freeModels: new Set(["ollama/kimi-k2.7-code:cloud"]),
    freeOnly: true,
  });
  assert.deepEqual(rows.map((c) => c.modelID), ["ollama/kimi-k2.7-code:cloud"]);
});

test("eligibleModels freeOnly falls back to free models from other archetypes", () => {
  // sre-devops ranks only the paid glm-5.3; the sole free model (kimi local)
  // is ranked under code-review. The quota fallback must still surface it
  // instead of returning an empty candidate list.
  const rows = eligibleModels({
    recommendations: RECS,
    archetype: "sre-devops",
    liveModels: LIVE,
    freeModels: new Set(["ollama/kimi-k2.7-code:cloud"]),
    freeOnly: true,
  });
  assert.deepEqual(rows.map((c) => c.modelID), ["ollama/kimi-k2.7-code:cloud"]);
  assert.equal(rows[0].archetype, "sre-devops");
});

test("candidateDescription builds a bounded evidence string", () => {
  const text = candidateDescription(
    {
      model_id: "opencode-go/gemini-4-argon",
      score: 59.2,
      elo: 1420,
      elo_sources: { count: 3 },
      coverage: 0.9,
      intelligence_index: 55.5,
      price_input_1m: 1.4,
      price_output_1m: 4.4,
      output_speed_tps: 73,
      context_window: 1_000_000,
      access: "subscription",
      monthly_usd_cap: 60,
      requests_per_5h: 220,
      benchmarks: { gpqa: 0.92, swe: 0.5, other: 0.1 },
    },
    { picks: { best: "opencode-go/gemini-4-argon" } },
  );
  assert.ok(text.includes("archetype score 59.2"));
  assert.ok(text.includes("cross-source ELO 1420, 3 sources"));
  assert.ok(text.includes("benchmark coverage 90%"));
  assert.ok(text.includes("$1.40/$4.40 per 1M tokens"));
  assert.ok(text.includes("73 tok/s"));
  assert.ok(text.includes("1.0M context"));
  assert.ok(text.includes("subscription, $60/mo cap"));
  assert.ok(text.includes("220 req/5h"));
  assert.ok(text.includes("strong: gpqa 92%"));
  assert.ok(text.includes("top ranked"));
  assert.ok(text.length <= 300);
  assert.equal(candidateDescription(null), "No data");
});

test("resolveModel honours a usable jev preferred choice over the top pick", () => {
  const resolved = resolveModel({
    recommendations: RECS,
    archetype: "code-review",
    liveModels: LIVE,
    preferred: "ollama/kimi-k2.7-code:cloud",
  });
  assert.equal(resolved.modelID, "ollama/kimi-k2.7-code:cloud");
  assert.equal(resolved.pickKey, "jev-choice");

  const bare = resolveModel({
    recommendations: RECS,
    archetype: "code-review",
    liveModels: LIVE,
    preferred: "kimi-k2.7-code:cloud",
  });
  assert.equal(bare.modelID, "ollama/kimi-k2.7-code:cloud");
  assert.equal(bare.pickKey, "jev-choice");
});

test("resolveModel falls through when the jev choice is unusable", () => {
  // Paused choice -> deterministic best pick.
  const paused = resolveModel({
    recommendations: RECS,
    archetype: "code-review",
    liveModels: LIVE,
    preferred: "ollama/kimi-k2.7-code:cloud",
    paused: ["kimi-k2.7-code:cloud"],
  });
  assert.equal(paused.modelID, "opencode-go/gemini-4-argon");
  assert.equal(paused.pickKey, "best");

  // Choice presented in paused results but not live -> deterministic best.
  const notLive = resolveModel({
    recommendations: RECS,
    archetype: "code-review",
    liveModels: LIVE,
    preferred: "opencode/claude-sonnet-5",
  });
  assert.equal(notLive.modelID, "opencode-go/gemini-4-argon");

  // Choice never presented for this archetype -> ignored.
  const absent = resolveModel({
    recommendations: RECS,
    archetype: "code-review",
    liveModels: LIVE,
    preferred: "opencode-go/minimax-m3",
  });
  assert.equal(absent.modelID, "opencode-go/gemini-4-argon");
  assert.equal(absent.pickKey, "best");

  // Denied choice -> deterministic best.
  const denied = resolveModel({
    recommendations: RECS,
    archetype: "code-review",
    liveModels: LIVE,
    preferred: "ollama/kimi-k2.7-code:cloud",
    deny: ["kimi-k2.7-code:cloud"],
  });
  assert.equal(denied.modelID, "opencode-go/gemini-4-argon");
});

test("resolveModel jev choice cannot bypass the quota free-only guard", () => {
  const resolved = resolveModel({
    recommendations: RECS,
    archetype: "code-review",
    liveModels: LIVE,
    freeModels: new Set(["ollama/kimi-k2.7-code:cloud"]),
    freeOnly: true,
    preferred: "opencode-go/gemini-4-argon",
  });
  assert.equal(resolved.modelID, "ollama/kimi-k2.7-code:cloud");
  assert.equal(resolved.pickKey, "free-quota");
});
