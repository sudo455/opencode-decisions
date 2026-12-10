import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Plugin } from "@opencode/plugin";
import { makeCache } from "./lib/cache.js";
import { answer, decide } from "./lib/decide.js";
import { makeLedger } from "./lib/ledger.js";
import { ARCHETYPE_IDS, selectArchetype, splitModelId } from "./lib/model-routing.js";
import { makeModelRouter } from "./lib/model-router.js";
import { applyDecision as applyMidTaskDecision, shouldReclassify } from "./lib/agent-midtask.js";
import { DEFAULT_MODEL, ENSEMBLE_MODELS, FALLBACK_MODEL } from "./lib/models.js";
import { loadRisk, saveRisk } from "./lib/risk.js";
import { chooseSubagentAgent } from "./lib/subagent.js";
import {
  SPECIALISTS, catalogItems, handoffInstruction, handoffKey, handoffLedgerFields,
  makeHandoffFrame, newHandoffState, popHandoff, pushHandoff,
  resolveAllowlists, roleFitQuestions, selectRoleFit, validateHandoffState,
} from "./lib/handoff.js";
import {
  applyGateFailure, approvalMessage, categoryEffect, gateCategoryForEvent,
  riskProbability, shellGuard, shouldGate, toolReassessment, toolResultAudit,
} from "./lib/workflow.js";
import { Decisions } from "./rpc.js";

// Model-routing options can be overridden without registering the plugin in
// opencode.json: ~/.config/opencode/decisions-model-routing.json is merged
// between these defaults and ctx.options.
const DEFAULT_OPTIONS = {
  enabled: true,
  modelID: DEFAULT_MODEL.id,
  timeoutMs: 6000,
  highRisk: 0.6,
  mediumRisk: 0.3,
  maxChoices: 12,
  toolDecide: true,
  commandDecide: true,
  ledger: true,
  ledgerLimit: 50,
  riskGate: true,
  leastPrivilege: false,
  restrictedTools: ["write", "edit", "patch"],
  sensitiveTools: ["write", "edit", "patch", "bash"],
  clarify: true,
  clarifyThreshold: 0.7,
  ensemble: true,
  ensembleModels: ENSEMBLE_MODELS,
  fallbackModelID: FALLBACK_MODEL,
  rpc: true,
  rpcTimeoutMs: 6000,
  switchTool: true,
  // Routing controls. Legacy `agentAllowlist` is migrated in setup() to the
  // auto/switch lists; explicit new lists always win.
  agentAllowlist: ["plan", "build"],
  autoAgentAllowlist: undefined,
  switchAgentAllowlist: undefined,
  subagentAllowlist: undefined,
  handoffPolicy: true,
  roleFitPolicy: true,
  roleFitMaxDepth: 4,
  agentFallback: true,
  highRiskAgent: "plan",
  lowRiskAgent: "build",
  decisionCache: true,
  decisionCacheMs: 60000,
  contextPolicy: true,
  compactionPolicy: true,
  retryPolicy: true,
  postTaskGate: false,
  postTaskGateMs: 60000,
  retryDecisionMs: 1200,
  retryConfidence: 0.6,
  // Provider-failure failover: on provider-classified failures (ECONNREFUSED,
  // timeout, 429/5xx, queue limits), stop retrying the same account after
  // `modelFailoverMaxAttempts` tries, mark provider/model suspect for the
  // TTL, and switch the session to the next candidate model. 0/false opt-out
  // via config: set modelFailoverMaxAttempts to a large number to effectively
  // keep the old retry-only behavior.
  modelFailover: true,
  modelFailoverMaxAttempts: 2,
  modelFailoverSuspectTtlMs: 15 * 60 * 1000,
  modelFailoverPreferSameModelOtherProvider: true,
  // Auto-resume: after a failover switch, send a synthetic "continue" into
  // the session so the new model resumes the task without the user having
  // to re-prompt (switchModel alone only applies from the next request,
  // and the failed turn otherwise just dies). Episode-capped at
  // modelFailoverAutoResumeMax resumes per window per session so a
  // flapping provider cannot loop synthetic turns forever. Set
  // modelFailoverAutoResume: false to switch models without resuming.
  modelFailoverAutoResume: true,
  modelFailoverAutoResumeMax: 3,
  modelFailoverAutoResumeWindowMs: 10 * 60 * 1000,
  failureMode: "open",
  subagentDecision: true,
  subagentMaxChoices: 12,
  workflowGates: true,
  gateCategories: ["deploy", "destructive", "credentials", "publish"],
  approvalEffect: "ask",
  shellTimeoutCapMs: 600000,
  shellEnv: {},
  afterToolAudit: true,
  generatePolicy: true,
  // AOEF Stage D additions. Defaults preserve existing behavior except the
  // deterministic floor, which gates only narrow high-impact targets.
  deterministicFloor: true,
  // Authorized AOEF remediation (P0): high-impact workflow categories are
  // denied outright; advisory-only risk tiers still ask for human approval.
  categoryEffect: {
    destructive: "deny",
    credentials: "deny",
    deploy: "deny",
    publish: "deny",
    "risk-floor": "ask",
    risk: "ask",
  },
  gateFailClosed: true,
  riskReassess: false,
  // Decision-driven delegation with least-privilege contracts.
  delegationPolicy: true,
  delegationHighRisk: 0.9,
  delegationLowRisk: 0.2,
  // Model routing. `advisory` recommends from model-picker's payload; `auto`
  // also switches the session model (effective from the next request).
  modelRouting: "advisory",
  modelRoutingAccess: "included",
  // Optional model filters for routing. `modelRoutingAllow` (when non-empty)
  // restricts the router to those models; `modelRoutingDeny` always excludes.
  // Entries match "provider/model" or the bare model ID.
  modelRoutingAllow: [],
  modelRoutingDeny: [],
  modelRoutingMinConfidence: 0.65,
  modelRoutingArchetypeQuestion: true,
  modelRoutingSubagents: true,
  modelRoutingSwitchTool: true,
  modelRoutingRefresh: "session",
  modelRoutingRefreshMs: 6 * 60 * 60 * 1000,
  modelRoutingMaxBudgetFraction: 0.8,
  // Subscription quota floor: fraction of each opencode-go window (5h/7d/30d)
  // that must remain. When any window is at or below it (or exhausted),
  // routing falls back to free models only. 0 disables the guard.
  modelRoutingQuotaFloor: 0.35,
  // Minimum time between model switches within a session. 0 disables it.
  modelRoutingSwitchCooldownMs: 10 * 60 * 1000,
  // Decision-model model choice: after jev picks the archetype, a second
  // decide() call lets jev choose the final model among the hard-filtered
  // eligible candidates (live, not paused, allow/deny/quota/budget passing).
  // Low confidence or an unusable choice falls back to deterministic picks.
  modelRoutingJevChoice: true,
  modelRoutingCandidateLimit: 10,
  modelRoutingBudgetKey: "model-routing/budget",
  // Loop guard: detect repeated tool calls with no progress (same outcome and
  // output). Retries after failure and repeats broken by an edit are allowed.
  loopGuard: true,
  loopGuardWindow: 12,
  loopGuardThreshold: 3,
  loopGuardMaxRetries: 3,
  loopGuardSimilarity: 0.8,
  modelRoutingRecommendations: path.join(
    os.homedir(),
    "Projects",
    "model-picker",
    "data",
    "recommendations.json",
  ),
  modelRoutingPlan: path.join(
    os.homedir(),
    "Projects",
    "model-picker",
    "data",
    "opencode-go-plan.json",
  ),
  modelRoutingRefreshScript: path.join(
    os.homedir(),
    "Projects",
    "model-picker",
    "refresh.sh",
  ),
  // Mid-task agent re-classification. When on, the plugin periodically
  // re-asks the decision model which agent is best for the next step,
  // and switches the session agent if confidence is high enough. The
  // per-prompt agent switch at admission is independent of this flag.
  agentRoutingMidTask: false,
  agentRoutingMidTaskEvery: 5,
  agentRoutingMidTaskTriggerTools: ["shell", "write", "edit", "subagent"],
  agentRoutingMidTaskMinConfidence: 0.65,
};

const TASK_TYPES = ["fix", "feature", "refactor", "review", "docs", "research", "other"];

const TASK_GUIDANCE = {
  fix: "Reproduce first, find root cause, apply one minimal fix, then verify it.",
  feature: "Clarify acceptance criteria, implement in small steps, verify each step.",
  refactor: "Preserve behavior, keep changes mechanical, verify with existing tests.",
  review: "Read before judging, cite concrete evidence, separate real bugs from cosmetic issues.",
  docs: "Verify against the codebase; inline source material when the doc must stand alone.",
  research: "Research before acting, cite sources, write findings back to memory.",
  other: "State assumptions, verify them, then proceed with the smallest safe change.",
};

const VERIFY_GUIDANCE = {
  quick: "Quick verification is sufficient: lint or a single targeted check.",
  standard: "Standard verification: lint + relevant tests + a live probe where applicable.",
  thorough: "Thorough verification: multiple independent passes, including deploy/runtime state and rollback path.",
};

function policyText(record) {
  const verification = VERIFY_GUIDANCE[record?.verification] || VERIFY_GUIDANCE.quick;
  const lines = [
    '<opencode-decisions-policy>',
    `Task: ${record?.task || "other"}; risk: ${typeof record?.probability === "number" ? record.probability.toFixed(2) : "unknown"}`,
    `Verification: ${verification}`,
  ];
  if (record?.needsReview) lines.push("Multiple decision models disagreed: obtain human review before high-impact actions.");
  lines.push('</opencode-decisions-policy>');
  return lines.join("\n");
}

function lastAssistantText(messages) {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    const role = message?.info?.role || message?.role || message?.type;
    if (role !== "assistant") continue;
    const parts = message.parts || message.content || message?.info?.parts || [];
    const text = (Array.isArray(parts) ? parts : [])
      .map((part) => part?.text || part?.content?.text || "")
      .filter(Boolean)
      .join("\n");
    if (text) return text.slice(0, 2500);
  }
  return "";
}

function first(answers, name) {
  return answer(answers, name);
}

function label(list, id) {
  const item = list.find((entry) => entry.id === id || entry.name === id);
  return item?.name || item?.id || id;
}

const RPC_TOKENS_FILE = path.join(os.homedir(), ".config", "opencode", "decisions-rpc-tokens.json");
const MODEL_ROUTING_CONFIG_FILE = path.join(
  os.homedir(),
  ".config",
  "opencode",
  "decisions-model-routing.json",
);

function loadModelRoutingConfig() {
  try {
    const parsed = JSON.parse(fs.readFileSync(MODEL_ROUTING_CONFIG_FILE, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function loadRpcTokens() {
  try {
    const parsed = JSON.parse(fs.readFileSync(RPC_TOKENS_FILE, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(([, value]) => typeof value === "string" && value.length > 0),
    );
  } catch {
    return {};
  }
}

function tokenMatches(tokens, presented) {
  if (typeof presented !== "string" || presented.length === 0) return false;
  const presentedBytes = Buffer.from(presented, "utf8");
  return Object.values(tokens).some((expected) => {
    const expectedBytes = Buffer.from(expected, "utf8");
    return (
      expectedBytes.length === presentedBytes.length &&
      crypto.timingSafeEqual(expectedBytes, presentedBytes)
    );
  });
}

function withDeadline(promise, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    let timer;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new Error("cancelled"));
    };
    timer = setTimeout(() => {
      cleanup();
      reject(new Error("decision timed out"));
    }, timeoutMs);
    signal?.addEventListener?.("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

function toolQuestion(input) {
  const question = typeof input.question === "string" ? input.question.trim() : "";
  if (!question) return undefined;
  const type = input.type || "predicate";
  if (type === "choice") {
    const choices = Array.isArray(input.choices) && input.choices.length ? input.choices : ["yes", "no"];
    return {
      type: "choice",
      name: "answer",
      instructions: question,
      choices: choices.map((value) => ({ value, description: value })),
    };
  }
  if (type === "score") {
    const levels = Array.isArray(input.levels) && input.levels.length ? input.levels : ["low", "medium", "high"];
    return {
      type: "score",
      name: "answer",
      instructions: question,
      levels: levels.map((labelText) => ({ label: labelText })),
    };
  }
  return { type: "predicate", name: "answer", instructions: question };
}

async function ensemble(ctx, opt, input, questions, ledger, cache, sessionID) {
  const settled = await Promise.allSettled(
    opt.ensembleModels.map((id) =>
      decide(ctx, {
        model: { providerID: "opencode", id },
        input,
        questions,
        timeoutMs: opt.timeoutMs,
        ledger,
        cache,
        meta: { kind: "ensemble", sessionID, modelID: id },
      }),
    ),
  );

  const views = settled.map((result, index) => ({
    modelID: opt.ensembleModels[index],
    answers: result.status === "fulfilled" ? result.value.answers : [],
    error: result.status === "rejected" ? String(result.reason?.message || result.reason) : undefined,
  }));

  const risks = views
    .map((view) => first(view.answers, "risk")?.probability)
    .filter((value) => typeof value === "number");
  const tasks = views.map((view) => first(view.answers, "task_type")?.choice).filter(Boolean);

  const riskSpread = risks.length > 1 ? Math.max(...risks) - Math.min(...risks) : 0;
  const boundarySplit =
    risks.some((value) => value >= opt.highRisk) && risks.some((value) => value < opt.highRisk);
  const disagree = riskSpread > 0.2 || boundarySplit || new Set(tasks).size > 1;

  return {
    disagree,
    summary: views.map((view) => ({
      modelID: view.modelID,
      risk: first(view.answers, "risk")?.probability,
      task: first(view.answers, "task_type")?.choice,
      error: view.error,
    })),
  };
}

export default Plugin.define({
  id: "opencode-decisions",
  async setup(ctx) {
    const opt = {
      ...DEFAULT_OPTIONS,
      ...loadModelRoutingConfig(),
      ...(ctx.options || {}),
    };
    if (opt.enabled === false) return;

    const routing = resolveAllowlists(opt);
    if (routing.migration.length) {
      console.warn(`[opencode-decisions] migrating agent routing: ${routing.migration.join(", ")}`);
    }

    const ledger = makeLedger(ctx, opt.ledger);
    const cache = makeCache(ctx, opt.decisionCache, opt.decisionCacheMs);
    const cleanups = [];

    const onFailure = (scope, error) => {
      const message = error?.message || String(error);
      console.warn(`[opencode-decisions] ${scope} failed ${opt.failureMode}:`, message);
      if (opt.failureMode === "closed") {
        return `<opencode-decisions-failure scope="${scope}">Decision subsystem unavailable (${scope}); exercise heightened caution.</opencode-decisions-failure>`;
      }
      return "";
    };

    const modelRouter = makeModelRouter(ctx, opt, { ledger, onFailure });
    modelRouter.refreshIfStale();

    // Keep the decision-model list current. The configured primary wins when
    // it is still live; otherwise fall back to the first live decision model.
    try {
      const listed = await ctx.model.list({ types: ["decision"] });
      const live = (listed?.data || []).map((model) => model.id).filter(Boolean);
      if (live.length) {
        if (!live.includes(opt.modelID)) opt.modelID = live[0];
        const configured = Array.isArray(opt.ensembleModels) ? opt.ensembleModels : [];
        opt.ensembleModels = [
          ...configured.filter((id) => live.includes(id)),
          ...live.filter((id) => !configured.includes(id)),
        ].slice(0, 3);
      }
    } catch {
      // Catalog unavailable: keep the configured defaults.
    }

    if (opt.rpc !== false) {
      const rpcTokens = loadRpcTokens();
      const decisionModels = async () => {
        const listed = await ctx.model.list({ types: ["decision"] });
        return (listed?.data || []).map((model) => ({
          providerID: model.providerID,
          id: model.id,
          name: model.name || model.id,
        }));
      };

      await ctx.rpc.register(Decisions, {
        choose: async (input, context) => {
          if (!tokenMatches(rpcTokens, input.token)) {
            return context.error("unauthorized", "Invalid RPC token", {
              reason: "missing_or_invalid_token",
            });
          }
          if (context.signal?.aborted) {
            return context.error("decision_failed", "Request cancelled", { reason: "cancelled" });
          }

          const providerID =
            typeof input.providerID === "string" && input.providerID
              ? input.providerID
              : DEFAULT_MODEL.providerID;
          const id = typeof input.model === "string" && input.model ? input.model : opt.modelID;

          if (id !== opt.modelID || providerID !== DEFAULT_MODEL.providerID) {
            try {
              const available = await decisionModels();
              if (
                available.length &&
                !available.some((model) => model.id === id && model.providerID === providerID)
              ) {
                return context.error("unsupported_model", "Not a decision model", {
                  model: `${providerID}/${id}`,
                });
              }
            } catch {
              // Catalog unavailable: let the endpoint decide.
            }
          }

          if (
            typeof input.question !== "string" ||
            !input.question.trim() ||
            !Array.isArray(input.choices) ||
            input.choices.length < 2 ||
            input.choices.length > 20
          ) {
            return context.error("decision_failed", "Invalid request", { reason: "invalid_input" });
          }

          try {
            const result = await withDeadline(
              ctx.experimental.generate.decisions({
                model: { providerID, id },
                input: [{ type: "text", text: typeof input.state === "string" ? input.state : "" }],
                questions: [
                  {
                    type: "choice",
                    name: "tool",
                    instructions: input.question,
                    choices: input.choices.map((value) => ({ value, description: value })),
                  },
                ],
              }),
              opt.rpcTimeoutMs,
              context.signal,
            );
            const picked = answer(result?.answers, "tool");
            if (typeof picked?.choice !== "string" || !input.choices.includes(picked.choice)) {
              return context.error("decision_failed", "Decision returned an invalid choice", {
                reason: "invalid_choice",
              });
            }
            return {
              choice: picked.choice,
              model: id,
              confidence: typeof picked.confidence === "number" ? picked.confidence : 0,
              probabilities: Array.isArray(picked.probabilities) ? picked.probabilities : [],
            };
          } catch (error) {
            return context.error("decision_failed", "Decision call failed", {
              reason: error?.message || String(error),
            });
          }
        },
        models: async (input, context) => {
          if (!tokenMatches(rpcTokens, input.token)) {
            return context.error("unauthorized", "Invalid RPC token", {
              reason: "missing_or_invalid_token",
            });
          }
          try {
            return { models: await decisionModels() };
          } catch (error) {
            return context.error("decision_failed", "Model catalog unavailable", {
              reason: error?.message || String(error),
            });
          }
        },
        ledger: async (input, context) => {
          if (!tokenMatches(rpcTokens, input.token)) {
            return context.error("unauthorized", "Invalid RPC token", {
              reason: "missing_or_invalid_token",
            });
          }
          try {
            return await ledger.query({
              kind: input.kind,
              audit: input.audit,
              limit: input.limit,
              since: input.since,
              until: input.until,
            });
          } catch (error) {
            return context.error("ledger_failed", "Ledger unavailable", {
              reason: error?.message || String(error),
            });
          }
        },
        stats: async (input, context) => {
          if (!tokenMatches(rpcTokens, input.token)) {
            return context.error("unauthorized", "Invalid RPC token", {
              reason: "missing_or_invalid_token",
            });
          }
          try {
            return await ledger.stats();
          } catch (error) {
            return context.error("ledger_failed", "Ledger stats unavailable", {
              reason: error?.message || String(error),
            });
          }
        },
      });
    }

    let agents = [];
    let catalogAgents = [];
    let skills = [];
    try {
      const catalog = catalogItems(await ctx.agent.list()).filter((agent) => agent && !agent.hidden);
      catalogAgents = catalog;
      agents = catalog.filter(
        (agent) =>
          (agent.mode === "all" || agent.mode === "primary") &&
          routing.auto.includes(agent.id),
      );
    } catch (error) {
      console.warn("[opencode-decisions] agent list unavailable:", error?.message || error);
    }
    try {
      skills = catalogItems(await ctx.skill.list()).filter((skill) => skill && skill.id);
    } catch (error) {
      console.warn("[opencode-decisions] skill list unavailable:", error?.message || error);
    }

    const agentChoices = [
      { value: "keep", description: "Keep the current agent" },
      ...agents.map((agent) => ({
        value: agent.id,
        description: agent.description || `Agent: ${agent.name || agent.id}`,
      })),
    ];
    const specialistTargets = SPECIALISTS.filter(
      (id) =>
        routing.switch.includes(id) &&
        catalogAgents.some((agent) => agent.id === id && agent.mode === "all"),
    );

    // Authoritative per-agent lookup: use ctx.agent.get rather than trusting a
    // setup-time list snapshot, which can be stale after agent discovery.
    const agentAvailable = async (id, requireAll = false) => {
      if (typeof id !== "string" || !id) return false;
      try {
        const response = await ctx.agent.get({ agentID: id });
        const agent = response && typeof response === "object" && !Array.isArray(response) && response.data
          ? response.data
          : response;
        if (agent && !agent.hidden && (!requireAll || agent.mode === "all")) return true;
      } catch {
        // Fall through to the live list, then the setup snapshot.
      }
      let live = catalogAgents;
      try {
        live = catalogItems(await ctx.agent.list());
      } catch (error) {
        console.warn("[opencode-decisions] live agent catalog lookup failed:", error?.message || error);
      }
      return live.some((agent) => agent.id === id && !agent.hidden && (!requireAll || agent.mode === "all"));
    };

    const skillChoices = [
      { value: "none", description: "No skill" },
      ...skills.slice(0, opt.maxChoices).map((skill) => ({
        value: skill.id,
        description: skill.description || `Skill: ${skill.name || skill.id}`,
      })),
    ];
    const archetypeChoices =
      opt.modelRouting !== "off" && opt.modelRoutingArchetypeQuestion
        ? modelRouter.archetypeChoices()
        : [];

    await ctx.session.hook("prompt", async (event) => {
      // One-time routing info per session
      if (opt.modelRouting !== "off") {
        try {
          const { writeRoutingInfo } = await import("./lib/routing-info.js");
          await writeRoutingInfo({ ctx, sessionID: event.sessionID });
        } catch {
          // non-fatal: routing info is informational only
        }
      }

      const prompt = event.prompt || {};
      const described = [
        typeof prompt.text === "string" ? prompt.text.slice(0, 4000) : "",
        Array.isArray(prompt.files) && prompt.files.length
          ? `Attachments: ${prompt.files.map((file) => file.name || file.uri).join(", ")}`
          : "",
        Array.isArray(prompt.agents) && prompt.agents.length
          ? `Agent mentions: ${prompt.agents.map((agent) => agent.name).join(", ")}`
          : "",
      ]
        .filter(Boolean)
        .join("\n\n");

      const questions = [
        {
          type: "choice",
          name: "task_type",
          instructions: "What kind of work is this prompt asking for?",
          choices: TASK_TYPES.map((value) => ({ value, description: value })),
        },
        {
          type: "predicate",
          name: "risk",
          instructions:
            "Does this involve deployment, production configuration, credentials, data migration, or destructive operations?",
          criteria: {
            true: "High-impact or irreversible work",
            false: "Local, reversible work",
          },
        },
        {
          type: "choice",
          name: "agent",
          instructions:
            "Which agent is best suited to carry out this request? Choose 'plan' when the request needs design decisions, a multi-step approach, or high-risk/irreversible changes that should be planned before editing. Choose 'build' for straightforward implementation, fixes, small edits and shell mutations. Choose a specialist when the request is purely research, code review, security audit, acceptance verification or documentation checking: researcher, code-reviewer, security-auditor, qa-verifier and documentation-reviewer are READ-ONLY and cannot write files. Pick the specialist for the read-only phase; the router will switch to build autonomously when edits are needed.",
          choices: agentChoices,
        },
        {
          type: "choice",
          name: "skill",
          instructions: "Which available skill, if any, fits this request?",
          choices: skillChoices,
        },
        ...(archetypeChoices.length
          ? [
              {
                type: "choice",
                name: "archetype",
                instructions: [
                  "Which job archetype best describes this prompt? This selects the model.",
                  "Archetypes:",
                  ...archetypeChoices.map((c) => `  - ${c.value}: ${c.description}`),
                  "Pick the closest match. If unsure, choose 'reliable-execution'.",
                ].join("\n"),
                choices: archetypeChoices,
              },
            ]
          : []),
      ];
      if (opt.clarify) {
        questions.push({
          type: "predicate",
          name: "ambiguous",
          instructions: "Is the request missing essential details needed to act safely?",
          criteria: {
            true: "Key details are missing",
            false: "The request is clear enough",
          },
        });
      }
      if (opt.roleFitPolicy && specialistTargets.length && event.agent) {
        questions.push(...roleFitQuestions(specialistTargets));
      }

      try {
        const result = await decide(ctx, {
          model: { providerID: "opencode", id: opt.modelID },
          input: [{ type: "text", text: described }],
          questions,
          timeoutMs: opt.timeoutMs,
          ledger,
          cache,
          meta: { kind: "prompt", sessionID: event.sessionID },
        });

        const answers = result.answers;
        const taskAnswer = first(answers, "task_type");
        const riskAnswer = first(answers, "risk");
        const agentAnswer = first(answers, "agent");
        const skillAnswer = first(answers, "skill");
        const archetypeAnswer = first(answers, "archetype");
        const ambiguousAnswer = first(answers, "ambiguous");

        const task = TASK_TYPES.includes(taskAnswer?.choice) ? taskAnswer.choice : "other";
        const probability = riskProbability(riskAnswer);
        const verification =
          probability >= opt.highRisk
            ? "thorough"
            : probability >= opt.mediumRisk
              ? "standard"
              : "quick";

        let chosenAgent =
          typeof agentAnswer?.choice === "string" && agentAnswer.choice !== "keep"
            ? agentAnswer.choice
            : undefined;
        let agentSource = "decision model";
        if (
          (!chosenAgent || !agents.some((agent) => agent.id === chosenAgent)) &&
          opt.agentFallback
        ) {
          chosenAgent = probability >= opt.highRisk ? opt.highRiskAgent : opt.lowRiskAgent;
          if (agents.some((agent) => agent.id === chosenAgent)) {
            agentSource = "risk fallback";
          } else {
            chosenAgent = undefined;
          }
        }
        const chosenSkill =
          typeof skillAnswer?.choice === "string" && skillAnswer.choice !== "none"
            ? skillAnswer.choice
            : undefined;

        let ensembleResult;
        if (opt.ensemble && probability >= opt.highRisk) {
          ensembleResult = await ensemble(
            ctx,
            opt,
            [{ type: "text", text: described }],
            questions,
            ledger,
            cache,
            event.sessionID,
          );
        }

        await saveRisk(ctx, event.sessionID, {
          probability,
          task,
          verification,
          needsReview: Boolean(ensembleResult?.disagree),
        });

        let handoffNotice = "";
        if (opt.handoffPolicy && specialistTargets.length && event.sessionID) {
          const fit = selectRoleFit(answers, specialistTargets);
          const from = typeof event.agent === "string" && event.agent ? event.agent : undefined;
          if (fit.target && from && fit.target !== from) {
            try {
              const key = handoffKey(event.sessionID);
              const existing = await ctx.storage.get(key);
              const originalText = typeof prompt.text === "string" ? prompt.text.slice(0, 1000) : "";
              const frame = makeHandoffFrame({
                from,
                to: fit.target,
                responsibility: `${task} specialist takeover`,
                objective: originalText,
                task,
                phase: "role-fit takeover",
                constraints: "Respect AOEF Authority Matrix and all user constraints already established in this session.",
                authorization: "No authority expansion; no approval bypass; no consequential operation authorized by this handoff.",
                facts: [`risk=${probability.toFixed(2)}`, `verification=${verification}`],
                evidence: ["opencode-decisions prompt classification"],
                decisions: [],
                files: [],
                completed: [],
              });
              const pushed = pushHandoff(existing, frame, opt.roleFitMaxDepth);
              if (pushed.error) {
                handoffNotice = `Specialist handoff suppressed: ${pushed.error}`;
              } else {
                await ctx.storage.set(key, pushed.state);
                await ctx.session.switchAgent({ sessionID: event.sessionID, agent: fit.target });
                await ctx.session.instructions.entry.put({
                  sessionID: event.sessionID,
                  key: "opencode-decisions-handoff",
                  value: handoffInstruction(pushed.state, pushed.frame),
                });
                await ledger.record({
                  kind: "audit",
                  audit: "handoff-open",
                  sessionID: event.sessionID,
                  ...handoffLedgerFields(pushed.frame),
                });
                handoffNotice = `Specialist ${fit.target} took over this session (role fit ${fit.confidence.toFixed(2)}). Return with decisions.return_to_owner.`;
              }
            } catch (error) {
              const notice = onFailure("handoff", error);
              if (notice) handoffNotice = notice;
            }
          }
        }

        let routed;
        let routingNotice = "";
        let quotaNotice = "";
        if (opt.modelRouting !== "off" && event.sessionID) {
          try {
            const hasImages =
              Array.isArray(prompt.files) &&
              prompt.files.some(
                (file) =>
                  /^image\//i.test(file?.mime || file?.type || "") ||
                  /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(file?.name || ""),
              );
            // Phase 2 of model choice: deterministic code hard-filters the
            // candidates (live/paused/allow-deny/quota/budget); jev then
            // picks the final model. resolveModel() in apply() re-validates
            // every filter, so a jev choice can never bypass them.
            let preferredModel;
            let preferredConfidence;
            if (opt.modelRoutingJevChoice !== false) {
              try {
                const effectiveArchetype = selectArchetype({
                  archetype: archetypeAnswer?.choice,
                  task,
                  agent: chosenAgent,
                  hasImages,
                });
                const bundle = await modelRouter.candidates(effectiveArchetype);
                const cands = bundle?.candidates || [];
                if (cands.length > 1) {
                  const choiceResult = await decide(ctx, {
                    model: { providerID: "opencode", id: opt.modelID },
                    input: [
                      {
                        type: "text",
                        text: `${described}\n\nJob archetype: ${effectiveArchetype}${bundle.freeOnly ? " (quota guard: free models only)" : ""}`,
                      },
                    ],
                    questions: [
                      {
                        type: "choice",
                        name: "model",
                        instructions:
                          "Which model is best for this job? Consider archetype score, cross-source ELO, coverage, price, speed, context window, subscription caps and request budgets. Prefer a model that is strong for the archetype without wasting an expensive cap on a simple job.",
                        choices: cands.map((c) => ({
                          value: c.modelID,
                          description: `${c.modelID} — ${c.description}`,
                        })),
                      },
                    ],
                    timeoutMs: opt.timeoutMs,
                    ledger,
                    cache,
                    meta: { kind: "model-choice", sessionID: event.sessionID },
                  });
                  const modelAnswer = first(choiceResult.answers, "model");
                  const conf = modelAnswer?.confidence;
                  if (
                    typeof modelAnswer?.choice === "string" &&
                    typeof conf === "number" &&
                    conf >= opt.modelRoutingMinConfidence
                  ) {
                    preferredModel = modelAnswer.choice;
                    preferredConfidence = conf;
                  }
                }
              } catch (error) {
                onFailure("decision-model model choice", error);
                // Fall through: apply() resolves deterministically.
              }
            }
            routed = await modelRouter.apply({
              sessionID: event.sessionID,
              archetype: archetypeAnswer?.choice,
              confidence: archetypeAnswer?.confidence,
              task,
              agent: chosenAgent,
              hasImages,
              preferredModel,
              preferredConfidence,
              source: "prompt",
            });
            if (routed) {
              const pickNote = routed.pickKey === "jev-choice" ? " — picked by decision model" : "";
              if (opt.modelRouting === "auto") {
                routingNotice = routed.switched
                  ? `Model selected by model-picker: ${routed.modelID}; effective from the next request.${pickNote}`
                  : `Model kept by model-picker: ${routed.modelID}.${pickNote}`;
              } else {
                routingNotice = `Model recommended by model-picker: ${routed.modelID}. Set modelRouting=auto to apply it.${pickNote}`;
              }
              if (Number(opt.modelRoutingQuotaFloor) > 0) {
                if (routed.freeOnly) {
                  quotaNotice = `Quota guard: free models only (${routed.quotaExceeded.join(", ")} at or below the ${Math.round(opt.modelRoutingQuotaFloor * 100)}% floor; remaining ${routed.quotaRemaining}).`;
                } else if (routed.quotaAvailable === false) {
                  quotaNotice = "Quota guard: subscription usage limits unavailable; routing unrestricted.";
                } else if (routed.quotaRemaining) {
                  quotaNotice = `Quota guard: within limits (${routed.quotaRemaining} left).`;
                }
              }
            }
          } catch (error) {
            const notice = onFailure("model routing", error);
            if (notice) routingNotice = notice;
          }
        }

        const lines = [
          `<opencode-decisions task="${task}" risk="${probability.toFixed(2)}" verification="${verification}">`,
          `Task guidance: ${TASK_GUIDANCE[task]}`,
          `Verification: ${VERIFY_GUIDANCE[verification]}`,
        ];

        if (chosenAgent && agents.some((agent) => agent.id === chosenAgent)) {
          if (!Array.isArray(prompt.agents) || prompt.agents.length === 0) {
            await ctx.session.switchAgent({ sessionID: event.sessionID, agent: chosenAgent });
            lines.push(`Agent selected by ${agentSource}: ${label(agents, chosenAgent)}`);
          } else {
            lines.push(`Agent mention preserved; decision model suggested: ${label(agents, chosenAgent)}`);
          }
        }

        if (chosenSkill && skills.some((skill) => skill.id === chosenSkill)) {
          prompt.skills = Array.isArray(prompt.skills) ? prompt.skills.slice() : [];
          if (!prompt.skills.some((skill) => skill.id === chosenSkill)) {
            prompt.skills.push({ id: chosenSkill });
            lines.push(`Skill selected by decision model: ${label(skills, chosenSkill)}`);
          }
        }

        if (routingNotice) lines.push(routingNotice);
        if (quotaNotice) lines.push(quotaNotice);

        if (opt.clarify && typeof ambiguousAnswer?.probability === "number" && ambiguousAnswer.probability >= opt.clarifyThreshold) {
          // Once per session: resending a message must not stack the instruction.
          const clarifyKey = `clarify-prompted/${event.sessionID}`;
          let alreadyPrompted = false;
          try {
            alreadyPrompted = Boolean(await ctx.storage.get(clarifyKey));
          } catch {
            alreadyPrompted = false;
          }
          if (!alreadyPrompted) {
            const text = typeof prompt.text === "string" ? prompt.text : "";
            prompt.text = `${text}\n\n[Decision clarification] State the assumptions you are making and ask the user to confirm the key ambiguity before proceeding.`;
            lines.push(`Clarification requested by decision model (${ambiguousAnswer.probability.toFixed(2)})`);
            try {
              await ctx.storage.set(clarifyKey, true);
            } catch {
              // Storage failure only means the instruction may repeat; never block the prompt.
            }
          }
        }

        if (ensembleResult) {
          lines.push(
            ensembleResult.disagree
              ? "Decision models disagree: obtain human review before high-risk actions."
              : "High-risk decision confirmed by multiple decision models.",
          );
        }
        if (handoffNotice) lines.push(handoffNotice);

        lines.push("</opencode-decisions>");
        await ctx.session.instructions.entry.put({
          sessionID: event.sessionID,
          key: "opencode-decisions",
          value: lines.join("\n"),
        });
        console.log(
          `[opencode-decisions] task=${task} risk=${probability.toFixed(2)} verification=${verification}` +
            (routed ? ` model=${routed.modelID}${routed.switched ? " switched" : ""}` : "") +
            (ensembleResult ? ` ensemble=${ensembleResult.disagree ? "disagree" : "agree"}` : ""),
        );
      } catch (error) {
        const notice = onFailure("prompt policy", error);
        if (notice) {
          try {
            await ctx.session.instructions.entry.put({
              sessionID: event.sessionID,
              key: "opencode-decisions-failure",
              value: notice,
            });
          } catch {
            // Instruction injection is best-effort; the prompt itself still proceeds.
          }
        }
      }
    });

    if (opt.contextPolicy) {
      await ctx.session.hook("context", async (event) => {
        try {
          const record = await loadRisk(ctx, event.sessionID);
          if (!record) return;
          event.system.push({ type: "text", text: policyText(record) });
          if (opt.handoffPolicy && event.sessionID) {
            const state = await ctx.storage.get(handoffKey(event.sessionID));
            const frame = Array.isArray(state?.stack) && state.stack.length
              ? state.stack[state.stack.length - 1]
              : null;
            if (frame) {
              event.system.push({ type: "text", text: handoffInstruction(state, frame) });
            }
          }
        } catch (error) {
          const notice = onFailure("context policy", error);
          if (notice) event.system.push({ type: "text", text: notice });
        }
      });
    }

    if (opt.compactionPolicy) {
      await ctx.session.hook("compaction", async (event) => {
        try {
          const record = await loadRisk(ctx, event.sessionID);
          event.system.push({
            type: "text",
            text: record
              ? `Preserve this decision policy in the summary. ${policyText(record)}`
              : "No decision policy was recorded for this session.",
          });
          if (opt.handoffPolicy && event.sessionID) {
            const state = await ctx.storage.get(handoffKey(event.sessionID));
            const frame = Array.isArray(state?.stack) && state.stack.length
              ? state.stack[state.stack.length - 1]
              : null;
            if (frame) {
              event.system.push({
                type: "text",
                text: `Preserve this active handoff state. ${handoffInstruction(state, frame)}`,
              });
            }
          }
          await ledger.record({
            kind: "audit",
            audit: record ? "compaction-with-policy" : "compaction-without-policy",
            sessionID: event.sessionID,
          });
        } catch (error) {
          const notice = onFailure("compaction policy", error);
          if (notice) event.system.push({ type: "text", text: notice });
        }
      });
    }

    // Shared failover used by BOTH triggers: the retry hook (request-level
    // failures, vetoes the pending retry) and the session.execution.failed
    // event subscription (pre-flight no-route failures the retry hook never
    // sees). Marks provider/model suspect, switches the session model,
    // sends a synthetic continue (episode-capped) so the new model resumes
    // unattended, and audits. A per-session timestamp dedupes the triggers.
    const failoverAndResume = async ({ sessionID, failedModelID, verdict, attempt = 1, trigger = "retry", vetoRetry = null }) => {
      const { markSuspect: markSuspectShared, activeSuspects: activeSuspectsShared, planResume: planResumeShared } =
        await import("./lib/failover.js");
      try {
        await ctx.storage.set(`model-failover/last/${sessionID}`, { failedModelID, at: Date.now() });
      } catch {}
      const suspectKey = "model-failover/suspects";
      let suspects = {};
      try {
        suspects = (await ctx.storage.get(suspectKey)) || {};
      } catch {
        suspects = {};
      }
      suspects = markSuspectShared(
        suspects,
        failedModelID,
        Date.now(),
        Number(opt.modelFailoverSuspectTtlMs) || 15 * 60 * 1000,
      );
      try {
        await ctx.storage.set(suspectKey, suspects);
      } catch {}
      const candidate = await modelRouter.failover({
        sessionID,
        failedModelID,
        exclude: activeSuspectsShared(suspects),
      });
      if (typeof vetoRetry === "function") {
        try {
          vetoRetry();
        } catch {}
      }
      if (candidate && candidate.modelID !== failedModelID) {
        await ctx.session.switchModel({
          sessionID,
          model: { providerID: candidate.providerID, id: candidate.id },
        });
        await modelRouter.note(candidate.modelID);
        // Auto-resume: switchModel is durable from the next request, but
        // the failed turn is already dead. Send a synthetic continue so
        // the new model resumes the task immediately instead of waiting
        // for the user to notice and re-prompt. Episode-capped per
        // session (planResume) against loops.
        let resumed = false;
        if (opt.modelFailoverAutoResume !== false) {
          try {
            const resumeKey = `model-failover/resumes/${sessionID}`;
            let resumeState = null;
            try {
              resumeState = await ctx.storage.get(resumeKey);
            } catch {}
            const plan = planResumeShared(resumeState, Date.now(), {
              max: opt.modelFailoverAutoResumeMax,
              windowMs: opt.modelFailoverAutoResumeWindowMs,
            });
            try {
              await ctx.storage.set(resumeKey, plan.next);
            } catch {}
            if (plan.allowed && typeof ctx.session.synthetic === "function") {
              const resumeText = `The previous model (${failedModelID}) failed with a provider error (${verdict.reason}). You have been switched to ${candidate.modelID}. Continue the user's task from where it left off. Do not repeat work already completed, and do not mention this failover unless it is relevant.`;
              try {
                await ctx.session.synthetic({ sessionID, text: resumeText });
                resumed = true;
              } catch {
                // Session may still be draining the failed attempt;
                // retry once shortly. Synthetic inbox messages queue
                // safely, so a single deferred retry is enough.
                setTimeout(() => {
                  ctx.session.synthetic({ sessionID, text: resumeText }).catch(() => {});
                }, 2000);
                resumed = true;
              }
            } else if (!plan.allowed) {
              await ledger
                .record({
                  kind: "audit",
                  audit: "model-failover-resume-capped",
                  sessionID,
                  from: failedModelID,
                  to: candidate.modelID,
                  trigger,
                })
                .catch(() => {});
            }
          } catch (error) {
            onFailure("model failover auto-resume", error);
          }
        }
        // Per-window failover-switch cap: prevent endless switch loops
        // across different models in the same session. Tracks how many times
        // the session model has been switched due to failover within
        // `modelFailoverAutoResumeWindowMs`.
        try {
          const switchKey = `model-failover/switches/${sessionID}`;
          let switchCount = Number(await ctx.storage.get(switchKey)) || 0;
          const maxPerWindow = Number(opt.modelFailoverMaxPerWindow);
          if (Number.isFinite(maxPerWindow) && maxPerWindow > 0) {
            if (switchCount >= maxPerWindow) {
              await ledger
                .record({
                  kind: "audit",
                  audit: "model-failover-perwindow-cap",
                  sessionID,
                  from: failedModelID,
                  to: candidate?.modelID,
                  trigger,
                  switchCount,
                  maxPerWindow,
                  message: `failover-switch cap reached (${maxPerWindow} per ${opt.modelFailoverAutoResumeWindowMs}ms)`,
                })
                .catch(() => {});
            } else {
              await ctx.storage.set(switchKey, switchCount + 1);
            }
          }
        } catch {}
        try {
          await ctx.session.instructions.entry.put({
            sessionID,
            key: "opencode-decisions-failover",
            value: `Model failover: ${failedModelID} failed (${verdict.reason}, attempt ${attempt}). Switched to ${candidate.modelID} for the next request. The failed provider/model is marked suspect temporarily and will be avoided by the router.${resumed ? " A synthetic continue was sent so the new model resumes the task automatically." : ""}`,
          });
        } catch {}
        await ledger
          .record({
            kind: "audit",
            audit: "model-failover",
            sessionID,
            from: failedModelID,
            to: candidate.modelID,
            attempt,
            reason: verdict.reason,
            pick: candidate.pickKey,
            archetype: candidate.archetype,
            switched: true,
            resumed,
            trigger,
          })
          .catch(() => {});
      } else {
        await ledger
          .record({
            kind: "audit",
            audit: "model-failover-no-candidate",
            sessionID,
            from: failedModelID,
            attempt,
            reason: verdict.reason,
            trigger,
          })
          .catch(() => {});
      }
      return candidate;
    };

    // Current session model as a full "provider/model" ID, or null. Used by
    // the execution.failed handler to resolve which model actually failed
    // (the event carries no model) and to skip models already switched away.
    const sessionGetModelID = async (sessionID) => {
      try {
        const resp = await ctx.session.get({ sessionID });
        const model = resp?.data?.model ?? resp?.model ?? null;
        if (!model) return null;
        if (typeof model === "string") return model;
        if (model.providerID && model.id) return `${model.providerID}/${model.id}`;
        return null;
      } catch {
        return null;
      }
    };

    if (opt.retryPolicy) {
      await ctx.session.hook("retry", async (event) => {
        const current = event.decision;
        // Hoisted so the jev retry-veto path below can still fail over: a
        // veto at attempt 1 would otherwise kill the turn before the
        // attempt-ceiling failover (attempt >= maxAttempts) ever triggers.
        let doFailover = null;
        let failoverVerdict = null;
        let failoverModelID = null;
        let failoverAttempt = Number(event.attempt) || 1;
        // Provider-failure failover runs BEFORE the retry question: retrying
        // a dead endpoint/account just loops (attempt 10 ECONNREFUSED). On a
        // provider-classified failure at/after the attempt ceiling we veto
        // the retry, mark provider/model suspect, and switch the session to
        // the next candidate (effective next request). The current request
        // still ends as a failure; the notice tells the user/agent why.
        if (opt.modelFailover !== false && opt.modelRouting !== "off") {
          try {
            const { classifyProviderFailure } = await import("./lib/failover.js");
            const verdict = classifyProviderFailure(event.error);
            const failedModelID =
              event.model?.providerID && event.model?.id
                ? `${event.model.providerID}/${event.model.id}`
                : null;
            const attempt = Number(event.attempt) || 1;
            const maxAttempts =
              Number(opt.modelFailoverMaxAttempts) >= 1
                ? Number(opt.modelFailoverMaxAttempts)
                : 2;
            if (!verdict.providerFailure && verdict.reason === "unclassified" && attempt === 1) {
              // Failures the classifier does not recognise must be visible,
              // not silent: audit once per turn so patterns can be added.
              await ledger
                .record({
                  kind: "audit",
                  audit: "unclassified-failure",
                  sessionID: event.sessionID,
                  model: failedModelID,
                  errorType: event.error?.type ?? null,
                  status: event.error?.status ?? null,
                  message: String(event.error?.message || "").slice(0, 300),
                  attempt,
                })
                .catch(() => {});
            }
            failoverVerdict = verdict;
            failoverModelID = failedModelID;
            failoverAttempt = attempt;
            doFailover = async () =>
              failoverAndResume({
                sessionID: event.sessionID,
                failedModelID,
                verdict,
                attempt,
                trigger: "retry",
                vetoRetry: () => {
                  event.decision = { retry: false };
                },
              });
            if (verdict.providerFailure && failedModelID && attempt >= maxAttempts) {
              await doFailover();
              return;
            }
          } catch (error) {
            onFailure("model failover", error);
          }
        }
        try {
          const status = event.error?.status ?? "n/a";
          const type = event.error?.type ?? "n/a";
          const state = [
            `Provider failure: type=${type} status=${status} attempt=${event.attempt}.`,
            `Model: ${event.model?.providerID || "?"}/${event.model?.id || "?"}.`,
            `OpenCode currently proposes ${current?.retry ? "retry" : "no retry"}.`,
          ].join(" ");
          const result = await decide(ctx, {
            input: [{ type: "text", text: state }],
            questions: [
              {
                type: "predicate",
                name: "retry",
                instructions: "Should this failed model request be retried?",
                criteria: {
                  true: "Transient failure where a retry is likely to succeed",
                  false: "Permanent failure or retry would not help",
                },
              },
            ],
            timeoutMs: Math.min(opt.retryDecisionMs, opt.timeoutMs),
            ledger,
            meta: { kind: "retry", sessionID: event.sessionID, attempt: event.attempt },
          });
          const probability = first(result.answers, "retry")?.probability;
          if (typeof probability !== "number") return;
          if (probability >= opt.retryConfidence) {
            const delay = Number.isFinite(current?.delay) && current.delay >= 0 ? current.delay : 1000;
            event.decision = { retry: true, delay };
          } else if (probability <= 1 - opt.retryConfidence) {
            event.decision = { retry: false };
            // A jev veto on a provider failure must fail over, not kill the
            // turn: switch models and auto-resume via synthetic continue.
            if (typeof doFailover === "function" && failoverVerdict?.providerFailure && failoverModelID) {
              try {
                await doFailover();
              } catch (error) {
                onFailure("model failover (jev veto)", error);
              }
            }
          } else if (
            failoverVerdict?.providerFailure &&
            failoverModelID &&
            current?.retry === false &&
            typeof doFailover === "function"
          ) {
            // jev undecided but OpenCode proposes no retry: on a provider
            // failure that would just kill the turn — fail over instead.
            try {
              await doFailover();
            } catch (error) {
              onFailure("model failover (no-retry proposal)", error);
            }
          }
        } catch (error) {
          onFailure("retry policy", error);
          await ledger
            .record({
              kind: "audit",
              audit: "retry-policy-failure",
              sessionID: event.sessionID,
              attempt: event.attempt,
            })
            .catch(() => {});
        }
      });
    }

    if (opt.postTaskGate) {
      const gateController = new AbortController();
      cleanups.push(() => gateController.abort());
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({
            types: ["session.idle"],
            signal: gateController.signal,
          })) {
            const sessionID = event?.data?.sessionID;
            if (!sessionID) continue;
            try {
              const gateKey = `gate/${sessionID}`;
              const previous = await ctx.storage.get(gateKey);
              const now = Date.now();
              if (typeof previous === "number" && now - previous < opt.postTaskGateMs) continue;
              const record = await loadRisk(ctx, sessionID);
              if (!record || record.probability < opt.highRisk) continue;
              const messages = await ctx.session.context({ sessionID });
              const state = lastAssistantText(messages) || "No assistant summary was available.";
              await ctx.storage.set(gateKey, now);
              const result = await decide(ctx, {
                input: [{ type: "text", text: state }],
                questions: [
                  {
                    type: "predicate",
                    name: "review",
                    instructions: "Does this completed high-risk work need human review before being considered done?",
                    criteria: {
                      true: "Irreversible or unverified high-impact change",
                      false: "Change is verified and safe to close out",
                    },
                  },
                ],
                timeoutMs: opt.timeoutMs,
                ledger,
                meta: { kind: "post-task-gate", sessionID },
              });
              const probability = first(result.answers, "review")?.probability;
              if (typeof probability === "number" && probability >= opt.highRisk) {
                await ctx.session.synthetic({
                  sessionID,
                  text: "[opencode-decisions] Post-task review requested before considering this high-risk work complete.",
                });
                await ledger.record({ kind: "post-task-gate", sessionID, probability });
              }
            } catch (error) {
              onFailure("post-task gate", error);
            }
          }
        } catch (error) {
          onFailure("post-task gate subscription", error);
        }
      })();
    }

    // Second failover trigger: session.execution.failed. Pre-flight failures
    // (e.g. provider.no-route "Model unavailable: ...") never reach the retry
    // hook — verified live 2026-12-10 by capturing the event stream: exactly
    // one execution.failed, no step events, no retry. The event carries no
    // model, so resolve it from the message / current session model, skip
    // when the retry-hook path already switched (per-session dedupe
    // timestamp), then run the shared failover + auto-resume.
    if (opt.modelFailover !== false && opt.modelRouting !== "off") {
      const failoverController = new AbortController();
      cleanups.push(() => failoverController.abort());
      void (async () => {
        try {
          const {
            classifyProviderFailure: classifyEventFailure,
            extractExecutionFailure,
            modelIDFromUnavailableMessage,
            shouldEventFailover,
          } = await import("./lib/failover.js");
          for await (const event of ctx.event.subscribe({
            types: ["session.execution.failed"],
            signal: failoverController.signal,
          })) {
            try {
              const failure = extractExecutionFailure(event);
              if (!failure.sessionID) continue;
              const verdict = classifyEventFailure(failure.error);
              if (!verdict.providerFailure) {
                if (verdict.reason === "unclassified") {
                  await ledger
                    .record({
                      kind: "audit",
                      audit: "unclassified-failure",
                      sessionID: failure.sessionID,
                      model: failure.modelID,
                      errorType: failure.error?.type ?? null,
                      status: failure.error?.status ?? null,
                      message: String(failure.error?.message || "").slice(0, 300),
                      attempt: 1,
                      trigger: "execution-failed",
                    })
                    .catch(() => {});
                }
                continue;
              }
              const currentModelID = await sessionGetModelID(failure.sessionID);
              const failedModelID =
                failure.modelID ||
                modelIDFromUnavailableMessage(failure.error?.message) ||
                currentModelID;
              if (!failedModelID) continue;
              // Retry-hook path already switched away from the failed model.
              if (currentModelID && currentModelID !== failedModelID) continue;
              let lastFailoverAt = null;
              try {
                lastFailoverAt = await ctx.storage.get(`model-failover/last/${failure.sessionID}`);
              } catch {}
              if (!shouldEventFailover({ now: Date.now(), lastFailoverAt, failedModelID })) continue;
              await failoverAndResume({
                sessionID: failure.sessionID,
                failedModelID,
                verdict,
                attempt: 1,
                trigger: "execution-failed",
              });
            } catch (error) {
              onFailure("execution-failed failover", error);
            }
          }
        } catch (error) {
          onFailure("execution-failed subscription", error);
        }
      })();
    }

    if (opt.leastPrivilege) {
      await ctx.session.hook("context", async (event) => {
        try {
          const record = await loadRisk(ctx, event.sessionID);
          if (!record || record.probability >= opt.mediumRisk) return;
          if (!["research", "review", "docs"].includes(record.task)) return;
          for (const tool of opt.restrictedTools) delete event.tools[tool];
        } catch (error) {
          console.warn("[opencode-decisions] least-privilege failed open:", error?.message || error);
        }
      });
    }

    if (opt.riskGate || opt.workflowGates) {
      await ctx.permission.hook("evaluate", async (event) => {
        if (event.effect === "deny") return;
        try {
          const sourceID =
            event.source?.id || (event.messageID && event.id ? `${event.messageID}:${event.id}` : null);
          const gateKey = event.sessionID && sourceID ? `gate/${event.sessionID}/${sourceID}` : null;
          if (gateKey) {
            try {
              if (await ctx.storage.get(gateKey)) return;
            } catch {
              // Storage failures must not silently allow a gated operation.
            }
          }
          const record = event.sessionID ? await loadRisk(ctx, event.sessionID) : null;
          const category = gateCategoryForEvent(event, opt.gateCategories);
          const reason = shouldGate(event, opt, record, category);
          if (!reason) return;
          event.effect = categoryEffect(reason, opt);
          event.message = approvalMessage({
            category: reason,
            record,
            action: event.action,
            opt,
          });
          await ledger.record({
            kind: "audit",
            audit: "approval-gate",
            category: reason,
            sessionID: event.sessionID,
            agent: event.agent,
            action: event.action,
            resources: Array.isArray(event.resources) ? event.resources : [],
            source: event.source,
            effect: event.effect,
            probability: record?.probability,
          });
          if (gateKey) {
            try {
              await ctx.storage.set(gateKey, {
                at: new Date().toISOString(),
                effect: event.effect,
                category: reason,
              });
            } catch {
              // Marker failure is advisory; the gate decision itself already stands.
            }
          }
        } catch (error) {
          await applyGateFailure(event, ledger, opt);
          onFailure("workflow approval gate", error);
        }
      });
    }

    if (opt.workflowGates) {
      await ctx.shell.hook("create.before", async (event) => {
        try {
          const guard = shellGuard(event.command, opt);
          if (!guard) return;
          event.env = { ...(event.env || {}), ...guard.env };
          if (guard.timeout && Number.isFinite(event.timeout) && event.timeout > guard.timeout) {
            event.timeout = guard.timeout;
          }
          await ledger.record({
            kind: "audit",
            audit: "shell-gate",
            category: guard.category,
            cwd: event.cwd,
          });
        } catch (error) {
          onFailure("shell gate", error);
        }
      });
    }

    if (opt.afterToolAudit) {
      await ctx.tool.hook("execute.after", async (event) => {
        try {
          await ledger.record(toolResultAudit(event));
          if (opt.riskReassess && event.sessionID) {
            const record = await loadRisk(ctx, event.sessionID);
            if (record) {
              const spec = toolReassessment(event)[0];
              const result = await decide(ctx, {
                questions: spec.questions,
                input: spec.input,
                ledger,
                cache,
                meta: { kind: "risk-reassessment", sessionID: event.sessionID },
              });
              const next = riskProbability(answer(result.answers, "reassess"));
              if (next > record.probability) {
                await saveRisk(ctx, event.sessionID, { ...record, probability: next });
                await ledger.record({
                  kind: "audit",
                  audit: "risk-escalated",
                  sessionID: event.sessionID,
                  probability: next,
                  previous: record.probability,
                });
              }
            }
          }
        } catch (error) {
          onFailure("tool result audit", error);
        }
      });
    }

    // Feedback loop: record session outcomes in ledger
    if (opt.modelRouting !== "off") {
      await ctx.tool.hook("execute.after", async (event) => {
        try {
          const { recordOutcome } = await import("./lib/feedback.js");
          await recordOutcome({ ctx, ledger, event });
        } catch {
          // non-fatal: feedback loop is for analysis, not critical
        }
      });
    }

    if (opt.generatePolicy) {
      await ctx.session.hook("generate", async (event) => {
        try {
          if (!Array.isArray(event.system)) return;
          const record = event.sessionID ? await loadRisk(ctx, event.sessionID) : null;
          if (record) event.system.push({ type: "text", text: policyText(record) });
        } catch (error) {
          onFailure("generate policy", error);
        }
      });
    }

    if (opt.subagentDecision) {
      await ctx.tool.hook("execute.before", async (event) => {
        await chooseSubagentAgent(
          ctx,
          event,
          { ...opt, agentAllowlist: routing.subagent },
          { decide, ledger, cache, first, onFailure },
        );
      });
    }

    if (opt.modelRouting === "auto" && opt.modelRoutingSubagents) {
      await ctx.tool.hook("execute.before", async (event) => {
        if (event?.tool !== "subagent") return;
        const input = event.input;
        if (!input || typeof input !== "object" || Array.isArray(input)) return;
        if (typeof input.model === "string" && input.model.trim()) return;
        try {
          const resolved = await modelRouter.resolveForSubagent({
            sessionID: event.sessionID,
          });
          if (!resolved) return;
          event.input = { ...input, model: resolved.modelID };
          await modelRouter.note(resolved.modelID);
          await ledger.record({
            kind: "model-switch",
            audit: "subagent-model",
            sessionID: event.sessionID,
            to: resolved.modelID,
            archetype: resolved.archetype,
            pick: resolved.pickKey,
            switched: true,
          });
        } catch (error) {
          onFailure("subagent model routing", error);
        }
      });
    }

    if (opt.agentRoutingMidTask) {
      const minConf =
        typeof opt.agentRoutingMidTaskMinConfidence === "number"
          ? opt.agentRoutingMidTaskMinConfidence
          : opt.agentRoutingMinConfidence;

      await ctx.tool.hook("execute.before", async (event) => {
        try {
          if (!event?.sessionID || !event?.tool) return;

          const stateKey = `agent-midtask/${event.sessionID}`;
          const prior = (await ctx.storage.get(stateKey)) || { toolCount: 0 };

          const decision = shouldReclassify(prior, event, {
            triggerTools: Array.isArray(opt.agentRoutingMidTaskTriggerTools)
              ? opt.agentRoutingMidTaskTriggerTools
              : [],
            every: opt.agentRoutingMidTaskEvery,
          });

          if (!decision.should) {
            await ctx.storage.set(stateKey, decision.state);
            return;
          }

          let riskRecord;
          try {
            riskRecord = await loadRisk(ctx, event.sessionID);
          } catch {
            riskRecord = null;
          }
          const taskType =
            riskRecord && TASK_TYPES.includes(riskRecord.task)
              ? riskRecord.task
              : "other";

          let currentAgent;
          try {
            const resp = await ctx.session.get({ sessionID: event.sessionID });
            currentAgent =
              resp && typeof resp === "object" && !Array.isArray(resp) && resp.data
                ? resp.data.agent
                : resp?.agent;
          } catch {
            currentAgent = undefined;
          }

          let inputSummary;
          try {
            inputSummary = JSON.stringify(event.input || {}).slice(0, 400);
          } catch {
            inputSummary = "<unserializable>";
          }

          const result = await decide(ctx, {
            model: { providerID: "opencode", id: opt.modelID },
            input: [
              {
                type: "text",
                text: [
                  `Task type: ${taskType}.`,
                  `Current session agent: ${currentAgent || "(none)"}.`,
                  `About to invoke tool '${event.tool}' with input: ${inputSummary}`,
                  "Agent roles: build = implementation, edits and shell mutations; plan = design, risky/irreversible work, multi-step decisions; researcher, code-reviewer, security-auditor, qa-verifier and documentation-reviewer are READ-ONLY specialists for research, review, verification, security audit and documentation checks.",
                  "Choose a read-only specialist when the next step needs no writes; choose build as soon as writes or shell mutations are needed; choose plan when the next step is deciding rather than doing.",
                  "Choose 'keep' only if the current agent is still appropriate for both this step and the foreseeable next steps. Switching is autonomous: never keep an agent just to avoid a switch.",
                ].join(" "),
              },
            ],
            questions: [
              {
                name: "agent",
                type: "choice",
                choices: agentChoices,
                instruction:
                  "Which agent should handle the next step? Prefer a read-only specialist for read-only research/review/verification, build for edits, plan for design decisions.",
              },
            ],
            timeoutMs: opt.timeoutMs,
            ledger,
            cache,
            meta: { kind: "agent-reclassify", sessionID: event.sessionID },
          });

          const answer = first(result?.answers, "agent");
          const verdict = applyMidTaskDecision(answer, currentAgent, agents, {
            minConfidence: minConf,
          });

          if (verdict.action === "switch") {
            await ctx.session.switchAgent({
              sessionID: event.sessionID,
              agent: verdict.agent,
            });
            await ledger.record({
              kind: "agent-switch",
              audit: "mid-task",
              sessionID: event.sessionID,
              from: currentAgent,
              to: verdict.agent,
              trigger: event.tool,
              confidence: verdict.confidence,
              switched: true,
            });
          } else if (verdict.action === "low-confidence") {
            await ledger.record({
              kind: "audit",
              audit: "agent-reclassify-low-confidence",
              sessionID: event.sessionID,
              agent: verdict.agent,
              current: currentAgent,
              confidence: verdict.confidence,
              threshold: verdict.threshold,
            });
          }

          await ctx.storage.set(stateKey, decision.state);
        } catch (error) {
          onFailure("agent mid-task reclassify", error);
        }
      });
    }

    if (opt.loopGuard) {
      await ctx.tool.hook("execute.before", async (event) => {
        try {
          if (!event?.sessionID || !event?.tool) return;
          const { recordCall, detectLoop, fingerprint, loopWarning } = await import("./lib/loop-guard.js");
          const stateKey = `loop-guard/${event.sessionID}`;
          const history = (await ctx.storage.get(stateKey)) || [];
          const fp = fingerprint(event.tool, event.input);
          let text;
          try {
            text = JSON.stringify(event.input ?? "").slice(0, 600);
          } catch {
            text = "<unserializable>";
          }
          const next = recordCall(
            history,
            { tool: event.tool, fingerprint: fp, text },
            { window: opt.loopGuardWindow },
          );
          const result = detectLoop(next, {
            threshold: opt.loopGuardThreshold,
            maxRetries: opt.loopGuardMaxRetries,
            similarity: opt.loopGuardSimilarity,
          });
          await ctx.storage.set(stateKey, next);
          if (result.looped) {
            const warning = loopWarning(result);
            if (warning) {
              await ctx.session.instructions.entry.put({
                sessionID: event.sessionID,
                key: "loop-guard-warning",
                value: warning,
              });
            }
            await ledger.record({
              kind: "audit",
              audit: "tool-loop",
              sessionID: event.sessionID,
              loop: result.kind,
              tool: result.tool,
              count: result.count,
            });
          }
        } catch (error) {
          onFailure("loop guard", error);
        }
      });

      await ctx.tool.hook("execute.after", async (event) => {
        try {
          if (!event?.sessionID || !event?.tool) return;
          const { attachOutcome, fingerprint, outputHash } = await import("./lib/loop-guard.js");
          const stateKey = `loop-guard/${event.sessionID}`;
          const history = (await ctx.storage.get(stateKey)) || [];
          const fp = fingerprint(event.tool, event.input);
          const outcome = event.error ? "error" : "ok";
          const hash = outputHash(event.output ?? event.error ?? "");
          await ctx.storage.set(
            stateKey,
            attachOutcome(history, { fingerprint: fp, outcome, outputHash: hash }),
          );
        } catch (error) {
          onFailure("loop guard outcome", error);
        }
      });
    }

    if (opt.toolDecide) {
      await ctx.tool.transform((editor) => {
        editor.namespace({
          name: "decisions",
          description: "Structured decisions from OpenCode decision models",
        });
        editor.add({
          name: "decide",
          description:
            "Ask a typed decision question. type=predicate|choice|score; supply choices or levels for the latter two.",
          input: {
            type: "object",
            properties: {
              question: { type: "string", description: "The decision question" },
              type: { type: "string", enum: ["predicate", "choice", "score"], default: "predicate" },
              choices: { type: "array", items: { type: "string" } },
              levels: { type: "array", items: { type: "string" } },
              state: { type: "string", description: "Optional context for the decision model" },
            },
            required: ["question"],
            additionalProperties: false,
          },
          options: { namespace: "decisions", codemode: true },
          execute: async (input, context) => {
            const question = toolQuestion(input || {});
            if (!question) return { content: "A non-empty question is required." };
            try {
              const result = await decide(ctx, {
                questions: [question],
                input: [{ type: "text", text: input.state || question.instructions }],
                timeoutMs: opt.timeoutMs,
                ledger,
                cache,
                meta: { kind: "tool", sessionID: context.sessionID },
              });
              return { content: JSON.stringify(result.answers[0] || { type: "error", reason: "no answer" }) };
            } catch (error) {
              return { content: `Decision unavailable: ${error?.message || error}` };
            }
          },
        });

        if (opt.switchTool) {
          editor.add({
            name: "switch_agent",
            description:
              "Switch this session to an allowed agent from the live catalog (plan/build primaries and configured specialists). Takes effect from the next step/request.",
            input: {
              type: "object",
              properties: {
                agent: { type: "string", description: "Target agent id from the live agent catalog" },
                reason: { type: "string", description: "Why the switch is needed" },
              },
              required: ["agent"],
              additionalProperties: false,
            },
            options: { namespace: "decisions", codemode: true },
            execute: async (input, context) => {
              const target = typeof input?.agent === "string" ? input.agent.trim() : "";
              if (!target) return { content: "A target agent id is required." };
              try {
                const listed = await ctx.agent.list();
                let allowed = (listed?.data || []).filter(
                  (agent) =>
                    agent &&
                    (agent.mode === "all" || agent.mode === "primary") &&
                    !agent.hidden &&
                    agent.id === target,
                );
                allowed = allowed.filter((agent) => routing.switch.includes(agent.id));
                if (!allowed.length) {
                  return { content: `Agent '${target}' is not an available switch target.` };
                }
                if (context.agent === target) {
                  return { content: `Already using agent '${target}'.` };
                }
                await ctx.session.switchAgent({ sessionID: context.sessionID, agent: target });
                const reason = typeof input.reason === "string" ? input.reason.slice(0, 500) : "";
                await ctx.session.instructions.entry.put({
                  sessionID: context.sessionID,
                  key: "opencode-decisions-switch",
                  value: [
                    `<opencode-decisions-switch>`,
                    `Agent switched from ${context.agent} to ${target}.`,
                    reason ? `Reason: ${reason}` : "",
                    `</opencode-decisions-switch>`,
                  ]
                    .filter(Boolean)
                    .join("\n"),
                });
                await ledger.record({
                  kind: "agent-switch",
                  from: context.agent,
                  agent: target,
                  reason,
                  sessionID: context.sessionID,
                });
                await ledger.record({
                  kind: "audit",
                  audit: "agent-switch",
                  from: context.agent,
                  agent: target,
                  sessionID: context.sessionID,
                });
                return {
                  content: `Switched to agent '${target}'. The switch applies from the next step/request.`,
                };
              } catch (error) {
                return { content: `Agent switch unavailable: ${error?.message || error}` };
              }
            },
          });
        }

        if (opt.modelRoutingSwitchTool && opt.modelRouting !== "off") {
          editor.add({
            name: "switch_model",
            description:
              "Switch this session's model to a model-picker recommendation or an explicit callable model. Takes effect from the next request.",
            input: {
              type: "object",
              properties: {
                archetype: {
                  type: "string",
                  enum: [...ARCHETYPE_IDS],
                  description: "Job archetype to route by",
                },
                model: {
                  type: "string",
                  description: "Explicit provider/model-id (alternative to archetype)",
                },
                reason: { type: "string", description: "Why the switch is needed" },
              },
              additionalProperties: false,
            },
            options: { namespace: "decisions", codemode: true },
            execute: async (input, context) => {
              try {
                let resolved;
                if (typeof input?.model === "string" && input.model.trim()) {
                  const fullId = input.model.trim();
                  const live = await modelRouter.liveModels();
                  if (!live.has(fullId)) {
                    return { content: `Model '${fullId}' is not in the live catalogue.` };
                  }
                  const split = splitModelId(fullId);
                  if (!split) {
                    return { content: `'${fullId}' is not a provider/model-id.` };
                  }
                  resolved = {
                    modelID: fullId,
                    ...split,
                    archetype: "manual",
                    pickKey: "manual",
                  };
                } else if (typeof input?.archetype === "string" && input.archetype) {
                  resolved = await modelRouter.resolve(input.archetype);
                  if (!resolved) {
                    return {
                      content: `No callable model is available for archetype '${input.archetype}'.`,
                    };
                  }
                } else {
                  return { content: "Provide an archetype or an explicit model." };
                }
                await ctx.session.switchModel({
                  sessionID: context.sessionID,
                  model: { providerID: resolved.providerID, id: resolved.id },
                });
                await modelRouter.note(resolved.modelID);
                const reason = typeof input.reason === "string" ? input.reason.slice(0, 500) : "";
                await ledger.record({
                  kind: "model-switch",
                  audit: "tool",
                  sessionID: context.sessionID,
                  to: resolved.modelID,
                  archetype: resolved.archetype,
                  pick: resolved.pickKey,
                  switched: true,
                });
                await ctx.session.instructions.entry.put({
                  sessionID: context.sessionID,
                  key: "opencode-decisions-model",
                  value: [
                    `<opencode-decisions-model>`,
                    `Model switched to ${resolved.modelID} (${resolved.archetype}/${resolved.pickKey}). Effective from the next request.`,
                    reason ? `Reason: ${reason}` : "",
                    `</opencode-decisions-model>`,
                  ]
                    .filter(Boolean)
                    .join("\n"),
                });
                return {
                  content: `Model switched to ${resolved.modelID}; effective from the next request.`,
                };
              } catch (error) {
                return { content: `Model switch unavailable: ${error?.message || error}` };
              }
            },
          });
        }

        if (opt.handoffPolicy) {
          editor.add({
            name: "handoff",
            description:
              "Explicitly hand the current session to a specialist, preserving a structured context record. Targets must be allowed specialists available in the live catalog.",
            input: {
              type: "object",
              properties: {
                agent: { type: "string", description: "Specialist agent id" },
                responsibility: { type: "string", description: "Exact responsibility assigned to the specialist" },
                task_id: { type: "string", description: "Optional existing task id" },
                objective: { type: "string", description: "Optional original objective" },
                reason: { type: "string", description: "Why this specialist is needed" },
              },
              required: ["agent", "responsibility"],
              additionalProperties: false,
            },
            options: { namespace: "decisions", codemode: true },
            execute: async (input, context) => {
              const target = typeof input?.agent === "string" ? input.agent.trim() : "";
              // Validate against the live catalog at call time: setup-time
              // snapshots can be stale after config or agent discovery changes.
              const isTarget =
                SPECIALISTS.includes(target) &&
                routing.switch.includes(target) &&
                (await agentAvailable(target, true));
              if (!isTarget) return { content: `Agent '${target}' is not an available specialist handoff target.` };
              if (context.agent === target) return { content: `Already using agent '${target}'.` };
              try {
                const key = handoffKey(context.sessionID);
                const existing = await ctx.storage.get(key);
                const frame = makeHandoffFrame({
                  from: context.agent,
                  to: target,
                  responsibility: input.responsibility,
                  taskID: input.task_id,
                  objective: input.objective,
                  task: "handoff",
                  phase: "explicit handoff",
                  constraints: "Respect AOEF Authority Matrix and all user constraints already established in this session.",
                  authorization: "No authority expansion; no approval bypass; no consequential operation authorized by this handoff.",
                  facts: [],
                  evidence: [],
                  decisions: [],
                  files: [],
                  completed: [],
                });
                const pushed = pushHandoff(existing, frame, opt.roleFitMaxDepth);
                if (pushed.error) return { content: `Handoff refused: ${pushed.error}` };
                await ctx.storage.set(key, pushed.state);
                await ctx.session.switchAgent({ sessionID: context.sessionID, agent: target });
                await ctx.session.instructions.entry.put({
                  sessionID: context.sessionID,
                  key: "opencode-decisions-handoff",
                  value: handoffInstruction(pushed.state, pushed.frame),
                });
                await ledger.record({
                  kind: "audit",
                  audit: "handoff-open",
                  sessionID: context.sessionID,
                  ...handoffLedgerFields(pushed.frame, {
                    escalation: typeof input.reason === "string" ? input.reason : undefined,
                  }),
                });
                return {
                  content: `Handoff to ${target} recorded (task ${frame.taskId}, depth ${pushed.frame.depth}). The specialist should call decisions.return_to_owner with its findings.`,
                };
              } catch (error) {
                return { content: `Handoff unavailable: ${error?.message || error}` };
              }
            },
          });

          editor.add({
            name: "return_to_owner",
            description:
              "Return a completed specialist assignment to the previous orchestrator in this same session, with structured findings and outstanding issues.",
            input: {
              type: "object",
              properties: {
                findings: { type: "string", description: "Structured specialist findings" },
                outstanding: { type: "string", description: "Outstanding issues, if any" },
                escalation: { type: "string", description: "Critical escalation, if any" },
              },
              required: ["findings"],
              additionalProperties: false,
            },
            options: { namespace: "decisions", codemode: true },
            execute: async (input, context) => {
              try {
                const key = handoffKey(context.sessionID);
                const state = await ctx.storage.get(key);
                if (validateHandoffState(state).length) {
                  return { content: "No valid handoff state exists for this session." };
                }
                const popped = popHandoff(state);
                if (popped.error || !popped.frame) {
                  return { content: `Handoff return refused: ${popped.error || "no frame"}` };
                }
                const owner = popped.frame.from;
                const ownerValid = await agentAvailable(owner);
                if (!ownerValid) {
                  return { content: `Return target '${owner}' is not a valid agent in the live catalog.` };
                }
                const frame = {
                  ...popped.frame,
                  outstanding: typeof input.outstanding === "string" ? [input.outstanding.slice(0, 600)] : [],
                  failures: typeof input.escalation === "string" ? [input.escalation.slice(0, 400)] : [],
                  nextAction: "Integrate specialist findings and continue the original mission.",
                  state: "returned",
                };
                await ctx.storage.set(key, popped.state);
                await ctx.session.switchAgent({ sessionID: context.sessionID, agent: owner });
                await ctx.session.instructions.entry.put({
                  sessionID: context.sessionID,
                  key: "opencode-decisions-return",
                  value: handoffInstruction(popped.state, frame, {
                    findings: input.findings,
                    outstanding: input.outstanding,
                    escalation: input.escalation,
                  }),
                });
                await ledger.record({
                  kind: "audit",
                  audit: "handoff-return",
                  sessionID: context.sessionID,
                  ...handoffLedgerFields(frame, {
                    findings: input.findings,
                    outstanding: input.outstanding,
                    escalation: input.escalation,
                  }),
                });
                return {
                  content: `Returned to ${owner} with findings (task ${frame.taskId}, remaining depth ${popped.state.stack.length}).`,
                };
              } catch (error) {
                return { content: `Handoff return unavailable: ${error?.message || error}` };
              }
            },
          });
        }
      });
    }

    if (opt.commandDecide) {
      await ctx.command.transform((editor) => {
        editor.add({
          name: "decide",
          description: "Ask a yes/no decision question",
          execute: async ({ sessionID, prompt, delivery }) => {
            const text = typeof prompt.text === "string" ? prompt.text.trim() : "";
            if (!text) return;
            let resultText;
            try {
              const result = await decide(ctx, {
                questions: [{ type: "predicate", name: "answer", instructions: text }],
                input: [{ type: "text", text }],
                timeoutMs: opt.timeoutMs,
                ledger,
                cache,
                meta: { kind: "command", sessionID },
              });
              resultText = `Decision: ${JSON.stringify(result.answers[0] || {})}`;
            } catch (error) {
              resultText = `Decision unavailable: ${error?.message || error}`;
            }
            await ctx.session.prompt({
              ...prompt,
              sessionID,
              delivery,
              text: `${resultText}\n\nQuestion: ${text}`,
            });
          },
        });

        editor.add({
          name: "decisions-ledger",
          description: "Show recent ledger entries; optional arguments: <kind> <limit>",
          execute: async ({ sessionID, prompt, delivery }) => {
            let text = "Decision ledger unavailable.";
            try {
              const tokens = (typeof prompt.text === "string" ? prompt.text.trim() : "").split(/\s+/).filter(Boolean);
              const kind = tokens.find((token) => !/^\d+$/.test(token));
              const limit = Number(tokens.find((token) => /^\d+$/.test(token))) || opt.ledgerLimit;
              const page = await ledger.query({ kind, limit });
              const lines = (page.entries || []).map((entry) => {
                const answers = Array.isArray(entry.answers)
                  ? entry.answers.map((item) => item.name).join(",")
                  : "";
                const model = entry.model
                  ? `${entry.providerID ? `${entry.providerID}/` : ""}${entry.model}`
                  : "";
                const audit = entry.audit ? ` audit=${entry.audit}` : "";
                return [entry.at, `[${entry.kind}]`, model, audit, answers].filter(Boolean).join(" ");
              });
              text = lines.length ? `Recent decisions:\n${lines.join("\n")}` : "No decisions recorded.";
            } catch (error) {
              text = `Decision ledger unavailable: ${error?.message || error}`;
            }
            await ctx.session.prompt({ ...prompt, sessionID, delivery, text });
          },
        });

        editor.add({
          name: "decisions-stats",
          description: "Show aggregate decision ledger statistics",
          execute: async ({ sessionID, prompt, delivery }) => {
            let text = "Decision stats unavailable.";
            try {
              const stats = await ledger.stats();
              text = [
                `Decision stats: total=${stats.total} success=${stats.successes} error=${stats.errors}`,
                `By kind: ${JSON.stringify(stats.byKind)}`,
                `By model: ${JSON.stringify(stats.byModel)}`,
                `Avg duration: ${stats.avgDurationMs}ms`,
                `Last: ${stats.lastAt || "n/a"}`,
              ].join("\n");
            } catch (error) {
              text = `Decision stats unavailable: ${error?.message || error}`;
            }
            await ctx.session.prompt({ ...prompt, sessionID, delivery, text });
          },
        });

        editor.add({
          name: "decisions-export",
          description: "Export sanitized ledger entries as JSON; optional arguments: <kind> <limit>",
          execute: async ({ sessionID, prompt, delivery }) => {
            let text = "Decision export unavailable.";
            try {
              const tokens = (typeof prompt.text === "string" ? prompt.text.trim() : "").split(/\s+/).filter(Boolean);
              const kind = tokens.find((token) => !/^\d+$/.test(token));
              const limit = Number(tokens.find((token) => /^\d+$/.test(token))) || opt.ledgerLimit;
              const page = await ledger.query({ kind, limit: Math.min(200, limit) });
              text = JSON.stringify(page.entries, null, 2);
            } catch (error) {
              text = `Decision export unavailable: ${error?.message || error}`;
            }
            await ctx.session.prompt({ ...prompt, sessionID, delivery, text });
          },
        });
      });
    }

    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  },
});
