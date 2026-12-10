// Pure model-routing policy. The plugin supplies live data (catalogue, budget,
// session state); everything here is deterministic and testable without ctx.

export const BUDGET_WINDOW_MS = 5 * 60 * 60 * 1000;

export const TASK_ARCHETYPE = Object.freeze({
  fix: "reliable-execution",
  feature: "agentic-execution",
  refactor: "cost-efficient-coding",
  review: "code-review",
  docs: "docs-knowledge-work",
  research: "deep-analysis",
  other: "reliable-execution",
});

export const ARCHETYPES = Object.freeze([
  { id: "deep-analysis", label: "Deep analysis & architecture decisions" },
  { id: "code-review", label: "Code review & real-repo patching" },
  { id: "agentic-execution", label: "Multi-step agentic execution" },
  { id: "long-context-review", label: "Whole-repo / long-document analysis" },
  { id: "docs-knowledge-work", label: "Docs, reports & knowledge work" },
  { id: "multimodal", label: "Multimodal (screenshots, diagrams, images)" },
  { id: "fast-scouting", label: "Fast scouting (cheap quick lookups)" },
  { id: "reliable-execution", label: "Instruction following & reliable adherence" },
  { id: "sre-devops", label: "SRE / DevOps & infrastructure work" },
  { id: "security-audit", label: "Security audit & vulnerability hunting" },
  { id: "scientific-research", label: "Scientific research & quant reasoning" },
  { id: "hallucination-resistant-qa", label: "Factual QA that must abstain rather than guess" },
  { id: "cost-efficient-coding", label: "Cost-efficient coding" },
  { id: "professional-knowledge-work", label: "Legal / medical / regulated knowledge work" },
]);

export const ARCHETYPE_IDS = Object.freeze(ARCHETYPES.map((entry) => entry.id));

// Ordered pick keys per access ceiling. `best` is the top included model, so it
// is safe for every ceiling; the specialised keys come first when requested.
export const ACCESS_PICKS = Object.freeze({
  included: ["best", "best_unlimited", "best_local"],
  subscription: ["best_subscription", "best", "best_unlimited", "best_local"],
  unlimited: ["best_unlimited", "best", "best_local"],
  local: ["best_local"],
});

function safeParse(raw) {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function archetypeEntry(recommendations, id) {
  if (!recommendations) return null;
  if (recommendations.byId instanceof Map) return recommendations.byId.get(id) || null;
  const list = Array.isArray(recommendations.archetypes) ? recommendations.archetypes : [];
  return list.find((entry) => entry && entry.id === id) || null;
}

export function splitModelId(fullId) {
  if (typeof fullId !== "string") return null;
  const slash = fullId.indexOf("/");
  if (slash <= 0 || slash >= fullId.length - 1) return null;
  return { providerID: fullId.slice(0, slash), id: fullId.slice(slash + 1) };
}

export function modelKey(model) {
  if (typeof model === "string") return model;
  if (!model || typeof model !== "object") return "";
  const providerID = model.providerID || model.provider;
  const id = model.id || model.modelID;
  return providerID && id ? `${providerID}/${id}` : "";
}

export function liveModelKeys(models) {
  const list = Array.isArray(models) ? models : Array.isArray(models?.data) ? models.data : [];
  const keys = new Set();
  for (const model of list) {
    const key = modelKey(model);
    if (key) keys.add(key);
  }
  return keys;
}

// A model is free when it declares zero input and output cost at every tier
// (Model.Info.cost is an array of tiers) or its ID carries the "-free" suffix.
// Missing cost metadata is treated as NOT free: unknown price is never assumed
// to be zero. The same applies to "console-*" providers: those are BYOK
// accounts billed by the external provider, and OpenCode reports placeholder
// zero pricing for them (verified live 2026-12-10: every console-* model
// shows 0/0 while first-party/local zeros are genuine). Zero cost on a
// console-* provider therefore means "unknown price", not free — unless the
// model ID itself carries the explicit "-free" suffix.
export function isFreeModel(model) {
  if (!model || typeof model !== "object") return false;
  const id = String(model.id || model.modelID || "");
  if (id.endsWith("-free")) return true;
  const providerID = String(model.providerID || model.provider || "");
  if (providerID.startsWith("console-")) return false;
  const cost = model.cost;
  const tiers = Array.isArray(cost) ? cost : cost && typeof cost === "object" ? [cost] : [];
  if (!tiers.length) return false;
  return tiers.every((tier) => {
    if (!tier || typeof tier !== "object") return false;
    return Number(tier.input ?? 0) === 0 && Number(tier.output ?? 0) === 0;
  });
}

export function freeModelKeys(models) {
  const list = Array.isArray(models) ? models : Array.isArray(models?.data) ? models.data : [];
  const keys = new Set();
  for (const model of list) {
    const key = modelKey(model);
    if (key && isFreeModel(model)) keys.add(key);
  }
  return keys;
}

// Dummy router models defined in the OpenCode config (opencode.json):
// `opencode/auto-router` (modelID alias to a free Zen model) and
// `opencode/auto-router-free`. Selecting one in the UI is the user's explicit
// "route this job for me" signal: prompt-time routing then runs immediately
// (bypassing the switch cooldown), and the -free variant forces free-only
// candidates regardless of the subscription quota guard. Returns "auto",
// "free", or null for any other model. Accepts a session model object
// ({providerID, id}), a full "provider/model" string, or a modelID string.
export function dummyRouterMode(model) {
  if (!model) return null;
  let providerID = "";
  let id = "";
  if (typeof model === "string") {
    const slash = model.indexOf("/");
    providerID = slash >= 0 ? model.slice(0, slash) : "";
    id = slash >= 0 ? model.slice(slash + 1) : model;
  } else if (typeof model === "object") {
    providerID = String(model.providerID || model.provider || "");
    id = String(model.id || "");
    if (!id && typeof model.modelID === "string") {
      const slash = model.modelID.indexOf("/");
      if (!providerID && slash >= 0) providerID = model.modelID.slice(0, slash);
      id = slash >= 0 ? model.modelID.slice(slash + 1) : model.modelID;
    }
  }
  if (providerID !== "opencode" && providerID !== "autorouter") return null;
  if (id === "auto-router") return "auto";
  if (id === "auto-router-free") return "free";
  return null;
}

export function loadRecommendations(raw) {
  const payload = safeParse(raw);
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.archetypes)) return null;
  const byId = new Map();
  for (const entry of payload.archetypes) {
    if (entry && typeof entry.id === "string") byId.set(entry.id, entry);
  }
  if (!byId.size) return null;
  return { payload, byId };
}

export function archetypeChoices(recommendations) {
  return ARCHETYPES.map((meta) => {
    const entry = archetypeEntry(recommendations, meta.id);
    const label = entry?.label || meta.label;
    return { value: meta.id, description: String(label).slice(0, 200) };
  });
}

export function selectArchetype({ archetype, task, agent, hasImages } = {}) {
  if (typeof archetype === "string" && ARCHETYPE_IDS.includes(archetype)) return archetype;
  if (hasImages) return "multimodal";
  const agentId = typeof agent === "string" ? agent.toLowerCase() : "";
  if (agentId.includes("security")) return "security-audit";
  if (agentId.includes("sre") || agentId.includes("devops") || agentId.includes("infra")) {
    return "sre-devops";
  }
  return TASK_ARCHETYPE[task] || "reliable-execution";
}

export function pruneBudget(state, now = Date.now(), windowMs = BUDGET_WINDOW_MS) {
  const next = {};
  for (const [modelID, stamps] of Object.entries(state || {})) {
    if (!Array.isArray(stamps)) continue;
    const fresh = stamps.filter((stamp) => typeof stamp === "number" && now - stamp < windowMs);
    if (fresh.length) next[modelID] = fresh;
  }
  return next;
}

export function budgetUsed(state, modelID, now = Date.now(), windowMs = BUDGET_WINDOW_MS) {
  const stamps = state?.[modelID];
  if (!Array.isArray(stamps)) return 0;
  return stamps.filter((stamp) => typeof stamp === "number" && now >= stamp && now - stamp < windowMs).length;
}

export function recordAssignment(state, modelID, now = Date.now()) {
  const next = { ...(state || {}) };
  if (typeof modelID !== "string" || !modelID) return next;
  const stamps = Array.isArray(next[modelID]) ? next[modelID] : [];
  next[modelID] = [...stamps, now];
  return next;
}

// The subscription quota windows, as served by /api/experimental/usage/limits
// (operationId experimental.usage.limits) under `go`. `percent` is percent
// USED, so remaining is 1 - percent/100.
export const QUOTA_WINDOWS = Object.freeze(["rolling", "weekly", "monthly"]);

export function quotaWindows(go) {
  if (!go || typeof go !== "object") return [];
  const windows = [];
  for (const name of QUOTA_WINDOWS) {
    const row = go[name];
    if (!row || typeof row !== "object") continue;
    const percent = Number(row.percent);
    const remaining = Number.isFinite(percent)
      ? Math.max(0, Math.min(1, (100 - percent) / 100))
      : 1;
    windows.push({
      window: name,
      remaining,
      limited: row.limited === true,
      resetsAt: row.resetsAt,
    });
  }
  return windows;
}

// Windows at or below the remaining-quota floor (or exhausted). A non-empty
// result means the router should fall back to free models only.
export function quotaExceeded(windows, floor) {
  const limit = Number(floor);
  if (!Number.isFinite(limit) || limit <= 0) return [];
  return (Array.isArray(windows) ? windows : []).filter(
    (entry) => entry.limited || entry.remaining <= limit,
  );
}

function liveHas(liveModels, fullId) {
  if (liveModels instanceof Set) return liveModels.has(fullId);
  if (Array.isArray(liveModels)) return liveModels.includes(fullId);
  return false;
}

function pausedHas(paused, fullId, providerID, id) {
  const set = paused instanceof Set ? paused : new Set(Array.isArray(paused) ? paused : []);
  return set.has(fullId) || set.has(id) || set.has(`${providerID}/${id}`);
}

function budgetLimit(budget, fullId, id) {
  if (!budget || typeof budget !== "object") return undefined;
  const entry = budget[fullId] ?? budget[id];
  if (!entry || typeof entry !== "object") return undefined;
  return entry.requestsPer5h ?? entry.requests_per_5h;
}

// Builds a predicate from a list of model IDs. Entries match the full
// "provider/model" key or the bare model ID, so a user can write either.
// The bare ID may itself contain slashes (e.g. lmstudio/openai/gpt-oss-20b
// has bare id "openai/gpt-oss-20b"), so the final path segment also matches.
// With { substring: true } (deny/exclude only), an entry also matches when
// the bare model ID contains it — so deny: ["gemini"] bans every Gemini
// variant on every provider while gemma models (no "gemini" substring)
// stay allowed. Allowlists stay exact-match only.
export function idPredicate(list, { substring = false } = {}) {
  const entries = Array.isArray(list)
    ? list.filter((entry) => typeof entry === "string" && entry)
    : [];
  if (!entries.length) return null;
  const lowered = substring ? entries.map((entry) => entry.toLowerCase()) : null;
  return (fullId, id) =>
    entries.includes(fullId) ||
    entries.includes(id) ||
    entries.includes(String(id).split("/").pop()) ||
    (substring && lowered.some((entry) => String(id).toLowerCase().includes(entry)));
}

// Builds the hard-filter predicate shared by resolveModel() and
// eligibleModels(): live, quota free-only, not paused/suspect, allow/deny,
// and the 5h request budget. Deterministic policy only — no jev here.
function makeUsable({
  liveModels,
  freeModels,
  freeOnly = false,
  budget,
  budgetState,
  paused,
  allow,
  deny,
  exclude,
  now = Date.now(),
  maxBudgetFraction = 0.8,
}) {
  const allowed = idPredicate(allow);
  const denied = idPredicate(deny, { substring: true });
  const excluded = idPredicate(exclude, { substring: true });
  const permitted = (fullId, id) =>
    !(denied && denied(fullId, id)) &&
    !(allowed && !allowed(fullId, id)) &&
    !(excluded && excluded(fullId, id));
  const freeSet =
    freeModels instanceof Set ? freeModels : new Set(Array.isArray(freeModels) ? freeModels : []);
  return (fullId, split) => {
    if (!liveHas(liveModels, fullId)) return false;
    if (freeOnly && !freeSet.has(fullId)) return false;
    if (pausedHas(paused, fullId, split.providerID, split.id)) return false;
    if (!permitted(fullId, split.id)) return false;
    const limit = budgetLimit(budget, fullId, split.id);
    if (Number.isFinite(limit) && limit <= 0) return false;
    if (Number.isFinite(limit) && limit > 0) {
      const cap = Math.max(1, Math.floor(limit * maxBudgetFraction));
      if (budgetUsed(budgetState, fullId, now) >= cap) return false;
    }
    return true;
  };
}

function allArchetypeEntries(recommendations) {
  if (!recommendations) return [];
  if (recommendations.byId instanceof Map) return [...recommendations.byId.values()];
  return Array.isArray(recommendations.archetypes) ? recommendations.archetypes : [];
}

// Best-scored usable rows across every archetype (used only for the quota
// free-only fallback, where the archetype ranking has no free model).
function globalFreeCandidates(recommendations, usable, limit = 10) {
  const byModel = new Map();
  for (const entry of allArchetypeEntries(recommendations)) {
    for (const row of [...(entry?.results || []), ...(entry?.results_paused || [])]) {
      if (!row || typeof row.model_id !== "string") continue;
      const prev = byModel.get(row.model_id);
      if (!prev || Number(row.score ?? 0) > Number(prev.score ?? 0)) byModel.set(row.model_id, row);
    }
  }
  const found = [];
  for (const row of byModel.values()) {
    const split = splitModelId(row.model_id);
    if (!split || !usable(row.model_id, split)) continue;
    found.push({
      modelID: row.model_id,
      providerID: split.providerID,
      id: split.id,
      archetype: null,
      pickKey: "candidate",
      score: typeof row.score === "number" ? row.score : null,
      result: row,
    });
  }
  found.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  return found.slice(0, Math.max(1, limit));
}

export function resolveModel({
  recommendations,
  archetype,
  access = "included",
  liveModels,
  freeModels,
  freeOnly = false,
  budget,
  budgetState,
  paused,
  allow,
  deny,
  exclude,
  walkRanked = false,
  preferred,
  now = Date.now(),
  maxBudgetFraction = 0.8,
}) {
  if (!(liveModels instanceof Set) && !Array.isArray(liveModels)) return null;
  const entry = archetypeEntry(recommendations, archetype);
  if (!entry) return null;
  const picks = entry.picks || {};
  const order = ACCESS_PICKS[access] || ACCESS_PICKS.included;
  const rows = new Map();
  for (const row of [...(entry.results || []), ...(entry.results_paused || [])]) {
    if (row && typeof row.model_id === "string") rows.set(row.model_id, row);
  }
  const allowed = idPredicate(allow);
  const usable = makeUsable({
    liveModels,
    freeModels,
    freeOnly,
    budget,
    budgetState,
    paused,
    allow,
    deny,
    exclude,
    now,
    maxBudgetFraction,
  });

  // Decision-model choice: when jev picked a specific candidate, honour it
  // if it passes every hard filter. The candidate must be one of the models
  // presented to it (a ranked row or a pick), matched by full ID or bare ID.
  if (typeof preferred === "string" && preferred) {
    const presented = new Map();
    for (const row of [...(entry.results || []), ...(entry.results_paused || [])]) {
      if (row && typeof row.model_id === "string") presented.set(row.model_id, row);
    }
    for (const value of Object.values(picks)) {
      if (typeof value === "string" && value && !presented.has(value)) presented.set(value, null);
    }
    const match =
      presented.get(preferred) !== undefined
        ? preferred
        : [...presented.keys()].find((fullId) => {
            const split = splitModelId(fullId);
            return split && (split.id === preferred || split.id.split("/").pop() === preferred);
          });
    if (match) {
      const split = splitModelId(match);
      if (split && usable(match, split)) {
        return {
          modelID: match,
          providerID: split.providerID,
          id: split.id,
          archetype,
          pickKey: "jev-choice",
          result: presented.get(match) || rows.get(match) || null,
          entry,
        };
      }
    }
    // Unusable/absent preference falls through to the deterministic picks.
  }

  // With an allowlist (or a quota fallback), walk the archetype's ranked
  // results so the router lands on the best model the user actually wants
  // instead of falling through to an unrelated pick. Failover also walks:
  // the standard picks may name the very model that just failed.
  if (allowed || freeOnly || walkRanked) {
    for (const row of [...(entry.results || []), ...(entry.results_paused || [])]) {
      if (!row || typeof row.model_id !== "string") continue;
      const split = splitModelId(row.model_id);
      if (!split) continue;
      if (!usable(row.model_id, split)) continue;
      return {
        modelID: row.model_id,
        providerID: split.providerID,
        id: split.id,
        archetype,
        pickKey: allowed ? "allowlist" : walkRanked ? "failover" : "free-quota",
        result: row,
        entry,
      };
    }
    // Quota guard with no free model ranked for this archetype: fall back to
    // the best-scored usable free model anywhere in the recommendations
    // instead of returning null (which would keep the expensive model).
    if (freeOnly) {
      const fallback = globalFreeCandidates(recommendations, usable, 1)[0];
      if (fallback) {
        return {
          modelID: fallback.modelID,
          providerID: fallback.providerID,
          id: fallback.id,
          archetype,
          pickKey: "free-quota-global",
          result: fallback.result,
          entry,
        };
      }
    }
    return null;
  }

  for (const pickKey of order) {
    const fullId = picks[pickKey];
    if (typeof fullId !== "string" || !fullId) continue;
    const split = splitModelId(fullId);
    if (!split) continue;
    if (!usable(fullId, split)) continue;
    return {
      modelID: fullId,
      providerID: split.providerID,
      id: split.id,
      archetype,
      pickKey,
      result: rows.get(fullId) || null,
      entry,
    };
  }
  return null;
}

// Ordered hard-filtered candidates for an archetype, presented to the
// decision model so IT chooses the final model. Same filters as
// resolveModel(); ranking order preserved (results, then results_paused).
export function eligibleModels({
  recommendations,
  archetype,
  liveModels,
  freeModels,
  freeOnly = false,
  budget,
  budgetState,
  paused,
  allow,
  deny,
  exclude,
  limit = 10,
  now = Date.now(),
  maxBudgetFraction = 0.8,
} = {}) {
  if (!(liveModels instanceof Set) && !Array.isArray(liveModels)) return [];
  const entry = archetypeEntry(recommendations, archetype);
  if (!entry) return [];
  const usable = makeUsable({
    liveModels,
    freeModels,
    freeOnly,
    budget,
    budgetState,
    paused,
    allow,
    deny,
    exclude,
    now,
    maxBudgetFraction,
  });
  const seen = new Set();
  const out = [];
  for (const row of [...(entry.results || []), ...(entry.results_paused || [])]) {
    if (!row || typeof row.model_id !== "string" || seen.has(row.model_id)) continue;
    seen.add(row.model_id);
    const split = splitModelId(row.model_id);
    if (!split || !usable(row.model_id, split)) continue;
    out.push({
      modelID: row.model_id,
      providerID: split.providerID,
      id: split.id,
      archetype,
      pickKey: "candidate",
      score: typeof row.score === "number" ? row.score : null,
      result: row,
    });
    if (out.length >= limit) break;
  }
  if (!out.length && freeOnly) {
    return globalFreeCandidates(recommendations, usable, limit).map((c) => ({
      ...c,
      archetype,
    }));
  }
  return out;
}

function fmtNum(value, digits = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(digits) : null;
}

// Concise evidence string for one candidate, shown to the decision model.
// Built only from the recommendation row (plus optional pick badges), so the
// description always matches the underlying data. Forward-compatible with
// cross-referenced ELO fields (row.elo / row.elo_sources) when present.
export function candidateDescription(row, { picks } = {}) {
  if (!row || typeof row !== "object") return "No data";
  const parts = [];
  if (typeof row.score === "number") parts.push(`archetype score ${fmtNum(row.score, 1)}`);
  if (typeof row.elo === "number") {
    const sources = row.elo_sources && typeof row.elo_sources.count === "number" ? `, ${row.elo_sources.count} sources` : "";
    parts.push(`cross-source ELO ${fmtNum(row.elo, 0)}${sources}`);
  }
  if (typeof row.coverage === "number") parts.push(`benchmark coverage ${Math.round(row.coverage * 100)}%`);
  if (typeof row.intelligence_index === "number") parts.push(`intelligence index ${fmtNum(row.intelligence_index, 1)}`);
  const pin = fmtNum(row.price_input_1m, 2);
  const pout = fmtNum(row.price_output_1m, 2);
  if (pin !== null && pout !== null) parts.push(`$${pin}/$${pout} per 1M tokens`);
  if (typeof row.output_speed_tps === "number") parts.push(`${fmtNum(row.output_speed_tps, 0)} tok/s`);
  if (typeof row.context_window === "number" && row.context_window > 0) {
    parts.push(row.context_window >= 1_000_000 ? `${fmtNum(row.context_window / 1_000_000, 1)}M context` : `${Math.round(row.context_window / 1000)}k context`);
  }
  if (row.access) {
    const cap = typeof row.monthly_usd_cap === "number" ? `, $${fmtNum(row.monthly_usd_cap, 0)}/mo cap` : "";
    parts.push(`${row.access}${cap}`);
  }
  if (typeof row.requests_per_5h === "number") parts.push(`${fmtNum(row.requests_per_5h, 0)} req/5h`);
  const bench = row.benchmarks && typeof row.benchmarks === "object" ? Object.entries(row.benchmarks) : [];
  const top = bench
    .filter(([, v]) => typeof v === "number")
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([k, v]) => `${k} ${Math.round(v * 100)}%`);
  if (top.length) parts.push(`strong: ${top.join(", ")}`);
  if (picks && typeof picks === "object") {
    const badges = Object.entries(picks)
      .filter(([, v]) => v === row.model_id)
      .map(([k]) => (k === "best" ? "top ranked" : k.replace(/^best_/, "")));
    if (badges.length) parts.push(badges.join(", "));
  }
  const text = parts.join("; ");
  return text.length > 300 ? `${text.slice(0, 297)}...` : text || "No data";
}

export function shouldSwitch({
  currentArchetype,
  nextArchetype,
  confidence,
  firstPrompt,
  minConfidence = 0.65,
} = {}) {
  if (!nextArchetype) return false;
  if (firstPrompt) return true;
  if (currentArchetype === nextArchetype) return false;
  if (typeof confidence !== "number" || Number.isNaN(confidence)) return true;
  return confidence >= minConfidence;
}

// Keeps the router from re-switching the model more often than the cooldown.
// The first prompt of a session is never on cooldown.
export function switchOnCooldown({
  lastSwitchAt,
  now = Date.now(),
  cooldownMs,
  firstPrompt,
} = {}) {
  if (firstPrompt) return false;
  const cooldown = Number(cooldownMs);
  const last = Number(lastSwitchAt);
  if (!Number.isFinite(cooldown) || cooldown <= 0) return false;
  if (!Number.isFinite(last) || last <= 0) return false;
  return now - last < cooldown;
}
