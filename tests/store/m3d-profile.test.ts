import { test } from "node:test";
import assert from "node:assert/strict";
const api = await import("../../server/paseo/provision-agent.ts").catch(() => ({})) as Record<string, any>;

test("M3d-03 profile mapping preserves provider model mode thinking and options for two tiers", () => {
  assert.equal(typeof api.mapProfile, "function");
  const low = { provider: "codex", model: "model", modeId: "auto", thinkingOptionId: "low", options: { fast: true } };
  const high = { ...low, thinkingOptionId: "high", options: { fast: false } };
  assert.deepEqual(api.mapProfile(low), { provider: "codex/model", modeId: "auto", thinkingOptionId: "low", options: { fast: true } });
  assert.deepEqual(api.mapProfile(high), { provider: "codex/model", modeId: "auto", thinkingOptionId: "high", options: { fast: false } });
  assert.deepEqual(api.mapProfile({ provider: "codex", featureValues: { old: 1 }, options: { fresh: 2 } }), { provider: "codex", options: { old: 1, fresh: 2 } });
  assert.throws(() => api.mapProfile({ provider: "", model: "x" }));
  assert.throws(() => api.mapProfile({ provider: "codex", unexpected: true }));
});

test("M3d-04 profile fingerprint is stable and detects changed configuration", () => {
  assert.equal(typeof api.profileFingerprint, "function");
  assert.equal(api.profileFingerprint({ provider: "codex", options: { a: 1, b: 2 } }), api.profileFingerprint({ options: { b: 2, a: 1 }, provider: "codex" }));
  assert.notEqual(api.profileFingerprint({ provider: "codex", modeId: "a" }), api.profileFingerprint({ provider: "codex", modeId: "b" }));
});
