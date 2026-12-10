import test from "node:test";
import assert from "node:assert/strict";
import { makeStorage } from "./helpers.js";
import {
  alreadyWritten,
  markWritten,
  routingInfoValue,
  instructionsKey,
  writeRoutingInfo,
} from "../plugins/opencode-decisions/lib/routing-info.js";

test("alreadyWritten returns false for missing key, true after markWritten", async () => {
  const storage = makeStorage();
  assert.equal(await alreadyWritten(storage, "s1"), false);
  await markWritten(storage, "s1");
  assert.equal(await alreadyWritten(storage, "s1"), true);
});

test("routingInfoValue contains the expected key phrases", () => {
  const text = routingInfoValue();
  assert.ok(text.includes("automated model/agent routing"));
  assert.ok(text.includes("14 archetypes"));
  assert.ok(text.includes("NEXT request"));
  assert.ok(text.includes("audit:routing-failure"));
});

test("routingInfoValue names all agents and explains autonomous, role-based switching", () => {
  const text = routingInfoValue();
  for (const id of [
    "build",
    "plan",
    "researcher",
    "code-reviewer",
    "security-auditor",
    "qa-verifier",
    "documentation-reviewer",
  ]) {
    assert.ok(text.includes(id), `missing agent ${id}`);
  }
  assert.ok(text.includes("autonomous"));
  assert.ok(text.includes("READ-ONLY"));
  assert.ok(text.includes("switch back to build"));
});

test("v2 storage key repaints sessions marked by the v1 key", async () => {
  const storage = makeStorage();
  await storage.set("routing-info-written/s1", "1"); // v1 marker
  assert.equal(await alreadyWritten(storage, "s1"), false);
  await markWritten(storage, "s1");
  assert.equal(await alreadyWritten(storage, "s1"), true);
});

test("instructionsKey returns the correct key", () => {
  assert.equal(instructionsKey(), "opencode-decisions-routing-info");
});

test("writeRoutingInfo writes on first call, skips on second", async () => {
  const storage = makeStorage();
  const puts = [];
  const ctx = {
    storage,
    session: {
      instructions: {
        entry: {
          put: async (input) => {
            puts.push(input);
          },
        },
      },
    },
  };

  const r1 = await writeRoutingInfo({ ctx, sessionID: "s1" });
  const r2 = await writeRoutingInfo({ ctx, sessionID: "s1" });

  assert.equal(r1.written, true);
  assert.equal(r2.written, false);
  assert.equal(r2.reason, "already-written");
  assert.equal(puts.length, 1);
  assert.equal(puts[0].sessionID, "s1");
  assert.equal(puts[0].key, "opencode-decisions-routing-info");
  assert.equal(puts[0].value, routingInfoValue());
  assert.equal(await alreadyWritten(storage, "s1"), true);
});

test("writeRoutingInfo handles missing sessionID gracefully", async () => {
  const storage = makeStorage();
  const ctx = {
    storage,
    session: { instructions: { entry: { put: async () => {} } } },
  };

  const result = await writeRoutingInfo({ ctx, sessionID: undefined });

  assert.equal(result.written, false);
  assert.equal(result.reason, "no-sessionID");
});

test("writeRoutingInfo handles put failure gracefully", async () => {
  const storage = makeStorage();
  const ctx = {
    storage,
    session: {
      instructions: {
        entry: {
          put: async () => {
            throw new Error("put failed");
          },
        },
      },
    },
  };

  const result = await writeRoutingInfo({ ctx, sessionID: "s2" });

  assert.equal(result.written, false);
  assert.equal(result.reason, "put-failed");
  assert.equal(await alreadyWritten(storage, "s2"), false);
});

test("writeRoutingInfo writes different sessions independently", async () => {
  const storage = makeStorage();
  const puts = [];
  const ctx = {
    storage,
    session: {
      instructions: {
        entry: {
          put: async (input) => {
            puts.push(input);
          },
        },
      },
    },
  };

  await writeRoutingInfo({ ctx, sessionID: "s1" });
  await writeRoutingInfo({ ctx, sessionID: "s2" });
  await writeRoutingInfo({ ctx, sessionID: "s1" }); // duplicate, should skip

  assert.equal(puts.length, 2);
  assert.equal(puts[0].sessionID, "s1");
  assert.equal(puts[1].sessionID, "s2");
  assert.equal(await alreadyWritten(storage, "s1"), true);
  assert.equal(await alreadyWritten(storage, "s2"), true);
});
