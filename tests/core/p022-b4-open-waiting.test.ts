// P022-B4: unit rules for re-checking a waiting progress result against the latest approval records.
import assert from "node:assert/strict";
import test from "node:test";
import { openWaiting } from "../../server/core/approval.ts";
import type { AgentProgress } from "../../server/core/types.ts";
import type { Approval } from "../../shared/state.ts";

const at = "2026-11-28T07:38:00.000Z";
const row = (requestId: string, state: Approval["state"], agentId = "agent"): Approval => ({
  id: "ap_" + requestId.padStart(21, "0"), jobId: "m1", chatId: "chat", agentId, requestId,
  kind: "tool", title: "t", body: "b", choices: [], nonce: "0".repeat(32),
  state, chosen: null, note: null, messageId: null, attempts: 0, nextAt: at, createdAt: at,
});
const waiting = (pendingIds?: string[]): AgentProgress =>
  ({ turnFound: true, phase: "tool", waiting: true, ...(pendingIds ? { pendingIds } : {}) });

test("P022-B4-U1 settled requests drop the waiting flag and keep the phase", () => {
  for (const state of ["answered", "elsewhere"] as const) {
    assert.deepEqual(openWaiting(waiting(["r1"]), [row("r1", state)], "agent"),
      { turnFound: true, phase: "tool", waiting: false, pendingIds: ["r1"] });
  }
});

test("P022-B4-U2 any request that is not settled keeps waiting", () => {
  for (const state of ["sending", "open", "answering", "failed", "dropped"] as const) {
    assert.equal(openWaiting(waiting(["r1"]), [row("r1", state)], "agent")?.waiting, true, state);
  }
  assert.equal(openWaiting(waiting(["r1", "r2"]), [row("r1", "answered")], "agent")?.waiting, true);
  assert.equal(openWaiting(waiting(["r1"]), [], "agent")?.waiting, true);
  // An unreadable pending entry is carried as "" and can never be matched as settled.
  assert.equal(openWaiting(waiting(["r1", ""]), [row("r1", "answered")], "agent")?.waiting, true);
});

test("P022-B4-U3 another agent's record does not settle this agent's request", () => {
  assert.equal(openWaiting(waiting(["r1"]), [row("r1", "answered", "other")], "agent")?.waiting, true);
});

test("P022-B4-U4 unknown request ids, non-waiting and missing progress pass through unchanged", () => {
  const unknown = waiting();
  assert.equal(openWaiting(unknown, [row("r1", "answered")], "agent"), unknown);
  const idle: AgentProgress = { turnFound: true, phase: "writing", waiting: false };
  assert.equal(openWaiting(idle, [row("r1", "answered")], "agent"), idle);
  assert.equal(openWaiting(null, [], "agent"), null);
});

test("P022-B4-U5 an empty pending list means nothing is waiting any more", () => {
  assert.equal(openWaiting(waiting([]), [], "agent")?.waiting, false);
});
