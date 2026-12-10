# opencode-decisions — project summary

**As of:** 2026-12-06
**Repo:** https://github.com/sudo455/opencode-decisions  
**Plugin entrypoint:** `plugins/opencode-decisions/index.js`  
**Runtime:** auto-discovered by OpenCode from `~/.config/opencode/plugins/opencode-decisions` (symlink to the repo); not registered in `opencode.json`.

## Purpose

Make OpenCode's free decision model usable as a first-class policy input without replacing the user's working chat model. The plugin asks a decision model short, typed questions at prompt admission and on selected lifecycle events, then applies the answers as advisory context, tool-input rewrites, or ledger entries.

OpenCode's built-in `subagent` tool remains the delegation mechanism. The plugin does **not** create its own child sessions. It fills the optional `agent` field when the caller left it empty, and it can also fill the optional `model` field from a model-picker recommendation when routing is in `auto` mode. The same routing policy can switch the main session model per classified job. Paused providers and models without 5-hour budget headroom are never selected.

## What was built

### Core decision surface
- **Prompt hook** — once at admission, asks `task_type`, `risk`, `agent`, `skill`, and `ambiguous`.
- **Idempotent instruction block** — writes `<context key="opencode-decisions">…</context>` with task guidance, verification depth, selected agent/skill, and clarification when needed.
- **`decisions.decide` tool** — typed `predicate` / `choice` / `score` questions from inside the agent runtime.
- **`decisions.switch_agent` tool** — switches the session to any live, non-hidden primary/all agent. Explicit `@agent` mentions win.
- **`decisions.handoff` / `decisions.return_to_owner` tools** — transfer the current session to a live specialist and back with a sanitized, structured record; depth-capped and audited.
- **`/decide` command** — yes/no question fed back into the session.
- **Multi-model ensemble** — high-risk prompts are cross-checked against the configured decision models; disagreement injects a human-review note.
- **Decision cache** — identical successful decisions are cached in `ctx.storage` for 60s by default.

### Policy hooks
- **Context hook** — re-injects the stored task/risk/verification block on every agent-loop model call.
- **Compaction hook** — tells the summarizer to preserve that policy block.
- **Retry hook** — on provider failure, asks the decision model whether to retry; overrides OpenCode's decision only above the configured confidence, otherwise leaves it untouched.
- **Unified approval gate** — `riskGate` records risk and a single `permission.evaluate` hook gates deterministic high-impact targets or risk ≥ `highRisk`; low-risk category matches no longer gate, and a per-call marker prevents re-asking after approval. No second `permission.assert` path.
- **Shell and result hooks** — `shell.create.before` marks gated commands and caps timeout; `tool.execute.after` audits status without result text; `session.generate` receives the stored policy block.
- **Least privilege** — removes write tools for low-risk research/review/docs tasks when enabled.
- **Post-task gate** — opt-in `session.idle` check for high-risk work, with cooldown and a synthetic review request.

### Native subagent delegation
- `execute.before` hook sees `subagent` calls without an explicit `agent`.
- Discovers live non-hidden agents with `mode: subagent` or `mode: all`.
- Asks the decision model to pick the agent and the narrowest authority scope (`read-only` / `reversible` / `consequential`).
- Deterministic policy sets authority: consequential or high-impact targets require a human; read-only/reversible work is bounded. `leastPrivilegeAgent` may downgrade read-only picks.
- Writes `event.input.agent` only if the pick is in the live list and the contract does not require a human.
- Records one sanitized `subagent-agent` ledger entry with contract fields; failures are fail-open with an audit entry.

### Model routing (model-picker integration)

`modelRouting` decides whether the plugin also chooses the **chat model** for the classified job. Default `advisory`; set `auto` to apply, `off` to disable. Configuration lives in `~/.config/opencode/decisions-model-routing.json`, merged over `DEFAULT_OPTIONS` (and under `ctx.options` if set).

- **Archetype** — the prompt hook adds an `archetype` choice (14 job archetypes) to the same decision call. If the answer is missing, it falls back to the `task_type` map (`review` → `code-review`, `feature` → `agentic-execution`, …), image attachments → `multimodal`, and agent ids containing `security` / `sre` / `devops` / `infra`.
- **Ranking source** — `~/Projects/model-picker/data/recommendations.json`; budgets from `data/opencode-go-plan.json`. No second decision engine, no hardcoded model list.
- **Access filter** — `modelRoutingAccess` defaults to `included` (subscription + unlimited + local, never paused). Picks order for `included` is `best` → `best_unlimited` → `best_local`; `subscription` / `unlimited` / `local` have their own orders.
- **Guards** — the model must be in the live `ctx.model.list()`; paused models are rejected by full id and base id; a subscription model is skipped once its recorded 5h usage reaches 80% of `requests_per_5h`, falling through to the next pick.
- **Hysteresis** — a session keeps its current archetype unless the classification changes and confidence ≥ `modelRoutingMinConfidence` (0.65), or it is the first prompt. Same archetype never re-switches.
- **Application** — `auto` calls `ctx.session.switchModel({sessionID, model:{providerID,id}})`; the change is effective from the next request. `advisory` only writes a line into the `<context key="opencode-decisions">` block.
- **Subagents** — with `modelRoutingSubagents`, an `execute.before` hook fills `input.model` when the caller omitted it; an explicit `model` always wins. It inherits the session archetype or derives one from the stored risk `task`.
- **Tool** — `decisions.switch_model({archetype | model, reason})` switches the session model on demand, validating the target against the live catalogue.
- **Ledger** — every switch writes a `model-switch` entry (`from`, `to`, `archetype`, `pick`, `switched`); a resolution miss writes an audit `model-route-miss`.
- **Freshness** — `refreshIfStale` on setup spawns `~/Projects/model-picker/refresh.sh catalogue` (detached, lock-guarded) when `recommendations.json` is older than `modelRoutingRefreshMs` (6h). The scheduled weekly full refresh lives outside the plugin.
- **Failure** — any routing error is fail-open: no switch, an audit entry, and the prompt proceeds.

### Agent routing (per-prompt and mid-task)

- **Per-prompt (unconditional)** — the decision model's agent answer (or risk fallback) is applied at prompt admission via `ctx.session.switchAgent`. No toggle; only an explicit `@agent` mention in the prompt overrides it.
- **Mid-task (gated)** — `agentRoutingMidTask: true` enables periodic re-classification during a prompt's execution. An `execute.before` hook tracks tool-call counters per session and asks the decision model which agent should handle the next step on trigger tools (`shell`, `write`, `edit`, `subagent` by default) or every N calls (`agentRoutingMidTaskEvery`, default 5).
- **Decision input** — the model sees the current `task` type, current session agent, and a summary of the tool input; answers an `agent` choice question including `keep` to retain the current agent.
- **Switch** — if the answer names a different live agent with confidence ≥ `agentRoutingMidTaskMinConfidence` (default 0.65), `ctx.session.switchAgent` is called and a `agent-switch` audit=mid-task ledger entry is recorded. Low-confidence answers are recorded as audit but do not switch.
- **Failure** — any routing error is fail-open: tool call proceeds; `onFailure` logs the error.

### Specialist handoff
- `decisions.handoff` validates the target against live specialists and switches the session.
- A structured frame records objective, responsibility, constraints, authorization, verified facts, evidence, decisions, files, and completed work.
- `decisions.return_to_owner` pops the frame and publishes findings, outstanding issues, and escalation.
- Both write an `opencode-decisions-handoff` instruction block and sanitized audit entries; depth is capped at 5.

### Governance and observability
- **Sanitized ledger** — `decisions/` entries in `ctx.storage`; prompt text, raw provider responses, and error strings are never exported.
- **Ledger query** — filter by `kind`, `audit`, `since`, `until`, `limit`; newest first.
- **Stats** — total, by kind, by model, errors, successes, average duration, last activity.
- **Commands** — `/decisions-ledger [kind] [limit]`, `/decisions-stats`, `/decisions-export [kind] [limit]`.
- **Audit entries** — approval gates, shell gates, tool results, compaction policy, retry failure, subagent decision failure, agent switch, post-task gate.
- **`failureMode`** — default `open`; `closed` injects an explicit failure notice rather than silently continuing.

### HTTP decision RPC
Registered as `Rpc.define({ id: "decisions", events: {} })`.

- `choose` — `{question, choices, state?, model?, providerID?, token}` → `{choice, model?, confidence?, probabilities?}`.
- `models` — lists models OpenCode reports with `type: "decision"`.
- `ledger` — sanitized filtered entries.
- `stats` — aggregate ledger statistics.

Wire format: `POST /api/rpc/decisions/{method}` with `{"input":{...}}` and `location.directory` set to the project directory. Two auth layers: OpenCode HTTP Basic auth plus a per-client token in the RPC payload. Transport is loopback HTTP; no new server and no TLS were added.

The generic contract lives in `lib/rpc-definition.js` so it can be unit-tested without OpenCode's runtime-only `@opencode/plugin/rpc` module. `rpc.js` is only the `Rpc.define(...)` wrapper.

## Verification

- `npm test` — 171 tests, all passing. Covers ledger sanitization/filters/stats, cache TTL and fingerprinting, `decide()` cache/error/ledger behavior, risk storage, RPC contract, native subagent agent selection (including explicit-agent short-circuit and fail-open), delegation contracts (scope/authority/least privilege/sanitization), handoff frames and stack push/pop, workflow gate helpers (risk-aware approval, shell guards, tool-result audits), model routing (archetype mapping, access picks, live/paused guards, 5h budget fallback, hysteresis, auto/advisory switching, subagent inheritance, allow/deny filters, free-model detection including console-* BYOK exclusion, subscription quota-floor fallback, switch cooldown, decision-model choice among hard-filtered candidates with filter re-validation, global free-model fallback, candidate evidence descriptions), mid-task agent re-classification (period/trigger counting, skip-tool handling, confidence-gated switch vs keep/invalid/low-confidence, role-based phase guidance), feedback loop (outcome recording, failure flagging, idempotency, session state extraction), loop guard (normalization, fingerprints, progress-aware repeats, compress storm, retry limits), routing info entry (per-session write, idempotency, put failure handling, all-agent awareness with read-only roles, v2 repaint), and provider-failure failover (failure classification including provider.unknown/disposed, suspect TTL pruning, ranked walk excluding failed/suspect models, bare-ID matching, jev-veto and no-retry-proposal failover triggers, episode-capped synthetic auto-resume, `session.execution.failed` second trigger for pre-flight no-route failures, per-model failover dedupe).
- `node --check` — passed on `index.js`, `rpc.js`, and all `lib/*.js`.
- Hot reload with explicit `location.directory` — plugin loads cleanly; `opencode plugin list` shows `opencode-decisions local`.
- Live RPC probes — `stats` and `ledger` returned real, sanitized data.
- Live tool probe — `decisions.decide` returned a typed answer after the test/refactor changes.
- Live routing proof — a shared-server session prompted with a code-review task switched to `opencode-go/gemini-4-argon`; the instruction block recorded `Model selected by model-picker: opencode-go/gemini-4-argon (code-review/best); effective from the next request.`
- Secret scan — no secret-shaped values in the diff; RPC token occurrence in `opencode.log` is zero.

## Security notes

- RPC token file: `~/.config/opencode/decisions-rpc-tokens.json` (mode 600). Read it yourself in the Python router; never print it and never pass it via `opencode api --data` (OpenCode logs CLI args).
- `~/.secrets/opencode-api-key` exists but is unused by the current router path.
- The revoked `knowledgegraph` Authorization token was removed from the live config long ago; its old backup was deleted.
- No prompt text, raw provider response, or token value is written to the ledger or logs by this plugin.

## Known limitations

- A true mid-turn agent swap is impossible in OpenCode V2; `switch_agent` applies from the next request/step.
- Model routing depends on `~/Projects/model-picker` being present and its recommendations being current. If the file is missing or stale beyond the refresh window, the plugin fails open (no switch) and writes an audit entry. `switch_model` and `modelRouting=auto` take effect from the next request, not mid-turn.
- Model routing trusts the access tiers in `recommendations.json`. Paused providers are excluded from picks at build time and rejected again at resolve time, but a provider that runs out of credits between builds can still fail at call time; the 5h budget guard covers plan-listed subscription models only.
- Audit entries are implemented but were not exercised live with a forced permission denial.
- The untracked `~/` directory in the repo tree is an mcp-smart-router cache artifact and is intentionally left alone.

## Layout

```text
README.md                              user-facing docs
SUMMARY.md                             this file
package.json                           npm test runner
research/jev-router-candidates.md      vetting record and background
plugins/opencode-decisions/
  index.js                             plugin setup, hooks, tools, commands, RPC handlers
  rpc.js                               Rpc.define wrapper
  lib/rpc-definition.js                testable RPC schema
  lib/decide.js                        shared decision caller
  lib/cache.js                         short-lived decision cache
  lib/ledger.js                        sanitized ledger/query/stats
  lib/risk.js                          per-session risk state
  lib/models.js                        decision-model endpoint IDs
  lib/subagent.js                      native subagent agent-pick + contract helper
  lib/delegation.js                    pure delegation contract / least-privilege helpers
  lib/handoff.js                       pure specialist handoff frame / stack helpers
  lib/workflow.js                      category, risk-aware gate, shell and audit helpers
  lib/model-routing.js                 pure model-picker selection policy
  lib/model-router.js                  runtime resolver: live models, budgets, switch, refresh
  lib/agent-midtask.js                 pure mid-task agent re-classification policy
  lib/feedback.js                      pure feedback loop: session outcome recording, failure flagging
  lib/loop-guard.js                   pure loop detection: normalization, fingerprints, progress-aware repeats
  lib/failover.js                     pure provider-failure classification + suspect TTL helpers
  lib/routing-info.js                  pure per-session routing info instructions entry
tests/*.test.js                        node:test suite
```
