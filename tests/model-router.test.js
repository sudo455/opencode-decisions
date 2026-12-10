import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeModelRouter } from "../plugins/opencode-decisions/lib/model-router.js";
import { makeStorage } from "./helpers.js";

const DIR = path.join(process.cwd(), ".scratch", `router-test-${process.pid}`);
fs.mkdirSync(DIR, { recursive: true });

const RECOMMENDATIONS = {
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
      results: [{ model_id: "opencode-go/gemini-4-argon", requests_per_5h: 10 }],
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
      results: [{ model_id: "opencode-go/glm-5.3", requests_per_5h: 220 }],
    },
    {
      id: "reliable-execution",
      label: "Instruction following & reliable adherence",
      picks: {
        best: "opencode-go/qwen3.7-plus",
        best_subscription: "opencode-go/qwen3.7-plus",
        best_unlimited: null,
        best_local: null,
      },
      results: [{ model_id: "opencode-go/qwen3.7-plus", requests_per_5h: 300 }],
    },
  ],
};

const PLAN = {
  paused_models: [],
  models: {
    "gemini-4-argon": { requests_per_5h: 10, monthly_usd_cap: 30 },
    "glm-5.3": { requests_per_5h: 220, monthly_usd_cap: 15 },
    "qwen3.7-plus": { requests_per_5h: 300, monthly_usd_cap: 15 },
  },
};

fs.writeFileSync(path.join(DIR, "recommendations.json"), JSON.stringify(RECOMMENDATIONS));
fs.writeFileSync(path.join(DIR, "plan.json"), JSON.stringify(PLAN));

after(() => fs.rmSync(DIR, { recursive: true, force: true }));

const LIVE = [
  "opencode-go/gemini-4-argon",
  "opencode-go/glm-5.3",
  "opencode-go/qwen3.7-plus",
  "ollama/kimi-k2.7-code:cloud",
];

function makeOpt(overrides = {}) {
  return {
    modelRouting: "auto",
    modelRoutingAccess: "included",
    modelRoutingMinConfidence: 0.65,
    modelRoutingMaxBudgetFraction: 0.8,
    modelRoutingBudgetKey: "model-routing/budget",
    modelRoutingRecommendations: path.join(DIR, "recommendations.json"),
    modelRoutingPlan: path.join(DIR, "plan.json"),
    modelRoutingRefresh: "off",
    modelRoutingRefreshMs: 6 * 60 * 60 * 1000,
    modelRoutingRefreshScript: "",
    ...overrides,
  };
}

function makeCtx() {
  const switches = [];
  const ctx = {
    switches,
    storage: makeStorage(),
    model: {
      list: async () => ({
        data: LIVE.map((full) => {
          const slash = full.indexOf("/");
          return { providerID: full.slice(0, slash), id: full.slice(slash + 1) };
        }),
      }),
    },
    session: {
      switchModel: async (input) => {
        switches.push(input);
      },
    },
  };
  return ctx;
}

function makeLedger() {
  const entries = [];
  return {
    entries,
    async record(entry) {
      entries.push(entry);
    },
  };
}

test("auto mode switches the session model and records the assignment", async () => {
  const ctx = makeCtx();
  const ledger = makeLedger();
  const router = makeModelRouter(ctx, makeOpt(), { ledger });

  const result = await router.apply({ sessionID: "s1", archetype: "code-review" });

  assert.equal(result.switched, true);
  assert.equal(result.modelID, "opencode-go/gemini-4-argon");
  assert.deepEqual(ctx.switches, [
    { sessionID: "s1", model: { providerID: "opencode-go", id: "gemini-4-argon" } },
  ]);
  const budget = await ctx.storage.get("model-routing/budget");
  assert.equal(budget["opencode-go/gemini-4-argon"].length, 1);
  assert.equal(ledger.entries.at(-1).kind, "model-switch");
  assert.equal(ledger.entries.at(-1).to, "opencode-go/gemini-4-argon");
});

test("the same archetype does not switch again; a confident change does", async () => {
  const ctx = makeCtx();
  const router = makeModelRouter(ctx, makeOpt(), { ledger: makeLedger() });

  await router.apply({ sessionID: "s2", archetype: "code-review" });
  const repeat = await router.apply({ sessionID: "s2", archetype: "code-review", confidence: 0.99 });
  const unsure = await router.apply({ sessionID: "s2", archetype: "sre-devops", confidence: 0.4 });
  const sure = await router.apply({ sessionID: "s2", archetype: "sre-devops", confidence: 0.9 });

  assert.equal(repeat.switched, false);
  assert.equal(repeat.reason, "archetype-unchanged");
  assert.equal(unsure.switched, false);
  assert.equal(sure.switched, true);
  assert.equal(sure.modelID, "opencode-go/glm-5.3");
  assert.equal(ctx.switches.length, 2);
});

test("advisory mode recommends without switching", async () => {
  const ctx = makeCtx();
  const router = makeModelRouter(ctx, makeOpt({ modelRouting: "advisory" }), { ledger: makeLedger() });

  const result = await router.apply({ sessionID: "s3", archetype: "code-review" });

  assert.equal(result.switched, false);
  assert.equal(result.reason, "advisory");
  assert.equal(result.modelID, "opencode-go/gemini-4-argon");
  assert.equal(ctx.switches.length, 0);
  assert.equal((await ctx.storage.get("model-routing/budget")), undefined);
});

test("flipping advisory to auto applies the pending model", async () => {
  const ctx = makeCtx();
  const advisory = makeModelRouter(ctx, makeOpt({ modelRouting: "advisory" }), {
    ledger: makeLedger(),
  });
  await advisory.apply({ sessionID: "s7", archetype: "code-review" });
  assert.equal(ctx.switches.length, 0);

  const auto = makeModelRouter(ctx, makeOpt(), { ledger: makeLedger() });
  const result = await auto.apply({ sessionID: "s7", archetype: "code-review" });

  assert.equal(result.switched, true);
  assert.equal(result.modelID, "opencode-go/gemini-4-argon");
  assert.equal(ctx.switches.length, 1);
});

test("missing recommendations fail open with an audit entry", async () => {
  const ctx = makeCtx();
  const ledger = makeLedger();
  const router = makeModelRouter(
    ctx,
    makeOpt({ modelRoutingRecommendations: path.join(DIR, "absent.json") }),
    { ledger },
  );

  const result = await router.apply({ sessionID: "s8", archetype: "code-review" });

  assert.equal(result, null);
  assert.equal(ctx.switches.length, 0);
  assert.equal(ledger.entries.at(-1).kind, "audit");
  assert.equal(ledger.entries.at(-1).audit, "model-route-miss");
});

test("the 5h budget is enforced per model and falls back", async () => {
  const ctx = makeCtx();
  const router = makeModelRouter(ctx, makeOpt(), { ledger: makeLedger() });
  const now = Date.now();
  await ctx.storage.set("model-routing/budget", {
    "opencode-go/gemini-4-argon": Array.from({ length: 8 }, (_, index) => now - index * 1000),
  });

  const resolved = await router.resolve("code-review");

  assert.equal(resolved.modelID, "ollama/kimi-k2.7-code:cloud");
});

test("subagents inherit the session archetype and fall back to the task", async () => {
  const ctx = makeCtx();
  const router = makeModelRouter(ctx, makeOpt(), { ledger: makeLedger() });
  await router.apply({ sessionID: "s4", archetype: "sre-devops" });

  const inherited = await router.resolveForSubagent({ sessionID: "s4" });
  assert.equal(inherited.modelID, "opencode-go/glm-5.3");
  assert.equal(inherited.inherited, true);

  await ctx.storage.set("risk/s5", { task: "review" });
  const derived = await router.resolveForSubagent({ sessionID: "s5" });
  assert.equal(derived.modelID, "opencode-go/gemini-4-argon");
  assert.equal(derived.inherited, false);
});

test("status exposes the payload hash and current session state", async () => {
  const ctx = makeCtx();
  const router = makeModelRouter(ctx, makeOpt(), { ledger: makeLedger() });
  await router.apply({ sessionID: "s6", archetype: "code-review" });

  const status = await router.status("s6");

  assert.equal(status.mode, "auto");
  assert.equal(status.recommendations.catalogue_hash, "abc123");
  assert.equal(status.session.modelID, "opencode-go/gemini-4-argon");
  assert.equal(status.session.applied, true);
});

test("deny ['gemini'] bans gemini models at prompt time (user ban 2026-12-10)", async () => {
  const ctx = makeCtx();
  const router = makeModelRouter(ctx, makeOpt({ modelRoutingDeny: ["gemini"] }), {
    ledger: makeLedger(),
  });

  const resolved = await router.resolve("code-review");
  assert.equal(resolved.modelID, "ollama/kimi-k2.7-code:cloud");

  const bundle = await router.candidates("code-review");
  // Fixture results contain only the gemini row, so under the ban the
  // candidate list is empty (resolve above still fell back to best_local).
  assert.ok(bundle.candidates.every((c) => !c.modelID.toLowerCase().includes("gemini")));
});

test("failover suspects are excluded at prompt time until their TTL expires", async () => {
  const ctx = makeCtx();
  const router = makeModelRouter(ctx, makeOpt(), { ledger: makeLedger() });
  await ctx.storage.set("model-failover/suspects", {
    "opencode-go/gemini-4-argon": Date.now() + 60_000,
  });

  const resolved = await router.resolve("code-review");
  assert.equal(resolved.modelID, "ollama/kimi-k2.7-code:cloud");

  const bundle = await router.candidates("code-review");
  assert.ok(bundle.candidates.every((c) => c.modelID !== "opencode-go/gemini-4-argon"));

  // Expired suspect: the model becomes eligible again.
  await ctx.storage.set("model-failover/suspects", {
    "opencode-go/gemini-4-argon": Date.now() - 1000,
  });
  const revived = await router.resolve("code-review");
  assert.equal(revived.modelID, "opencode-go/gemini-4-argon");
});
