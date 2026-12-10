// Pure mid-task agent re-classification policy.
//
// Two pure functions:
//   - shouldReclassify: given prior state, event, and config, decide whether
//     to ask the decision model this call and return the next state.
//   - applyDecision: given the decision answer, the current session agent,
//     the live agent list, and the confidence threshold, return the action
//     to take ("switch", "keep", "same", "invalid", "low-confidence").
//
// Both are side-effect-free so they can be unit-tested without a ctx.

const SKIP_TOOLS = new Set([
  "decisions.decide",
  "decisions.switch_agent",
  "decisions.switch_model",
  "decisions.handoff",
  "decisions.return_to_owner",
]);

/**
 * @param {object} state - Prior state {toolCount: number}
 * @param {object} event - {tool: string, input?: any}
 * @param {object} opt - {triggerTools: string[], every: number}
 * @returns {{should: boolean, state: {toolCount: number}}}
 */
export function shouldReclassify(state, event, opt) {
  if (!event || typeof event.tool !== "string") {
    return { should: false, state: state || { toolCount: 0 } };
  }
  const next = { toolCount: ((state && state.toolCount) || 0) + 1 };
  if (SKIP_TOOLS.has(event.tool)) {
    return { should: false, state: next };
  }
  const triggerTools = Array.isArray(opt.triggerTools) ? opt.triggerTools : [];
  const isTrigger = triggerTools.includes(event.tool);
  const every = typeof opt.every === "number" && opt.every > 0 ? opt.every : 5;
  const periodHit = next.toolCount >= every;
  if (!isTrigger && !periodHit) {
    return { should: false, state: next };
  }
  return { should: true, state: { toolCount: 0 } };
}

/**
 * @param {{choice?: string, confidence?: number}|undefined} answer
 * @param {string|undefined} currentAgent
 * @param {Array<{id: string}>} liveAgents
 * @param {{minConfidence: number}} opt
 * @returns {{action: "switch"|"keep"|"same"|"invalid"|"low-confidence", agent?: string, confidence?: number, threshold?: number}}
 */
export function applyDecision(answer, currentAgent, liveAgents, opt) {
  const choice =
    typeof answer?.choice === "string" && answer.choice !== "keep"
      ? answer.choice
      : undefined;
  if (!choice) return { action: "keep" };
  if (!Array.isArray(liveAgents) || !liveAgents.some((a) => a && a.id === choice)) {
    return { action: "invalid", agent: choice };
  }
  if (choice === currentAgent) return { action: "same" };
  const confidence =
    typeof answer?.confidence === "number" ? answer.confidence : 1;
  const minConfidence =
    typeof opt?.minConfidence === "number" ? opt.minConfidence : 0.65;
  if (confidence < minConfidence) {
    return { action: "low-confidence", agent: choice, confidence, threshold: minConfidence };
  }
  return { action: "switch", agent: choice, confidence };
}
