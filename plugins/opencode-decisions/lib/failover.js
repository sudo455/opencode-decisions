// Pure provider-failure failover policy.
//
// When a model request fails for PROVIDER reasons (connection refused,
// timeout, rate limit, 5xx, queue limits, model unavailable), retrying the
// same provider/model account usually just loops — the user sees
// "Retrying in 7s · attempt 10 · ECONNREFUSED". The retry hook in index.js
// uses classifyProviderFailure() to decide whether to stop retrying and
// switch models instead, and the suspect helpers to remember recently
// failed provider/model pairs for a TTL so the router does not immediately
// re-pick a dead endpoint. No side effects; unit-testable without a ctx.

const PROVIDER_PATTERNS = [
  /econnrefused/i,
  /econnreset/i,
  /etimedout/i,
  /fetch failed/i,
  /socket hang up/i,
  /queue max_wait/i,
  /rate[\s_-]?limit/i,
  /overloaded/i,
  /too many requests/i,
  /service unavailable/i,
  /bad gateway/i,
  /gateway timeout/i,
  /temporarily unavailable/i,
  /model (is )?unavailable/i,
  /provider (internal|error|unavailable)/i,
  /internal server error/i,
  /request timeout/i,
  /has been disposed/i,
  /plugin disposed/i,
  // Verified live 2026-12-10 in opencode.log (all previously fell through
  // unclassified and the turn died with no failover):
  // "Quota protection: All 1 account(s) are over 90% usage for gemini..."
  /quota protection/i,
  /account\(s\) are over/i,
  // Generic AI.Error wrapper: "AI.Error: Provider returned error"
  /provider returned error/i,
  // Upstream endpoint wrong/missing on this provider:
  // "[not_found_error] The requested resource was not found: /v4/ai/chat/completions"
  /not_found_error/i,
  /requested resource was not found/i,
  /upstream request failed/i,
];

const PROVIDER_TYPES = new Set([
  "rate_limit",
  "rate-limit",
  "ratelimit",
  "overloaded",
  "provider",
  "provider_internal",
  "providerinternal",
  "timeout",
  "unavailable",
  "server_error",
  "api_error",
]);

// Failures a model switch cannot fix: the request itself is wrong or the
// user cancelled. These keep the normal retry policy (compaction handles
// context overflow separately).
const NON_PROVIDER_PATTERNS = [
  /context (length|window|overflow)/i,
  /too many tokens/i,
  /maximum context/i,
  /max_tokens/i,
  /cancelled|canceled|aborted/i,
  /invalid (request|argument)/i,
];

/**
 * Classify a provider failure event error.
 * @param {{type?: string, message?: string, status?: number, code?: string}|undefined} error
 * @returns {{providerFailure: boolean, reason: string}}
 */
export function classifyProviderFailure(error) {
  if (!error || typeof error !== "object") {
    return { providerFailure: false, reason: "no-error" };
  }
  const haystacks = [error.type, error.message, error.code]
    .filter((value) => typeof value === "string" && value)
    .join(" ");
  const nonProvider = NON_PROVIDER_PATTERNS.some((pattern) => pattern.test(haystacks));
  if (nonProvider) return { providerFailure: false, reason: "non-provider" };

  const status = Number(error.status);
  if (Number.isFinite(status)) {
    if (status === 408 || status === 425 || status === 429 || status >= 500) {
      return { providerFailure: true, reason: `status-${status}` };
    }
    if (status === 401 || status === 403 || status === 404) {
      // Dead credentials / missing model on this provider: retrying the
      // same account will not help, another provider may work.
      return { providerFailure: true, reason: `status-${status}` };
    }
    if (status >= 400 && status < 500) {
      return { providerFailure: false, reason: `status-${status}` };
    }
  }

  const typeKey = typeof error.type === "string" ? error.type.toLowerCase() : "";
  // Any provider.* / provider_* type (provider.unknown, provider.internal,
  // provider.not_found, ...) is a dead-end on this provider: retrying the
  // same account/model will not fix it, switching might. Verified live
  // 2026-12-10: "Antigravity plugin has been disposed" arrives as
  // type provider.unknown and previously fell through unclassified.
  if (typeKey.startsWith("provider")) {
    return { providerFailure: true, reason: `type-${typeKey}` };
  }
  if (PROVIDER_TYPES.has(typeKey)) {
    return { providerFailure: true, reason: `type-${typeKey}` };
  }
  for (const pattern of PROVIDER_PATTERNS) {
    if (pattern.test(haystacks)) {
      return { providerFailure: true, reason: "pattern" };
    }
  }
  return { providerFailure: false, reason: "unclassified" };
}

/**
 * Drop suspects whose TTL has expired.
 * @param {object} suspects - { "provider/model": expiresAtMs }
 * @param {number} now
 * @returns {object} new map with only live suspects
 */
export function pruneSuspects(suspects, now = Date.now()) {
  const next = {};
  for (const [fullId, expiresAt] of Object.entries(suspects || {})) {
    if (typeof expiresAt === "number" && expiresAt > now) next[fullId] = expiresAt;
  }
  return next;
}

/**
 * Return a new suspects map with fullId marked until now+ttlMs.
 * @param {object} suspects
 * @param {string} fullId
 * @param {number} now
 * @param {number} ttlMs
 * @returns {object}
 */
export function markSuspect(suspects, fullId, now = Date.now(), ttlMs = 15 * 60 * 1000) {
  const next = pruneSuspects(suspects, now);
  if (typeof fullId === "string" && fullId && Number(ttlMs) > 0) {
    next[fullId] = now + Number(ttlMs);
  }
  return next;
}

/**
 * Active suspect model IDs (unexpired) for exclusion lists.
 * @param {object} suspects
 * @param {number} now
 * @returns {string[]}
 */
export function activeSuspects(suspects, now = Date.now()) {
  return Object.keys(pruneSuspects(suspects, now));
}

/**
 * Plan one auto-resume episode after a failover switch. The retry hook sends
 * a synthetic "continue" message so the new model resumes the task without
 * the user re-prompting; this cap stops a flapping provider from looping
 * synthetic turns forever (at most `max` resumes per `windowMs` per session).
 * @param {{count:number, windowStart:number}|undefined|null} state
 * @param {number} now
 * @param {{max?:number, windowMs?:number}} [options]
 * @returns {{allowed:boolean, next:{count:number, windowStart:number}}}
 *   `next` is the state to persist whether or not `allowed` is true.
 */
export function planResume(state, now = Date.now(), { max = 3, windowMs = 10 * 60 * 1000 } = {}) {
  const cap = Number.isFinite(Number(max)) && Number(max) > 0 ? Math.floor(Number(max)) : 0;
  const win = Number.isFinite(Number(windowMs)) && Number(windowMs) > 0 ? Number(windowMs) : 10 * 60 * 1000;
  const fresh =
    !state ||
    typeof state !== "object" ||
    !Number.isFinite(state.windowStart) ||
    now - state.windowStart >= win ||
    now < state.windowStart;
  const count = fresh
    ? 0
    : Number.isFinite(state.count) && state.count > 0
      ? Math.floor(state.count)
      : 0;
  const windowStart = fresh ? now : state.windowStart;
  if (cap === 0 || count >= cap) return { allowed: false, next: { count, windowStart } };
  return { allowed: true, next: { count: count + 1, windowStart } };
}

/**
 * Extract the full model ID from a "Model unavailable: provider/model" error
 * message (the pre-flight no-route failure, verified live 2026-12-10:
 * {type:"provider.no-route", message:"Model unavailable: lmstudio/openai/gpt-oss-20b"}).
 * @param {unknown} message
 * @returns {string|null}
 */
export function modelIDFromUnavailableMessage(message) {
  if (typeof message !== "string") return null;
  const match = message.match(/model unavailable:\s*(\S+)/i);
  return match ? match[1].replace(/[.,;]+$/, "") : null;
}

/**
 * Normalise a session.execution.failed event (or any event with that shape)
 * into the fields the failover path needs. Tolerant of missing fields: the
 * verified event shape is data:{sessionID, error} with no model field.
 * @param {object} event
 * @returns {{sessionID:string|null, error:object|null, modelID:string|null}}
 */
export function extractExecutionFailure(event) {
  const data = event && typeof event === "object" ? event.data || {} : {};
  const sessionID =
    (typeof data.sessionID === "string" && data.sessionID) ||
    (typeof event?.sessionID === "string" && event.sessionID) ||
    null;
  const error = data.error && typeof data.error === "object" ? data.error : event?.error || null;
  let modelID = null;
  const model = data.model || event?.model || null;
  if (typeof model === "string" && model) modelID = model;
  else if (model && model.providerID && model.id) modelID = `${model.providerID}/${model.id}`;
  return { sessionID, error, modelID };
}

/**
 * Dedupe guard between the retry-hook failover and the execution.failed
 * event failover for the SAME failure: a failover in one path suppresses
 * the other within `windowMs` — but only for the same failed model. A
 * different model's failure inside the window must still fail over
 * (verified live 2026-12-10: per-session dedupe suppressed a genuine
 * antigravity failover 50s after an lmstudio one and the turn died).
 * `lastFailoverAt` may be a legacy bare timestamp (suppresses any model)
 * or `{failedModelID, at}`. Missing/garbage → allow; clock skew counts
 * as recent for the same model.
 * @param {{now?:number, lastFailoverAt?:unknown, failedModelID?:string|null, windowMs?:number}} args
 * @returns {boolean}
 */
export function shouldEventFailover({ now = Date.now(), lastFailoverAt, failedModelID, windowMs = 60_000 } = {}) {
  const win =
    Number.isFinite(Number(windowMs)) && Number(windowMs) > 0 ? Number(windowMs) : 60_000;
  const at = typeof lastFailoverAt === "number" ? lastFailoverAt : lastFailoverAt?.at;
  if (!Number.isFinite(at)) return true;
  const storedModel =
    lastFailoverAt && typeof lastFailoverAt === "object" ? lastFailoverAt.failedModelID : null;
  if (storedModel && failedModelID && storedModel !== failedModelID) return true;
  if (now < at) return false;
  return now - at >= win;
}
