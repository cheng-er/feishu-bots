import assert from "node:assert/strict";
import test from "node:test";
import { decideStop, stopCandidates } from "../../server/commands/stop.ts";
import { readGroupStatusLocal } from "../../server/commands/status.ts";
import { shouldCollapsePreview } from "../../server/core/status-card.ts";
import { PluginStateSchema, type Binding, type Job } from "../../shared/state.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const binding: Binding = { chatId: "oc_rework", ownerOpenId: "ou_owner", agentId: "agent-rework", boundAt: NOW };

function job(patch: Partial<Job> = {}): Job {
  return {
    id: "m_job",
    chatId: binding.chatId,
    agentId: binding.agentId,
    text: "please work",
    createdAt: NOW,
    dispatch: "sent",
    after: { epoch: "e", seq: 1 },
    reply: null,
    card: null,
    ...patch,
  };
}

const pendingReply = {
  text: "partial",
  state: "pending" as const,
  attempts: 1,
  cardsSent: 0,
  nextAt: NOW,
  code: null,
  messageId: null,
  outcome: "reply" as const,
};

const sentReply = { ...pendingReply, state: "sent" as const, attempts: 1, cardsSent: 1, messageId: "om_reply" };

test("R6 stopped jobs are terminal and no longer count as started activity", () => {
  const stopped = job({ id: "m_stopped", stoppedAt: NOW, reply: pendingReply });
  const decision = decideStop(binding, [stopped], { archived: false, busy: false, activeTurnId: null },
    new Map([["m_stopped", "turn-1"]]));
  assert.deepEqual(decision, { kind: "result", result: "stopIdle" });
});

test("R6 group status excludes stopped jobs from sending, pending and active", () => {
  const state = PluginStateSchema.parse({
    version: 1, bindings: [binding], seen: [], jobs: [
      job({ id: "m_stopped_pending", stoppedAt: NOW, reply: pendingReply }),
      job({ id: "m_stopped_plain", stoppedAt: NOW }),
      job({ id: "m_delivered", reply: sentReply }),
    ],
  });
  const local = readGroupStatusLocal(state, binding.chatId);
  assert.equal(local.sending, 0);
  assert.equal(local.pending, 0);
  assert.equal(local.activeStartedAt, null);
  assert.notDeepEqual(local.lastReply, { kind: "never" }, "a delivered reply remains delivery evidence");
});

test("R3b a stopped and replied job must not enter the collapse branch", () => {
  const combined = job({
    stoppedAt: NOW,
    reply: sentReply,
    card: { messageId: "om_card", shown: { kind: "done", endedAt: NOW }, attempts: 0, nextAt: NOW, closed: true, cardId: "card_1" },
  });
  assert.equal(shouldCollapsePreview(combined), false);
});

test("R4/R4b collapse state is persisted as a bounded operation", () => {
  const parsed = PluginStateSchema.parse({
    version: 1, bindings: [binding], seen: [],
    jobs: [job({ reply: sentReply, previewCollapseState: "attempting" })],
  });
  assert.equal(parsed.jobs[0].previewCollapseState, "attempting");
});
