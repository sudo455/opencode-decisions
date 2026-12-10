// Loop guard: detect a model repeating the same tool call with no progress.
// Pure functions only; the plugin owns storage, instruction entries and
// ledger writes. Repetition that advances state is allowed:
// - a retry after a failed call (up to maxRetries),
// - re-running tests/lint after an edit (the run is broken by the edit),
// - any repeat whose output changed.
// A loop is a trailing run of near-identical calls with the same outcome and
// the same output, an alternation A,B,A,B, or a compress storm.

import crypto from "node:crypto";

const VOLATILE_KEYS = /^(timestamp|time|at|now|requestid|request_id|nonce)$/i;

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (VOLATILE_KEYS.test(key)) continue;
      out[key] = stableValue(value[key]);
    }
    return out;
  }
  return value;
}

export function normalizeToolArgs(args) {
  if (args === undefined || args === null) return "";
  if (typeof args !== "object") return String(args);
  try {
    return JSON.stringify(stableValue(args));
  } catch {
    return String(args);
  }
}

export function fingerprint(tool, args) {
  const text = normalizeToolArgs(args);
  const hash = crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
  return `${tool || "?"}:${hash}`;
}

export function tokenize(text) {
  return String(text || "")
    .toLowerCase()
    .split(/[^a-z0-9._/-]+/)
    .filter((token) => token.length > 1);
}

export function similarity(a, b) {
  const left = new Set(tokenize(a));
  const right = new Set(tokenize(b));
  if (left.size === 0 && right.size === 0) return 1;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  const union = left.size + right.size - shared;
  return union === 0 ? 1 : shared / union;
}

function sameCall(entry, other, threshold) {
  return (
    entry &&
    other &&
    entry.tool === other.tool &&
    similarity(entry.text, other.text) >= threshold
  );
}

export function recordCall(history, call, { window = 12 } = {}) {
  const list = Array.isArray(history) ? history.slice() : [];
  const entry = {
    tool: call.tool,
    fingerprint: call.fingerprint,
    text: call.text ?? "",
    outcome: undefined,
    outputHash: undefined,
  };
  list.push(entry);
  while (list.length > window) list.shift();
  return list;
}

export function attachOutcome(history, { fingerprint: fp, outcome, outputHash }) {
  const list = Array.isArray(history) ? history.map((entry) => ({ ...entry })) : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i].fingerprint === fp && list[i].outcome === undefined) {
      list[i].outcome = outcome ?? "ok";
      list[i].outputHash = outputHash;
      break;
    }
  }
  return list;
}

export function outputHash(output) {
  const text =
    typeof output === "string" ? output : normalizeToolArgs(output ?? "");
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
}

// Trailing run of near-identical calls (same tool, similar args, same outcome,
// same output). Any different call in between resets the run, so a repeat after
// an edit or a changed result is not a loop.
function trailingRun(history, threshold) {
  const done = history.filter((entry) => entry.outcome !== undefined);
  if (done.length === 0) return null;
  const last = done[done.length - 1];
  let count = 1;
  for (let i = done.length - 2; i >= 0; i -= 1) {
    const entry = done[i];
    if (
      !sameCall(entry, last, threshold) ||
      entry.outcome !== last.outcome ||
      (entry.outputHash ?? "") !== (last.outputHash ?? "")
    ) {
      break;
    }
    count += 1;
  }
  return { last, count };
}

function alternatingRun(history, threshold) {
  const done = history.filter((entry) => entry.outcome !== undefined);
  if (done.length < 4) return null;
  const tail = done.slice(-4);
  const [a, b, c, d] = tail;
  const ab =
    sameCall(a, c, threshold) &&
    sameCall(b, d, threshold) &&
    !sameCall(a, b, threshold);
  return ab ? { pair: [a, b] } : null;
}

export function detectLoop(
  history,
  { threshold = 3, compressThreshold = 2, maxRetries = 3, similarity: sim = 0.8 } = {},
) {
  const list = Array.isArray(history) ? history : [];

  // compress storm: repeated context compression in one stretch
  const compressRun = list.filter((entry) => entry.tool === "compress").length;
  if (compressRun >= compressThreshold + 1) {
    return { looped: true, kind: "compress", tool: "compress", count: compressRun };
  }

  const run = trailingRun(list, sim);
  if (run && run.last?.outcome === "error" && run.count >= maxRetries) {
    return {
      looped: true,
      kind: "retry",
      tool: run.last.tool,
      fingerprint: run.last.fingerprint,
      count: run.count,
    };
  }
  if (run && run.last?.outcome !== "error" && run.count >= threshold) {
    return {
      looped: true,
      kind: "repeat",
      tool: run.last.tool,
      fingerprint: run.last.fingerprint,
      count: run.count,
    };
  }

  const alternate = alternatingRun(list, sim);
  if (alternate) {
    return {
      looped: true,
      kind: "alternate",
      tool: alternate.pair[0].tool,
      count: 2,
    };
  }

  return { looped: false };
}

export function loopWarning(result) {
  if (!result?.looped) return null;
  if (result.kind === "compress") {
    return "Loop guard: context compression repeated with no new user input. Stop compressing and continue the task.";
  }
  if (result.kind === "retry") {
    return `Loop guard: ${result.tool} failed ${result.count} times with the same arguments. Change approach instead of retrying.`;
  }
  if (result.kind === "alternate") {
    return `Loop guard: alternating between ${result.tool} and another call with no progress. Stop and reassess.`;
  }
  return `Loop guard: ${result.tool} repeated ${result.count} times with the same result. Stop, reassess, or switch approach.`;
}
