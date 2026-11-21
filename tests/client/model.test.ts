import assert from "node:assert/strict";
import test from "node:test";
import { agentOptions, agentName, canPair, countdown, credentialInput, errorKey, newestFirst, secondsLeft, shortId, states } from "../../client/model.ts";
import { createReader } from "../../client/refresh.ts";
import { errorCodes } from "../../shared/errors.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";

test("F2-B-3-B8-B9-closed-status-and-errors-localized", () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zhCN).sort());
  assert.deepEqual(Object.keys(states), ["running", "starting", "not_configured", "stopped", "error"]);
  for (const [key] of Object.values(states)) assert.ok(en[key] && zhCN[key]);
  for (const code of errorCodes) assert.ok(en[errorKey(code)] && zhCN[errorKey(code)]);
  assert.equal(states.error[1], "statusDanger");
});
test("F2-B-3-B9-credentials-omit-only-for-saved-id", () => {
  assert.deepEqual(credentialInput("cli_123", "", "cli_123"), { appId: "cli_123" });
  assert.equal(credentialInput("cli_new", "", "cli_123"), null);
  assert.equal(credentialInput("invalid", "sample"), null);
  assert.equal(credentialInput("cli_123", "has space"), null);
  assert.deepEqual(credentialInput("cli_new", "sample"), { appId: "cli_new", appSecret: "sample" });
});
test("F2-B-4-B9-countdown-minute-zero-and-regenerate", () => {
  const expiry = new Date(61000).toISOString();
  const remaining = (now: number) => secondsLeft(expiry, now);
  assert.deepEqual([0, 999, 1000, 2000, 60999, 61000, 90000].map(now => countdown(remaining(now))), ["1:01", "1:01", "1:00", "0:59", "0:01", "0:00", "0:00"]);
  assert.equal(canPair("agent", false, remaining(60999)), false);
  assert.equal(canPair("agent", false, remaining(61000)), true);
  assert.equal(canPair("", false, 0), false);
  assert.equal(canPair("agent", true, 0), false);
  assert.equal(canPair("agent", false, secondsLeft(new Date(661000).toISOString(), 61000)), false);
});
test("F2-B-4-agents-list-labels-preserve-server-order", () => {
  const rows = ["z", "a", "n"].map((agentId, index) => ({agentId, title: index < 2 ? "Agent" : null, cwd: index ? "/alpha/" : "C:\\omega"}));
  assert.deepEqual(agentOptions(rows).map(option => option.title), ["Agent · omega", "Agent · alpha", "n"]);
});
test("F2-B-5-B9-binding-order-id-and-agent-labels", () => {
  const rows = [{ boundAt: "2026-01-01T00:00:00Z" }, { boundAt: "2026-01-02T00:00:00Z" }];
  assert.deepEqual(newestFirst(rows), [rows[1], rows[0]]);
  assert.equal(shortId("oc_1234567890abcd"), "oc_1234…abcd");
  assert.equal(agentName("short", "  "), "short"); assert.equal(agentName("id", " Build "), "Build");
});
test("F2-B-7-retains-success-on-failure-ignores-stale-and-unmounted-reads", async () => {
  type Result = { ok: true; id: number } | { ok: false; code: "STOPPED" };
  const pending: { resolve(value: Result): void; reject(reason: unknown): void }[] = [];
  let last = 0; const errors: string[] = [];
  const reader = createReader(() => new Promise<Result>((resolve, reject) => pending.push({ resolve, reject })), result => {
    if (result.ok) last = result.id; else errors.push(result.code);
  });
  const old = reader.refresh(); reader.invalidate(); const fresh = reader.refresh(); pending[1].resolve({ ok: true, id: 2 }); await fresh;
  pending[0].resolve({ ok: true, id: 1 }); await old;
  const failed = reader.refresh(); pending[2].resolve({ ok: false, code: "STOPPED" }); await failed;
  const thrown = reader.refresh(); pending[3].reject(new Error("private upstream detail")); await thrown;
  const late = reader.refresh(); reader.invalidate(); pending[4].resolve({ ok: true, id: 3 }); await late;
  assert.equal(last, 2); assert.deepEqual(errors, ["STOPPED", "PASEO_UNAVAILABLE"]);
});
