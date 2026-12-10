// Runtime half of model routing. Reads model-picker's recommendations and plan,
// guards against non-callable models, and applies a switch through the session
// API. All policy decisions live in model-routing.js.

import fs from "node:fs";
import { spawn } from "node:child_process";
import { loadRisk } from "./risk.js";
import { activeSuspects } from "./failover.js";
import {
  archetypeChoices as choicesFor,
  candidateDescription,
  eligibleModels,
  freeModelKeys,
  idPredicate,
  liveModelKeys,
  loadRecommendations,
  pruneBudget,
  quotaExceeded,
  quotaWindows,
  recordAssignment,
  resolveModel,
  selectArchetype,
  shouldSwitch,
  switchOnCooldown,
} from "./model-routing.js";

function readJson(filePath, cache) {
  if (!filePath) return null;
  try {
    const stat = fs.statSync(filePath);
    if (cache.mtimeMs === stat.mtimeMs && cache.data !== null) return cache.data;
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    cache.mtimeMs = stat.mtimeMs;
    cache.data = data;
    return data;
  } catch {
    return cache.data;
  }
}

function planBudgets(raw) {
  const models = raw?.models;
  if (!models || typeof models !== "object") return {};
  const budget = {};
  for (const [id, entry] of Object.entries(models)) {
    if (entry && typeof entry === "object") budget[`opencode-go/${id}`] = entry;
  }
  return budget;
}

function planPaused(raw) {
  const list = Array.isArray(raw?.paused_models) ? raw.paused_models : [];
  return new Set(list.map((id) => (String(id).includes("/") ? String(id) : `opencode-go/${id}`)));
}

export function makeModelRouter(ctx, opt, { ledger, onFailure } = {}) {
  const recCache = { mtimeMs: -1, data: null };
  const planCache = { mtimeMs: -1, data: null };

  function recommendations() {
    return loadRecommendations(readJson(opt.modelRoutingRecommendations, recCache));
  }

  function plan() {
    return readJson(opt.modelRoutingPlan, planCache);
  }

  async function catalogue() {
    try {
      const models = await ctx.model.list();
      return { live: liveModelKeys(models), free: freeModelKeys(models) };
    } catch (error) {
      onFailure?.("model catalogue", error);
      return { live: new Set(), free: new Set() };
    }
  }

  async function liveModels() {
    return (await catalogue()).live;
  }

  // Subscription quota, cached. Source: the server's usage-limits API
  // (experimental.usage.limits) exposed on the plugin context when available,
  // falling back to the local CLI (`opencode api get`) when the context lacks it.
  // A failed read keeps the previous snapshot so routing degrades gracefully.
  const QUOTA_KEY = "model-routing/quota";
  const QUOTA_TTL_MS = 5 * 60 * 1000;

  // Provider-failure suspects, written by the retry-hook failover in index.js.
  // Prompt-time routing must honour them too: otherwise every fresh session
  // re-picks a model that just failed (e.g. google/antigravity-* 403) and
  // burns its first request before failover kicks in. Expired suspects are
  // pruned by activeSuspects(), so a recovered model becomes eligible again.
  const SUSPECTS_KEY = "model-failover/suspects";

  async function suspectExclude(extraExclude) {
    let suspects = {};
    try {
      suspects = (await ctx.storage.get(SUSPECTS_KEY)) || {};
    } catch {
      suspects = {};
    }
    const stored = activeSuspects(suspects);
    const extra = Array.isArray(extraExclude) ? extraExclude : [];
    return [...new Set([...stored, ...extra])];
  }

  async function fetchQuota() {
    const limits = ctx?.experimental?.usage?.limits;
    if (typeof limits === "function") {
      try {
        const response = await limits();
        const go = response?.data?.go ?? response?.go;
        if (go && typeof go === "object") return go;
      } catch (error) {
        onFailure?.("quota limits", error);
      }
    }
    // The plugin context does not expose experimental.usage.limits (verified
    // 2026-12-10), so read the same endpoint through the local CLI.
    try {
      const { execFile } = await import("node:child_process");
      const { promisify } = await import("node:util");
      const { stdout } = await promisify(execFile)(
        "opencode",
        ["api", "get", "/api/experimental/usage/limits"],
        { timeout: 15000 },
      );
      const parsed = JSON.parse(stdout);
      const go = parsed?.data?.go ?? parsed?.go;
      return go && typeof go === "object" ? go : null;
    } catch (error) {
      onFailure?.("quota limits", error);
      return null;
    }
  }

  async function goQuota() {
    let cached = null;
    try {
      cached = await ctx.storage.get(QUOTA_KEY);
    } catch {
      cached = null;
    }
    const fetchedAt = typeof cached?.fetchedAt === "number" ? cached.fetchedAt : 0;
    if (cached && Date.now() - fetchedAt < QUOTA_TTL_MS) return cached.go ?? null;
    const go = await fetchQuota();
    try {
      await ctx.storage.set(QUOTA_KEY, { fetchedAt: Date.now(), go: go ?? cached?.go ?? null });
    } catch {
      // Cache failures only cost an extra read next prompt.
    }
    return go ?? cached?.go ?? null;
  }

  async function sessionState(sessionID) {
    if (!sessionID) return {};
    try {
      return (await ctx.storage.get(`model-routing/${sessionID}`)) || {};
    } catch {
      return {};
    }
  }

  async function quotaState() {
    let freeOnly = false;
    let exceeded = [];
    let windows = [];
    let quotaAvailable = true;
    if (Number(opt.modelRoutingQuotaFloor) > 0) {
      const go = await goQuota();
      quotaAvailable = Boolean(go);
      windows = quotaWindows(go);
      exceeded = quotaExceeded(windows, opt.modelRoutingQuotaFloor);
      freeOnly = exceeded.length > 0;
    }
    return { freeOnly, exceeded, windows, quotaAvailable };
  }

  async function resolve(archetype, access = opt.modelRoutingAccess, extra = {}) {
    const rec = recommendations();
    if (!rec) return null;
    const { live, free } = await catalogue();
    if (!live.size) return null;
    let state = {};
    try {
      state = await ctx.storage.get(opt.modelRoutingBudgetKey);
    } catch {
      state = {};
    }
    const { freeOnly, exceeded, windows, quotaAvailable } = await quotaState();
    const forcedFreeOnly = extra.forceFreeOnly === true;
    const effectiveFreeOnly = freeOnly || forcedFreeOnly;
    const resolved = resolveModel({
      recommendations: rec,
      archetype,
      access,
      liveModels: live,
      freeModels: free,
      freeOnly: effectiveFreeOnly,
      budget: planBudgets(plan()),
      budgetState: pruneBudget(state),
      paused: planPaused(plan()),
      allow: opt.modelRoutingAllow,
      deny: opt.modelRoutingDeny,
      exclude: await suspectExclude(extra.exclude),
      walkRanked: extra.walkRanked,
      preferred: extra.preferred,
      maxBudgetFraction: opt.modelRoutingMaxBudgetFraction,
    });
    if (!resolved) return null;
    return {
      ...resolved,
      freeOnly: effectiveFreeOnly,
      forcedFreeOnly,
      quotaExceeded: exceeded.map((entry) => entry.window),
      quotaAvailable,
      quotaRemaining: windows.map((entry) => `${entry.window} ${Math.round(entry.remaining * 100)}%`).join(", "),
    };
  }

  // Hard-filtered ranked candidates for an archetype, with evidence
  // descriptions, for the decision model to choose the final model from.
  // Deterministic code only filters; the choice itself belongs to jev.
  async function candidates(archetype, extra = {}) {
    const rec = recommendations();
    if (!rec) return null;
    const { live, free } = await catalogue();
    if (!live.size) return null;
    let state = {};
    try {
      state = await ctx.storage.get(opt.modelRoutingBudgetKey);
    } catch {
      state = {};
    }
    const { freeOnly, exceeded, windows, quotaAvailable } = await quotaState();
    const forcedFreeOnly = extra.forceFreeOnly === true;
    const effectiveFreeOnly = freeOnly || forcedFreeOnly;
    const limit = Math.max(1, Number(opt.modelRoutingCandidateLimit) || 10);
    const rows = eligibleModels({
      recommendations: rec,
      archetype,
      access: opt.modelRoutingAccess,
      liveModels: live,
      freeModels: free,
      freeOnly: effectiveFreeOnly,
      budget: planBudgets(plan()),
      budgetState: pruneBudget(state),
      paused: planPaused(plan()),
      allow: opt.modelRoutingAllow,
      deny: opt.modelRoutingDeny,
      exclude: await suspectExclude(extra.exclude),
      limit,
      maxBudgetFraction: opt.modelRoutingMaxBudgetFraction,
    });
    const entry = rec.byId instanceof Map ? rec.byId.get(archetype) : null;
    const picks = entry?.picks || {};
    return {
      archetype,
      freeOnly: effectiveFreeOnly,
      forcedFreeOnly,
      quotaExceeded: exceeded.map((e) => e.window),
      quotaAvailable,
      quotaRemaining: windows.map((e) => `${e.window} ${Math.round(e.remaining * 100)}%`).join(", "),
      candidates: rows.map((row) => ({
        modelID: row.modelID,
        providerID: row.providerID,
        id: row.id,
        score: row.score,
        description: candidateDescription(row.result, { picks }),
      })),
    };
  }

  async function note(modelID) {
    if (!modelID) return;
    const now = Date.now();
    let state = {};
    try {
      state = await ctx.storage.get(opt.modelRoutingBudgetKey);
    } catch {
      state = {};
    }
    await ctx.storage.set(
      opt.modelRoutingBudgetKey,
      recordAssignment(pruneBudget(state, now), modelID, now),
    );
  }

  async function apply({
    sessionID,
    archetype,
    task,
    agent,
    confidence,
    preferredModel,
    preferredConfidence,
    firstPrompt,
    source = "prompt",
    hasImages,
  } = {}) {
    if (!sessionID || opt.modelRouting === "off") return null;
    const nextArchetype = selectArchetype({ archetype, task, agent, hasImages });
    const previous = await sessionState(sessionID);
    const resolved = await resolve(nextArchetype, opt.modelRoutingAccess, {
      preferred: preferredModel,
    });
    if (!resolved) {
      await ledger
        ?.record({
          kind: "audit",
          audit: "model-route-miss",
          sessionID,
          archetype: nextArchetype,
          source,
        })
        .catch(() => {});
      return null;
    }
    const first =
      firstPrompt ?? (!previous.archetype || (opt.modelRouting === "auto" && !previous.applied));
    const lastAt = previous.at ? Date.parse(previous.at) : 0;
    if (
      switchOnCooldown({
        lastSwitchAt: lastAt,
        cooldownMs: opt.modelRoutingSwitchCooldownMs,
        firstPrompt: first,
      })
    ) {
      // Keep the stored archetype untouched so the pending switch still
      // happens once the cooldown expires.
      return { ...resolved, switched: false, reason: "cooldown" };
    }
    // When jev chose the model, its confidence gates the switch; otherwise
    // the archetype confidence does.
    const switchConfidence =
      resolved.pickKey === "jev-choice" && typeof preferredConfidence === "number"
        ? preferredConfidence
        : confidence;
    if (
      !shouldSwitch({
        currentArchetype: previous.archetype,
        nextArchetype,
        confidence: switchConfidence,
        firstPrompt: first,
        minConfidence: opt.modelRoutingMinConfidence,
      })
    ) {
      return { ...resolved, switched: false, reason: "archetype-unchanged" };
    }

    let switched = false;
    const sameModel = Boolean(previous.applied && previous.modelID === resolved.modelID);
    if (opt.modelRouting === "auto" && !sameModel) {
      await ctx.session.switchModel({
        sessionID,
        model: { providerID: resolved.providerID, id: resolved.id },
      });
      await note(resolved.modelID);
      switched = true;
    }
    await ctx.storage.set(`model-routing/${sessionID}`, {
      archetype: nextArchetype,
      modelID: resolved.modelID,
      applied: switched,
      at: new Date().toISOString(),
    });
    await ledger
      ?.record({
        kind: "model-switch",
        audit: source,
        sessionID,
        from: previous.applied ? previous.modelID : undefined,
        to: resolved.modelID,
        archetype: nextArchetype,
        pick: resolved.pickKey,
        modelPickSource: resolved.pickKey === "jev-choice" ? "jev" : "deterministic",
        ...(resolved.pickKey === "jev-choice" && typeof preferredConfidence === "number"
          ? { jevConfidence: preferredConfidence }
          : {}),
        switched,
        ...(resolved.freeOnly
          ? { freeOnly: true, quotaExceeded: resolved.quotaExceeded }
          : {}),
      })
      .catch(() => {});
    return {
      ...resolved,
      switched,
      reason: switched ? "applied" : sameModel ? "model-unchanged" : "advisory",
    };
  }

  // Failover candidate after a provider failure: same model ID on another
  // live provider first (e.g. a different account serving the same model),
  // then the archetype's ranked list with failed/suspect models excluded.
  // Respects allow/deny, paused, budget and the quota-guard free-only rule.
  // Bypasses the switch cooldown: a failure is not routing churn.
  async function failover({ sessionID, failedModelID, exclude = [] } = {}) {
    const state = await sessionState(sessionID);
    let task;
    if (!state.archetype && sessionID) {
      try {
        task = (await loadRisk(ctx, sessionID))?.task;
      } catch {
        task = undefined;
      }
    }
    const archetype = state.archetype || selectArchetype({ task });
    const excluded = [
      ...(typeof failedModelID === "string" && failedModelID ? [failedModelID] : []),
      ...(Array.isArray(exclude) ? exclude : []),
    ];
    if (opt.modelFailoverPreferSameModelOtherProvider !== false && failedModelID) {
      try {
        const bareFailed = String(failedModelID).slice(String(failedModelID).indexOf("/") + 1);
        const { live } = await catalogue();
        // Deny still applies here: a banned model family (e.g. deny
        // ["gemini"]) must never come back via another provider.
        const denied = idPredicate(opt.modelRoutingDeny, { substring: true });
        for (const fullId of live) {
          if (fullId === failedModelID || excluded.includes(fullId)) continue;
          const bare = fullId.slice(fullId.indexOf("/") + 1);
          if (denied && denied(fullId, bare)) continue;
          if (bare === bareFailed) {
            const providerID = fullId.slice(0, fullId.indexOf("/"));
            return {
              modelID: fullId,
              providerID,
              id: bare,
              archetype,
              pickKey: "failover-same-model",
              failover: true,
            };
          }
        }
      } catch (error) {
        onFailure?.("failover same-model lookup", error);
      }
    }
    const resolved = await resolve(archetype, opt.modelRoutingAccess, {
      exclude: excluded,
      walkRanked: true,
    });
    return resolved ? { ...resolved, failover: true } : null;
  }

  async function resolveForSubagent({ sessionID } = {}) {
    const state = await sessionState(sessionID);
    let task;
    if (!state.archetype && sessionID) {
      try {
        task = (await loadRisk(ctx, sessionID))?.task;
      } catch {
        task = undefined;
      }
    }
    const archetype = state.archetype || selectArchetype({ task });
    const resolved = await resolve(archetype);
    return resolved ? { ...resolved, inherited: Boolean(state.archetype) } : null;
  }

  function refreshIfStale() {
    if (opt.modelRouting === "off" || opt.modelRoutingRefresh !== "session") return false;
    try {
      const stat = fs.existsSync(opt.modelRoutingRecommendations)
        ? fs.statSync(opt.modelRoutingRecommendations)
        : null;
      const age = stat ? Date.now() - stat.mtimeMs : Infinity;
      if (age < opt.modelRoutingRefreshMs) return false;
      if (!opt.modelRoutingRefreshScript || !fs.existsSync(opt.modelRoutingRefreshScript)) {
        return false;
      }
      const child = spawn(opt.modelRoutingRefreshScript, ["catalogue"], {
        detached: true,
        stdio: "ignore",
      });
      child.on("error", () => {});
      child.unref();
      return true;
    } catch {
      return false;
    }
  }

  async function status(sessionID) {
    const rec = recommendations();
    let budget = {};
    try {
      budget = pruneBudget(await ctx.storage.get(opt.modelRoutingBudgetKey));
    } catch {
      budget = {};
    }
    return {
      mode: opt.modelRouting,
      access: opt.modelRoutingAccess,
      quotaFloor: opt.modelRoutingQuotaFloor,
      jevChoice: opt.modelRoutingJevChoice !== false,
      candidateLimit: opt.modelRoutingCandidateLimit,
      switchCooldownMs: opt.modelRoutingSwitchCooldownMs,
      failover: opt.modelFailover !== false,
      failoverMaxAttempts: opt.modelFailoverMaxAttempts,
      failoverSuspectTtlMs: opt.modelFailoverSuspectTtlMs,
      recommendations: rec
        ? {
            generated_at: rec.payload.generated_at,
            catalogue_hash: rec.payload.catalogue_hash,
            archetypes: rec.byId.size,
          }
        : null,
      session: sessionID ? await sessionState(sessionID) : null,
      budget,
    };
  }

  return {
    apply,
    archetypeChoices: () => choicesFor(recommendations()),
    candidates,
    failover,
    liveModels,
    note,
    refreshIfStale,
    resolve,
    resolveForSubagent,
    sessionState,
    status,
  };
}
