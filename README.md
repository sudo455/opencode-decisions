# opencode-decisions

OpenCode V2 plugin and research around structured decision models.

Decision models are not chat models. They never appear in `/models` and cannot be selected as a
session model. They return structured decisions (choice / predicate / score) with probabilities and
confidence, which this plugin uses to set task guidance, verification depth, agent/skill selection,
risk gating, and clarification. See [`research/`](research/) for the specific models, endpoint
probes, and router vetting.

## Contents

- `plugins/opencode-decisions/` — local OpenCode V2 plugin that applies decision policies on each prompt.
- `tests/` — `node:test` suite for ledger sanitization, cache, decision calls, RPC contract, subagent selection, delegation contracts, handoff frames, and workflow gates.
- `research/` — vetting notes: endpoint probes, candidate routers, and why one was chosen.
- [`SUMMARY.md`](SUMMARY.md) — concise record of what was built, verified, and intentionally left out.

## opencode-decisions plugin

`id: opencode-decisions`. Registered by **auto-discovery only** — it is not listed in `opencode.json`.

### What it does

On each prompt (once, at admission, before skills resolve) it sends the prompt text, attachment names,
and agent mentions to `ctx.experimental.generate.decisions` and asks:

| Question | Type | Purpose |
|---|---|---|
| `task_type` | choice: fix, feature, refactor, review, docs, research, other | Tailor instructions to the kind of work |
| `risk` | predicate | Risk gate: deployment, production config, credentials, migration, destructive work |
| `agent` | choice from `ctx.agent.list()` | Select an agent (unless the prompt already mentions one); see [Agent switching](#agent-switching) |
| `skill` | choice from `ctx.skill.list()` | Attach a skill (unless already attached) |
| `ambiguous` | predicate | Ask for clarification when key details are missing |

It then writes an idempotent instruction block via `ctx.session.instructions.entry.put`:
`<context key="opencode-decisions">…</context>`. Risk ≥ 0.6 → **thorough** verification, ≥ 0.3 →
**standard**, else **quick**. High risk means multiple independent passes, live/runtime state and
rollback path.

Additional capabilities:

- **Decision tool** — `decide` in the `decisions` namespace (Code Mode: `tools.decisions.decide`)
  accepts `question`, `type` (`predicate` | `choice` | `score`), `choices`/`levels`, and optional `state`.
- **Agent switch tool** — `switch_agent` in the same namespace (Code Mode:
  `tools.decisions.switch_agent`) takes `{ agent, reason? }`. The working model can call it mid-task
  when it decides it needs a different mode. See [Agent switching](#agent-switching).
- **Default subagent delegation** — OpenCode's built-in `subagent` tool stays in charge of launching
  and reporting children. When no `agent` is specified, a decision model picks the best subagent type
  from the live agent catalog; the model stays under OpenCode's normal routing. See
  [Default subagent delegation](#default-subagent-delegation).
- **Delegation contracts** — for each native `subagent` call, the decision model also chooses the
  narrowest scope (`read-only` / `reversible` / `consequential`). Deterministic policy — not model
  preference — decides authority: consequential or high-risk work requires a human; read-only and
  reversible work gets bounded autonomy. The sanitized contract is recorded in the ledger.
- **Specialist handoff** — `tools.decisions.handoff` and `tools.decisions.return_to_owner` transfer the
  current session to a specialist and back with a structured, sanitized record (objective, evidence,
  decisions, files, constraints, outstanding work). Handoff depth is capped. See
  [Delegation contracts and handoff](#delegation-contracts-and-handoff).
- **`/decide` command** — asks a yes/no decision question about the supplied prompt text and feeds
  the result back into the session.
- **Unified approval gate** — `riskGate` records per-session risk; a single `ctx.permission.hook("evaluate")`
  gates only deterministic high-impact targets (secret files, infra commands, publish/deploy commands) or work
  whose risk is ≥ `highRisk`. A low-risk category match alone no longer gates, and each tool call is marked so an
  approval is not requested twice. The old `permission.assert` path was removed.
- **Least privilege** — when enabled, removes write/edit/patch tools from the model call for
  low-risk `research`, `review`, and `docs` tasks.
- **Shell gate** — `shell.create.before` marks gated commands via an env var and caps their timeout.
  It never logs the command and has no session ID, so it cannot read per-session risk.
- **After-tool audit** — `tool.execute.after` records status and error flags without result text.
- **Generate policy** — the saved risk policy is also injected into transient `session.generate` calls.
- **Decision ledger** — every decision, tool call, and ensemble run is stored under `decisions/`
  in `ctx.storage`. Show recent entries with `/decisions-ledger`.
- **Multi-model ensemble** — high-risk prompts are also sent to the other configured decision
  models. Disagreement or a confidence split injects "obtain human review".
- **Prompt clarification** — ambiguous prompts get a clarification directive appended; existing
  attachment mention offsets stay valid because the text is only appended to.
- **HTTP decision RPC** — an external process (e.g. an MCP router) can call any decision model over
  plain HTTP without a Code Mode tool call. See [HTTP decision RPC](#http-decision-rpc).
- **Decision cache** — identical successful decisions are cached in `ctx.storage` for 60s by default,
  cutting duplicate calls when several agents/plugins ask the same question.
- **Context / compaction policy** — the stored risk record is re-sent as a compact system block on
  every agent-loop model call and included in compaction so it survives summarization.
- **Retry policy + model failover** — on provider failures, stop retrying a dead account after a few tries, mark it suspect, and switch the session model; a short-timeout decision can also override OpenCode's retry
  decision; if the decision model is unavailable, OpenCode's built-in decision stands.
- **Post-task gate** (opt-in) — on `session.idle`, a high-risk session can be checked again and a
  synthetic review request injected. Cooldown and opt-in defaults keep it quiet.
- **Ledger filters / stats / export** — `/decisions-ledger [kind] [limit]`, `/decisions-stats`, and
  `/decisions-export [kind] [limit]`; exported entries are sanitized (no prompt text or error strings).
- **Audit entries** — approval-gate decisions, shell-gate marks, tool results, agent switches,
  compaction, and decision-subsystem failures are recorded as `kind: "audit"` entries and can be queried
  through the ledger or RPC.

Credential comes from the OpenCode integration (`ctx.integration.connection.active("opencode")` →
`resolve()`). **Fail open**: any decision error, missing credential, or timeout is logged as
`[opencode-decisions] failed open` and the prompt proceeds unchanged.

### Install

```bash
git clone https://github.com/sudo455/opencode-decisions.git ~/Projects/github/opencode-decisions
ln -s ~/Projects/github/opencode-decisions/plugins/opencode-decisions \
      ~/.config/opencode/plugins/opencode-decisions
```

`~/.config/opencode/plugins/` is auto-discovered for immediate entries. Do **not** also add this plugin
to `opencode.json` — that would double-load it and double every decision call.

Verify:

```bash
opencode plugin list | grep opencode-decisions
```

On the next prompt you should see an injected `<context key="opencode-decisions">` block (task, risk,
verification, agent/skill). If the decision service is unavailable, prompts continue normally.

### Tests

The test suite uses Node's built-in test runner — no dependencies to install:

```bash
npm test
```

It covers ledger sanitization/filters/stats, decision cache TTL and fingerprinting, `decide()` cache/error/ledger
behavior, per-session risk state, the generic RPC contract, native subagent agent selection, delegation contracts
(scope, authority, least privilege, sanitization), handoff frames and stack push/pop, and the pure workflow helpers
(category matching, risk-aware approval, shell guards, and tool-result audits). The RPC contract is kept in
`lib/rpc-definition.js` so it can be tested without OpenCode's runtime-only `@opencode/plugin/rpc`.

### Options

Defaults can be overridden by registering the plugin explicitly with options instead of relying on
auto-discovery. Model identifiers are defined in `plugins/opencode-decisions/lib/models.js`; their
background and selection rationale are in [`research/`](research/).

```jsonc
{
  "enabled": true,
  "timeoutMs": 6000,
  "highRisk": 0.6,
  "mediumRisk": 0.3,
  "maxChoices": 12,
  "toolDecide": true,
  "commandDecide": true,
  "ledger": true,
  "ledgerLimit": 50,
  "riskGate": true,
  "leastPrivilege": false,
  "restrictedTools": ["write", "edit", "patch"],
  "sensitiveTools": ["write", "edit", "patch", "bash"],
  "clarify": true,
  "clarifyThreshold": 0.7,
  "ensemble": true,
  "rpc": true,
  "rpcTimeoutMs": 6000,
  "switchTool": true,
  "agentAllowlist": [],
  "agentFallback": true,
  "highRiskAgent": "plan",
  "lowRiskAgent": "build",
  "decisionCache": true,
  "decisionCacheMs": 60000,
  "contextPolicy": true,
  "compactionPolicy": true,
  "retryPolicy": true,
  "retryDecisionMs": 1200,
  "retryConfidence": 0.6,
  "postTaskGate": false,
  "postTaskGateMs": 60000,
  "failureMode": "open",
  "subagentDecision": true,
  "subagentMaxChoices": 12,
  "workflowGates": true,
  "gateCategories": ["deploy", "destructive", "credentials", "publish"],
  "approvalEffect": "ask",
  "deterministicFloor": true,
  "categoryGates": true,
  "categoryEffect": {},
  "shellTimeoutCapMs": 600000,
  "shellEnv": {},
  "afterToolAudit": true,
  "generatePolicy": true,
  "handoffPolicy": true,
  "delegationPolicy": true,
  "delegationHighRisk": 0.9,
  "delegationLowRisk": 0.2
}
```

Additional model-related options: `modelID`, `ensembleModels`, `fallbackModelID`.

Agent allowlists are split by purpose: `autoAgentAllowlist`, `switchAgentAllowlist`, and
`subagentAllowlist`. When they are unset, the legacy `agentAllowlist` is migrated; the switch list is
expanded to keep the five specialists reachable. Handoff targets are the live-catalog specialists
`researcher`, `code-reviewer`, `security-auditor`, `qa-verifier`, and `documentation-reviewer`.

### Agent switching

Two layers, so you don't have to type a mode:

1. **Per prompt (already active):** the decision model discovers every non-hidden primary/all agent
   from `ctx.agent.list()` and picks one. By default `agentAllowlist` is `[]` (no hardcoded list), so
   the whole discovered catalog is offered — all of it, uncapped by `maxChoices` (that limit applies
   only to skills). Set `agentAllowlist: ["build", "plan"]` to restrict the menu to specific agents.
   The agent question states when to pick `plan` vs `build` for design/implementation work.
   If the decision model returns `keep`, an invalid id, or fails, `agentFallback` applies a
   deterministic rule: high risk (≥ `highRisk`) → `highRiskAgent` (`plan`), otherwise →
   `lowRiskAgent` (`build`). Explicit `@agent` mentions always win. The injected context block says
   `Agent selected by decision model: …` or `… by risk fallback: …`.
2. **Mid-task (model-triggered):** the working model can call `tools.decisions.switch_agent({
   agent: "<any discovered agent id>", reason: "…" })` when it decides the work needs a different
   mode. The plugin validates the target against the live agent list (and allowlist, if set), calls
   `ctx.session.switchAgent`, writes an `opencode-decisions-switch` instruction, and records an
   `agent-switch` entry in the ledger.

**Limitation:** OpenCode V2 does not support a true mid-turn agent swap — `agent` is readonly in every
per-model-call hook, and `switchAgent` changes *subsequent requests*. The tool therefore takes effect
from the next step/request, not instantly inside the current tool call. It does not override an
explicit `@agent` mention.

### Default subagent delegation

This plugin does **not** replace OpenCode's built-in `subagent` tool. It stays in charge of launching
children, background execution, reports, and model selection. The plugin only adds an `execute.before`
hook: when the model calls `subagent` **without** an explicit `agent`, the decision model picks the
best subagent type from the live catalog (`ctx.agent.list()`, mode `subagent` or `all`) and the plugin
sets `input.agent`. An explicit `agent` always wins. The decision model is given the task prompt but
never logs it; the ledger stores only the chosen agent id, session, message, and tool id.

`subagentMaxChoices` caps the agent menu (default 12). Set `subagentDecision: false` to disable this
hook entirely. With `modelRouting: "auto"` and `modelRoutingSubagents: true`, the same hook also fills
`input.model` from the model-picker recommendation when the caller omitted `model`; an explicit model
always wins. See [Model routing](#model-routing) below.

### Model routing

The plugin can also choose the **chat model** for the classified job. This is a separate axis from
agent choice: the agent decides what tools and posture to use, the model decides which weights answer.

Set `modelRouting` to one of:

| Value | Behavior |
| --- | --- |
| `advisory` (default) | Adds a `Model recommended by model-picker: …` line to the context block. No switch. |
| `auto` | Calls `ctx.session.switchModel({ sessionID, model: { providerID, id } })` and records a `model-switch` ledger entry. Effective from the next request. |
| `off` | Disables archetype classification, subagent model fill, and `decisions.switch_model`. |

Configuration is read from `~/.config/opencode/decisions-model-routing.json`, merged over the built-in
defaults (and under `ctx.options` if the plugin is ever registered there):

```jsonc
{
  "modelRouting": "auto",
  "modelRoutingAccess": "included",     // included | subscription | unlimited | local
  "modelRoutingAllow": [],             // when non-empty, route only to these models
  "modelRoutingDeny": [],              // always exclude these models
  "modelRoutingMinConfidence": 0.65,
  "modelRoutingArchetypeQuestion": true,
  "modelRoutingSubagents": true,
  "modelRoutingSwitchTool": true,
  "modelRoutingRefresh": "session",
  "modelRoutingRefreshMs": 21600000,
  "modelRoutingQuotaFloor": 0.35,        // free-models-only when any go window has less left
  "modelRoutingSwitchCooldownMs": 600000, // min time between model switches per session
  "modelRoutingJevChoice": true,         // decision model picks the final model among eligible candidates
  "modelRoutingCandidateLimit": 10       // how many hard-filtered candidates jev sees
}
```

**Model filters.** `modelRoutingAllow` and `modelRoutingDeny` accept `"provider/model"` or bare
model IDs. With a non-empty allowlist the router walks the archetype's ranked results and takes the
first allowed, live, unpaused, in-budget model (`pickKey: "allowlist"`); if none matches it does not
switch. The deny list applies to every pick. Use them to keep the router on the models you want
without hiding anything from `/models`.

**Decision-model model choice.** With `modelRoutingJevChoice` on (the default), model selection is
two-phase: deterministic code first hard-filters the archetype's ranked models (live, not paused,
allow/deny, quota free-only, 5h budget), then a second decision-model call chooses the final model
from up to `modelRoutingCandidateLimit` candidates, each described by its archetype score, coverage,
price, speed, context, caps and strongest benchmarks. The choice is accepted only at confidence
≥ `modelRoutingMinConfidence` and is re-validated against every hard filter before applying
(`pickKey: "jev-choice"`, ledger `modelPickSource: "jev"`); otherwise the deterministic pick wins.
Set `modelRoutingJevChoice: false` to restore the old rank-#1 behaviour.

**Quota guard.** `modelRoutingQuotaFloor` (default `0.35`) is the fraction of each opencode-go
subscription window (5h rolling, 7d weekly, 30d monthly) that must remain. The router reads
`experimental.usage.limits` (cached 5 minutes) and, when any window is at or below the floor or
exhausted, routes to free models only (zero-cost catalogue entries; `console-*` BYOK providers are excluded — their zero pricing is a placeholder and billing happens on the external account). `0` disables the guard.

**Switch cooldown.** `modelRoutingSwitchCooldownMs` (default 10 minutes) is the minimum time between
model switches in one session. Within the cooldown the router keeps the current model and re-checks
on the next prompt; the pending archetype change is not lost. `0` disables it.

**How it resolves.** The prompt hook adds one `archetype` choice question to its existing decision
call (same round trip). The 14 archetypes match the model-picker catalogue: `deep-analysis`,
`code-review`, `agentic-execution`, `long-context-review`, `docs-knowledge-work`, `multimodal`,
`fast-scouting`, `reliable-execution`, `sre-devops`, `security-audit`, `scientific-research`,
`hallucination-resistant-qa`, `cost-efficient-coding`, `professional-knowledge-work`. If the answer is
missing, the plugin maps `task_type` (`review` → `code-review`, `feature` → `agentic-execution`, …),
treats image attachments as `multimodal`, and recognizes `security` / `sre` / `devops` / `infra` agent
ids.

The ranking source is `~/Projects/model-picker/data/recommendations.json`; the 5-hour budgets come from
`data/opencode-go-plan.json`. There is no hardcoded model list and no second decision engine — the
decision model classifies the job and (by default) picks the final model among the hard-filtered
candidates, model-picker ranks the callable models, and this plugin applies the winner.

**Guards.** A candidate must be in the live `ctx.model.list()` catalogue. Paused models are rejected by
both full id and base id. A subscription model is skipped once its recorded usage reaches 80% of its
`requests_per_5h` limit, falling through to the next pick. The default `modelRoutingAccess: "included"`
order is `best` → `best_unlimited` → `best_local`; `subscription`, `unlimited`, and `local` have their
own orders. A session keeps its current archetype unless the classification changes with confidence
≥ `modelRoutingMinConfidence` or it is the first prompt.

**Freshness.** On setup, `refreshIfStale` checks `recommendations.json`; if it is older than
`modelRoutingRefreshMs` (6h), it spawns `~/Projects/model-picker/refresh.sh catalogue` detached and
lock-guarded. The scheduled weekly full refresh lives outside the plugin. A missing or stale file is
fail-open: no switch, one audit entry, and the prompt continues.

**On demand.** `tools.decisions.switch_model({ archetype, reason })` resolves the archetype and switches
the session; `{ model: "provider/model-id", reason }` switches to an explicit model after validating it
against the live catalogue. Both take effect from the next request.

### Agent routing (per-prompt and mid-task)

The plugin classifies the agent at prompt admission: when the decision model picks an agent (or the
risk fallback chooses one), `ctx.session.switchAgent` is called so the next request runs under that
agent. This is **unconditional** at admission — there is no `agentRouting` toggle for the per-prompt
path; only an explicit `@agent` mention in the prompt overrides it.

On top of that, `agentRoutingMidTask: true` enables **periodic re-classification during a prompt's
execution**. An `execute.before` hook tracks tool-call counters per session and asks the decision model
which agent should handle the next step when either:

- a trigger tool is about to run (`shell`, `write`, `edit`, `subagent` by default), or
- N tool calls have accumulated (`agentRoutingMidTaskEvery`, default 5).

The decision model is given the current task type, current session agent, a summary of the tool
input, and role/phase guidance: read-only specialists (researcher, code-reviewer, security-auditor,
qa-verifier, documentation-reviewer) for research/review/verification, `build` for writes and shell
mutations, `plan` for design decisions; it is told never to keep an agent just to avoid a switch.
It answers an `agent` choice question. If the answer names a different live agent with
confidence ≥ `agentRoutingMidTaskMinConfidence` (default 0.65), the plugin calls `switchAgent` and
records a `agent-switch` audit=mid-task ledger entry. Low-confidence answers are recorded as an audit
but do not switch. The session keeps its current agent otherwise.

```jsonc
{
  "agentRoutingMidTask": true,
  "agentRoutingMidTaskEvery": 5,
  "agentRoutingMidTaskTriggerTools": ["shell", "write", "edit", "subagent"],
  "agentRoutingMidTaskMinConfidence": 0.65
}
```

The hook skips the plugin's own tools (`decisions.decide`, `decisions.switch_agent`, `switch_model`,
`handoff`, `return_to_owner`) so there is no recursion; their calls still count toward the period.
The hook is fail-open — any error is routed through `onFailure` and the tool call proceeds.

### Routing transparency and feedback

**Per-session instructions entry.** On the first prompt of each session (when `modelRouting !== "off"`),
the plugin writes an instructions entry `opencode-decisions-routing-info` explaining the routing system,
override mechanisms, and feedback loop. It names all seven agents with their roles, states that switching is
autonomous (no permission needed), and marks the five specialists as read-only with a switch back to `build`
for edits. This is tracked via `ctx.storage` key `routing-info-v2-written/<sessionID>` to avoid duplicate
writes; the v2 key repaints sessions first seen under the older v1 key. The entry is visible to every agent in
the session context.

**Global documentation.** The routing system is also documented in `~/.config/opencode/AGENTS.md` rule 12
(AUTOMATED ROUTING AWARENESS), so every agent session is aware of the routing and can cooperate with it.

**Feedback loop.** An `execute.after` hook records session outcomes in the ledger. After each tool call,
the hook checks if the session has an outcome (succeeded/failed) via `ctx.session.get`. If yes and the
session hasn't been recorded yet (tracked via `ctx.storage` key `routing-outcome-recorded/<sessionID>`):

- Records a `routing-outcome` ledger entry with: outcome, modelSwitches count, agentSwitches count,
  finalModel, finalAgent, timestamp.
- If outcome === "failed" AND (modelSwitches > 0 OR agentSwitches > 0): records an `audit: routing-failure`
  entry for later analysis.

This enables post-hoc analysis of routing quality. Query the ledger:
```
decisions/ledger?kind=routing-outcome
decisions/ledger?kind=audit&audit=routing-failure
```

The feedback loop does NOT automatically adjust model-picker weights or archetype benchmark weights.
The user reviews failures periodically and adjusts manually if needed.

**Improved archetype classification.** The archetype question instruction now lists all 14 archetypes
with their descriptions (from `recommendations.json`), so the decision model has better context when
classifying. The archetype classification and pick key are recorded in the ledger (`model-switch` entries)
but NOT shown in the context block (to reduce noise). The agent sees only the final model, not the archetype.

### Delegation contracts and handoff

With `delegationPolicy: true` (default), the same `execute.before` hook also asks the decision model
for the narrowest scope sufficient for the task. `read-only` and `reversible` scopes get bounded
autonomy; `consequential` scope or a deterministic high-impact target requires a human. The decision
model cannot upgrade authority on its own: `leastPrivilegeAgent` may downgrade a read-only pick to a
read-oriented specialist, and a `requires-human` contract suppresses the automatic `agent` rewrite.
Sanitized contract fields (`task_id`, `scope`, `risk`, `authority`, `correlationId`) are folded into the
single `subagent-agent` ledger entry.

`handoffPolicy: true` registers two tools in the `decisions` namespace:

- `tools.decisions.handoff({ agent, responsibility, objective?, task_id?, reason? })` validates the
  target against live specialist agents, switches the session, and writes a structured handoff frame.
- `tools.decisions.return_to_owner({ findings, outstanding?, escalation? })` pops the frame, returns
  the session to the previous owner, and publishes the structured result.

Both update an `opencode-decisions-handoff` instruction block and write audit entries. Text is
sanitized (secret patterns redacted, length capped) before storage. Handoff depth is capped at 5;
exceeding it returns `handoff-depth-limit` rather than stacking another frame.

### In-session policy hooks

`contextPolicy` and `compactionPolicy` re-inject the saved task/risk/verification record on every
agent-loop model call and into compaction prompts, so the policy survives long sessions.
`retryPolicy` asks the decision model (bounded by `retryDecisionMs`) whether a provider failure is
worth retrying; it only overrides OpenCode's decision when confidence crosses `retryConfidence`,
and otherwise leaves the built-in decision untouched.

**Model failover** (`modelFailover`, on by default) runs before that question. Provider-classified
failures — `ECONNREFUSED`, timeouts, `fetch failed`, queue limits, HTTP 408/425/429/5xx, and dead
401/403/404 account/model errors — are not retried on the same account past
`modelFailoverMaxAttempts` (default 2 tries): the retry is vetoed, the `provider/model` pair is
marked suspect for `modelFailoverSuspectTtlMs` (default 15 min, storage key
`model-failover/suspects`), and the session is switched to the next candidate — the same model ID
on another live provider first (`modelFailoverPreferSameModelOtherProvider`), then the archetype's
ranked list excluding failed/suspect models, respecting allow/deny, paused, budget and the
quota-guard free-only rule, and bypassing the switch cooldown. The switch applies from the next
request (the retry hook cannot change the in-flight attempt's model), an
`opencode-decisions-failover` instructions entry explains it, and an `audit: model-failover`
ledger entry records from/to/reason. Context-overflow and cancellation failures are excluded —
compaction handles those. Verified live 2026-12-10: a session on dead
`lmstudio/openai/gpt-oss-20b` failed over at attempt 2 to
`console-nvidia/nvidia/nemotron-3-ultra-550b-a55b` instead of retrying to attempt 10.
Failover also fires earlier when the decision model vetoes a retry or OpenCode proposes no retry
on a provider failure. After switching, a synthetic continue (episode-capped by
`modelFailoverAutoResumeMax` per `modelFailoverAutoResumeWindowMs`) makes the new model resume the
task unattended. A second trigger subscribes to `session.execution.failed` for pre-flight failures
(e.g. `provider.no-route`) that never reach the retry hook; the two triggers are deduped per failed
model. Verified live 2026-12-10: dead `lmstudio/openai/gpt-oss-20b` and
`google/antigravity-gemini-4-hydrogen-high` (both `provider.no-route`) fail over with an unattended
synthetic-continue reply, and two different dead models 6s apart both fail over.

`postTaskGate` is **off by default**. When enabled, it subscribes to `session.idle`; for a session
whose stored risk is ≥ `highRisk`, it asks whether human review is needed and, if so, injects a
synthetic review request. A per-session cooldown (`postTaskGateMs`) prevents loops.

All hooks are fail-open by default. Set `failureMode: "closed"` to inject a
`<opencode-decisions-failure>` block into the prompt instruction and agent-loop system context when
the decision subsystem is unavailable; this does not block prompts.

### Governance and observability

The ledger stores decisions and audit entries under `decisions/` in `ctx.storage`. Sanitized entries
contain timestamps, kind, model, latency, numeric answers, and audit metadata — never prompt text,
raw provider responses, or error strings.

- `/decisions-ledger [kind] [limit]` lists entries, optionally filtered by kind.
- `/decisions-stats` reports totals, success/error counts, per-kind and per-model counts, and average
  decision latency.
- `/decisions-export [kind] [limit]` emits sanitized JSON.
- The same data is available over the authenticated RPC via `ledger` and `stats` methods.

Audit entries are recorded for approval gates (`approval-gate`), shell gates (`shell-gate`), tool results
(`tool-completed`/`tool-error`), agent switches (`agent-switch`), compaction, retry-policy failures, and
subagent-decision failures. Use `/decisions-ledger audit` or the RPC `ledger` method with `{"audit":"..."}`
to inspect them.

### HTTP decision RPC

For a separate process (e.g. an MCP router), the plugin registers a generic RPC at
`POST /api/rpc/decisions/{choose,models,ledger,stats}`. It is **not** a new OpenCode tool.
Model selection is in the payload, so any model OpenCode reports with `type: "decision"` can be used;
omitting `model`/`providerID` uses the plugin's configured default.

**Authentication is two layers:**

1. OpenCode server HTTP Basic auth (`opencode` / its generated password). The router must supply it.
2. A per-client token in the RPC payload. Tokens are read at setup from
   `~/.config/opencode/decisions-rpc-tokens.json`, e.g.:
   ```json
   { "universal-hub": "<token>" }
   ```
   Create it without printing the secret:
   ```bash
   umask 077 && printf '{"universal-hub":"%s"}\n' "$(openssl rand -hex 32)" > ~/.config/opencode/decisions-rpc-tokens.json
   ```
   If the file is missing/empty, or the token is missing/wrong, the RPC returns `unauthorized`.

`choose` request:

```json
{
  "question": "Which tool answers: what time is it?",
  "choices": ["time-get_current_time", "fetch-fetch"],
  "state": "tool name — tool description ...",
  "model": "jev-1.13",
  "providerID": "opencode",
  "token": "<token>"
}
```

Response (top-level, no wrapper):

```json
{"choice":"time-get_current_time","model":"jev-1.13","confidence":1,"probabilities":[]}
```

Errors are `decision_failed` (with `reason`), `unsupported_model` (with `model`), `ledger_failed`
(with `reason`), and `unauthorized` (with `reason`). A returned choice outside `choices` is always
`decision_failed` — never invented. `models` takes `{"token":"..."}` and returns the list of decision
models OpenCode reports. `ledger` takes `{"token":"...","kind?","audit?","limit?","since?","until?"}`
and returns sanitized entries. `stats` takes `{"token":"..."}` and returns aggregate counts plus
average decision latency. All four methods require the same per-client token.

Prompts, tokens, credentials, and raw provider responses are never logged. This plugin does not manage
MCP servers; wiring this RPC into one or many MCPs is the router's job.

### Limits / caveats

- Decision models are not chat models; `modelRouting: "off"` or `"advisory"` keeps them out of model choice entirely.
- With `modelRouting: "auto"` the plugin **does** change the main session model and can fill a subagent's `model`. The switch takes effect from the next request, not inside the current model call. Set `"off"` to restore purely advisory behavior.
- Model routing depends on `~/Projects/model-picker` being present and current; missing or stale recommendations fail open with an audit entry.
- The prompt hook sees the prompt before skills resolve; explicit `@agent` mentions are preserved.
- Decision calls happen in addition to the router's calls. The free endpoint reports cost 0.
- The free decision model is limited-time. See [`research/`](research/) before relying on it.
- The unified approval gate runs after configured permission rules and only for `allow`/`ask` decisions;
  an explicit configured `deny` is final. It is risk-aware: category text alone never gates low-risk work,
  but a deterministic high-impact target or risk ≥ `highRisk` does. Set `"approvalEffect":"deny"` to block
  gated operations outright, or keep the default `"ask"` for a human decision. A per-tool-call marker prevents
  re-asking after approval. The `fork` hook was not wired because it exposes only the new session ID, not the
  source session, so risk state cannot be copied safely.
- Ensemble calls use paid decision models only on high-risk prompts. Set `"ensemble": false` to avoid
  that cost.

## Related

- [`research/jev-router-candidates.md`](research/jev-router-candidates.md) — full vetting record and model background.
- OpenCode plugin docs: <https://opencode.ai/docs/build/plugins/server.md>
- Console models: <https://opencode.ai/docs/console/models/>
