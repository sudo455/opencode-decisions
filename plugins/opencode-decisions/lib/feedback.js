// Feedback loop: record session outcomes in ledger.
// Pure logic extracted from the execute.after hook in index.js for testability.

const OUTCOME_KEY_PREFIX = "routing-outcome-recorded/";

/**
 * Check whether the outcome for a session has already been recorded.
 * @param {object} storage - ctx.storage
 * @param {string} sessionID
 * @returns {Promise<boolean>}
 */
export async function alreadyRecorded(storage, sessionID) {
  const val = await storage.get(`${OUTCOME_KEY_PREFIX}${sessionID}`);
  return !!val;
}

/**
 * Mark a session's outcome as recorded in storage.
 * @param {object} storage
 * @param {string} sessionID
 */
export async function markRecorded(storage, sessionID) {
  await storage.set(`${OUTCOME_KEY_PREFIX}${sessionID}`, "1");
}

/**
 * Extract the outcome from a session info response.
 * Handles both { data: { outcome } } and { outcome } shapes.
 * @param {object} sessionInfo - result of ctx.session.get
 * @returns {string|undefined}
 */
export function extractOutcome(sessionInfo) {
  return sessionInfo?.data?.outcome || sessionInfo?.outcome;
}

/**
 * Extract the final model/agent from a session info response.
 * @param {object} sessionInfo
 * @returns {{ model: any, agent: any }}
 */
export function extractFinalState(sessionInfo) {
  return {
    model: sessionInfo?.data?.model || sessionInfo?.model,
    agent: sessionInfo?.data?.agent || sessionInfo?.agent,
  };
}

/**
 * Build the routing-outcome ledger entry.
 * @param {object} params
 * @param {string} params.sessionID
 * @param {string} params.outcome
 * @param {Array} params.modelSwitches
 * @param {Array} params.agentSwitches
 * @param {any} params.finalModel
 * @param {any} params.finalAgent
 * @returns {object}
 */
export function buildOutcomeEntry({
  sessionID,
  outcome,
  modelSwitches,
  agentSwitches,
  finalModel,
  finalAgent,
}) {
  return {
    kind: "routing-outcome",
    sessionID,
    outcome,
    modelSwitches: modelSwitches?.length || 0,
    agentSwitches: agentSwitches?.length || 0,
    finalModel,
    finalAgent,
    at: new Date().toISOString(),
  };
}

/**
 * Determine whether a routing-failure audit entry should be recorded.
 * @param {string} outcome
 * @param {Array} modelSwitches
 * @param {Array} agentSwitches
 * @returns {boolean}
 */
export function shouldFlagFailure(outcome, modelSwitches, agentSwitches) {
  return (
    outcome === "failed" &&
    ((modelSwitches?.length || 0) > 0 || (agentSwitches?.length || 0) > 0)
  );
}

/**
 * Build the routing-failure audit ledger entry.
 * @param {object} params
 * @returns {object}
 */
export function buildFailureEntry({
  sessionID,
  outcome,
  modelSwitches,
  agentSwitches,
}) {
  return {
    kind: "audit",
    audit: "routing-failure",
    sessionID,
    outcome,
    modelSwitches: modelSwitches?.length || 0,
    agentSwitches: agentSwitches?.length || 0,
    at: new Date().toISOString(),
  };
}

/**
 * Run the full feedback loop for a session outcome event.
 * Returns a summary of what was recorded (for testing/observability).
 *
 * @param {object} params
 * @param {object} params.ctx - OpenCode plugin context (storage, session)
 * @param {object} params.ledger - ledger with record/query methods
 * @param {object} params.event - execute.after event with sessionID
 * @returns {Promise<{recorded: boolean, outcome: string?, failure: boolean, reason?: string}>}
 */
export async function recordOutcome({ ctx, ledger, event }) {
  if (!event?.sessionID) return { recorded: false, reason: "no-sessionID" };

  if (await alreadyRecorded(ctx.storage, event.sessionID)) {
    return { recorded: false, reason: "already-recorded" };
  }

  let sessionInfo;
  try {
    sessionInfo = await ctx.session.get({ sessionID: event.sessionID });
  } catch {
    return { recorded: false, reason: "session-get-failed" };
  }

  const outcome = extractOutcome(sessionInfo);
  if (!outcome) return { recorded: false, reason: "no-outcome" };

  const modelSwitches = await ledger.query({
    kind: "model-switch",
    sessionID: event.sessionID,
    limit: 100,
  });
  const agentSwitches = await ledger.query({
    kind: "agent-switch",
    sessionID: event.sessionID,
    limit: 100,
  });

  const { model: finalModel, agent: finalAgent } = extractFinalState(sessionInfo);

  await ledger.record(
    buildOutcomeEntry({
      sessionID: event.sessionID,
      outcome,
      modelSwitches,
      agentSwitches,
      finalModel,
      finalAgent,
    }),
  );

  const failure = shouldFlagFailure(outcome, modelSwitches, agentSwitches);
  if (failure) {
    await ledger.record(
      buildFailureEntry({
        sessionID: event.sessionID,
        outcome,
        modelSwitches,
        agentSwitches,
      }),
    );
  }

  await markRecorded(ctx.storage, event.sessionID);

  return { recorded: true, outcome, failure };
}
