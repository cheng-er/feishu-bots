import assert from "node:assert/strict";
import test from "node:test";
import { judgeStopCardAction, renderStatusCard } from "../../server/core/status-card.ts";
import type { CardAction } from "../../server/core/types.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import type { Job, PluginState } from "../../shared/state.ts";

const NOW = "2026-11-28T04:34:00.000Z";

function baseJob(overrides: Partial<Job> = {}): Job {
  return {
    id: "job_1",
    chatId: "oc_chat",
    agentId: "agent_1",
    ownerOpenId: "ou_owner",
    text: "hello",
    createdAt: NOW,
    dispatch: "sent",
    after: { epoch: "e", seq: 1 },
    reply: null,
    card: {
      messageId: "om_card_1",
      shown: { kind: "writing", endedAt: null },
      attempts: 0,
      nextAt: NOW,
      closed: false,
      cardId: null,
    },
    ...overrides,
  };
}

function baseState(overrides: Partial<PluginState> = {}): PluginState {
  return {
    version: 1,
    seen: [],
    bindings: [{ chatId: "oc_chat", agentId: "agent_1", ownerOpenId: "ou_owner", boundAt: "2026-11-28T04:00:00.000Z" }],
    jobs: [baseJob()],
    pairings: [],
    approvals: [],
    groupCreations: [],
    ...overrides,
  };
}

function actionOf(overrides: Partial<CardAction> = {}): CardAction {
  return {
    operatorOpenId: "ou_owner",
    chatId: "oc_chat",
    messageId: "om_card_1",
    value: { action: "stop_job", jobId: "job_1" },
    ...overrides,
  };
}

test("P025-S-A01-02 renderStatusCard with and without jobId preserves backward compatibility and button placement", () => {
  const withoutId = renderStatusCard({ kind: "thinking", endedAt: null }, { texts: en });
  assert.ok(!JSON.stringify(withoutId).includes("stop_job"));

  const emptyId = renderStatusCard({ kind: "thinking", endedAt: null }, { texts: en, jobId: "" });
  assert.deepEqual(emptyId, withoutId);

  const withSpinner = renderStatusCard({ kind: "thinking", endedAt: null }, { texts: zhCN, spinnerKey: "img_s", jobId: "j1" }) as {
    body: { elements: Array<{ tag: string; horizontal_spacing: string; columns: Array<{ width: string; elements: Array<{ tag: string }> }> }> };
  };
  assert.equal(withSpinner.body.elements[0].tag, "column_set");
  assert.equal(withSpinner.body.elements[0].horizontal_spacing, "8px");
  assert.deepEqual(withSpinner.body.elements[0].columns.map(c => c.width), ["weighted", "auto"]);
  assert.deepEqual(withSpinner.body.elements[0].columns[0].elements.map(e => e.tag), ["img", "markdown"]);
  assert.deepEqual(withSpinner.body.elements[0].columns[1].elements.map(e => e.tag), ["button"]);

  // Queued never renders spinner even if spinnerKey is passed, but still renders the Stop button.
  const queued = renderStatusCard({ kind: "queued", endedAt: null }, { texts: zhCN, spinnerKey: "img_s", jobId: "j2" }) as {
    body: { elements: Array<{ tag: string; columns: Array<{ width: string; elements: Array<{ tag: string }> }> }> };
  };
  assert.deepEqual(queued.body.elements[0].columns.map(c => c.width), ["weighted", "auto"]);
  assert.deepEqual(queued.body.elements[0].columns.map(c => c.elements[0].tag), ["markdown", "button"]);

  // Terminal cards never render a Stop button even when jobId is provided.
  for (const kind of ["done", "stopped", "cancelled", "failed"] as const) {
    const card = renderStatusCard({ kind, endedAt: NOW }, { texts: en, timeZone: "Asia/Shanghai", jobId: "j3" });
    assert.ok(!JSON.stringify(card).includes('"tag":"button"'), kind + " must have no button");
  }
});

test("P025-S-A03-02 judgeStopCardAction covers ignore, forbidden, ended, accept, and non-mutation", () => {
  const state = baseState();
  const snapshot = structuredClone(state);

  // Unrelated payloads are ignored so approval and extension handlers can process them.
  assert.deepEqual(judgeStopCardAction(state, actionOf({ value: null })), { kind: "ignore" });
  assert.deepEqual(judgeStopCardAction(state, actionOf({ value: { fb: 1, a: "ap1", n: "n", c: "allow" } })), { kind: "ignore" });
  assert.deepEqual(judgeStopCardAction(state, actionOf({ value: { action: "other", jobId: "job_1" } })), { kind: "ignore" });

  // Malformed or unknown jobId, mismatched chatId/messageId -> ended.
  assert.deepEqual(judgeStopCardAction(state, actionOf({ value: { action: "stop_job", jobId: "" } })), { kind: "ended" });
  assert.deepEqual(judgeStopCardAction(state, actionOf({ value: { action: "stop_job", jobId: "missing" } })), { kind: "ended" });
  assert.deepEqual(judgeStopCardAction(state, actionOf({ chatId: "oc_other" })), { kind: "ended" });
  assert.deepEqual(judgeStopCardAction(state, actionOf({ messageId: "om_other" })), { kind: "ended" });

  // Non-owner -> forbidden (both when bound and when chat unbound with known job owner).
  assert.deepEqual(judgeStopCardAction(state, actionOf({ operatorOpenId: "ou_intruder" })), { kind: "forbidden" });
  assert.deepEqual(judgeStopCardAction(baseState({ bindings: [] }), actionOf({ operatorOpenId: "ou_intruder" })), { kind: "forbidden" });
  assert.deepEqual(judgeStopCardAction(baseState({ bindings: [] }), actionOf()), { kind: "ended" });

  // Rebound to a different agent -> ended.
  assert.deepEqual(
    judgeStopCardAction(
      baseState({ bindings: [{ chatId: "oc_chat", agentId: "agent_other", ownerOpenId: "ou_owner", boundAt: NOW }] }),
      actionOf(),
    ),
    { kind: "ended" },
  );

  // Terminal jobs -> ended.
  const terminalCases: Partial<Job>[] = [
    { stoppedAt: NOW },
    { supersededBy: { id: "job_2", at: NOW } },
    { turnEnded: "canceled" },
    { dispatch: "failed" },
    { reply: { text: "ok", outcome: "reply", state: "sent", attempts: 1, nextAt: NOW, cardsSent: 1, messageId: "om_r" } },
    { reply: { text: "err", outcome: "error", state: "failed", attempts: 1, nextAt: NOW, cardsSent: 0, messageId: null } },
    { card: { messageId: "om_card_1", shown: { kind: "writing", endedAt: null }, attempts: 0, nextAt: NOW, closed: true, cardId: null } },
    { card: { messageId: "om_card_1", shown: { kind: "done", endedAt: NOW }, attempts: 0, nextAt: NOW, closed: false, cardId: null } },
  ];
  for (const patch of terminalCases) {
    assert.deepEqual(judgeStopCardAction(baseState({ jobs: [baseJob(patch)] }), actionOf()), { kind: "ended" });
  }

  // Active job (including pending reply delivery or queued dispatch) -> accept.
  const ok = judgeStopCardAction(state, actionOf());
  assert.equal(ok.kind, "accept");
  if (ok.kind === "accept") {
    assert.equal(ok.job.id, "job_1");
    assert.equal(ok.binding.ownerOpenId, "ou_owner");
  }
  const queuedOk = judgeStopCardAction(
    baseState({ jobs: [baseJob({ dispatch: "pending", after: null })] }),
    actionOf(),
  );
  assert.equal(queuedOk.kind, "accept");

  // Input state must never be mutated.
  assert.deepEqual(state, snapshot);
});
