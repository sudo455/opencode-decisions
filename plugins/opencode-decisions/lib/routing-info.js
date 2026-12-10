// Per-session routing info instructions entry.
// Pure logic extracted from the prompt hook in index.js for testability.

// v2 prefix repaints existing sessions: sessions marked with the v1 key get
// the new agent-awareness text on their next prompt without a restart.
const ROUTING_INFO_KEY_PREFIX = "routing-info-v2-written/";
const INSTRUCTIONS_KEY = "opencode-decisions-routing-info";

const ROUTING_INFO_VALUE = [
  "This session uses automated model/agent routing (opencode-decisions plugin).",
  "Your prompt is classified into one of 14 archetypes; the best model from model-picker's rankings is selected.",
  "Agent switching is automatic and autonomous: you do not need permission or user confirmation to change agents between requests, and you should not resist, hide or apologize for a switch. An agent change between requests means the router picked the agent best suited to the current phase of work.",
  "Available agents and roles: build (implementation, edits, shell mutations); plan (design decisions, risky/irreversible work, multi-step planning); researcher (deep research and evidence gathering); code-reviewer (independent review of changes with file/line evidence); security-auditor (secret exposure, permissions, injection, enforcement); qa-verifier (acceptance checks and tests); documentation-reviewer (factual documentation verification).",
  "The five specialists (researcher, code-reviewer, security-auditor, qa-verifier, documentation-reviewer) are READ-ONLY: they cannot edit files or run mutating commands. Choose a specialist for research/review/verification phases, then switch back to build as soon as edits are needed. Never pick a specialist for a step that requires writes.",
  "Mid-task, the agent is re-evaluated on trigger tools (shell/write/edit/subagent) and switched when a better fit is found. Switches apply from the NEXT request, not mid-turn. Explicit @agent mentions and decisions.switch_model/switch_agent tools override routing.",
  "This is intentional. If routing seems wrong, use /decide or the switch tools to override.",
  "Archetype classification, model picks and agent switches are recorded in the ledger. Failures are flagged as audit:routing-failure.",
].join(" ");

/**
 * Check whether the routing info has been written for a session.
 * @param {object} storage
 * @param {string} sessionID
 * @returns {Promise<boolean>}
 */
export async function alreadyWritten(storage, sessionID) {
  const val = await storage.get(`${ROUTING_INFO_KEY_PREFIX}${sessionID}`);
  return !!val;
}

/**
 * Mark the routing info as written for a session.
 * @param {object} storage
 * @param {string} sessionID
 */
export async function markWritten(storage, sessionID) {
  await storage.set(`${ROUTING_INFO_KEY_PREFIX}${sessionID}`, "1");
}

/**
 * Get the routing info text.
 * @returns {string}
 */
export function routingInfoValue() {
  return ROUTING_INFO_VALUE;
}

/**
 * Get the instructions entry key.
 * @returns {string}
 */
export function instructionsKey() {
  return INSTRUCTIONS_KEY;
}

/**
 * Write the routing info instructions entry if not already written.
 * Returns a summary of what happened.
 *
 * @param {object} params
 * @param {object} params.ctx - OpenCode plugin context (storage, session.instructions.entry.put)
 * @param {string} params.sessionID
 * @returns {Promise<{written: boolean, reason?: string}>}
 */
export async function writeRoutingInfo({ ctx, sessionID }) {
  if (!sessionID) return { written: false, reason: "no-sessionID" };

  if (await alreadyWritten(ctx.storage, sessionID)) {
    return { written: false, reason: "already-written" };
  }

  try {
    await ctx.session.instructions.entry.put({
      sessionID,
      key: INSTRUCTIONS_KEY,
      value: ROUTING_INFO_VALUE,
    });
    await markWritten(ctx.storage, sessionID);
    return { written: true };
  } catch {
    return { written: false, reason: "put-failed" };
  }
}
