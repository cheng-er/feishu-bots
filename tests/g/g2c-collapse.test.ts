import assert from "node:assert/strict";
import test from "node:test";
import { messages } from "../../server/i18n.ts";
import { desiredView, renderStatusCard } from "../../server/core/status-card.ts";
import { newStreamMemory, statusOpFor } from "../../server/core/stream-card.ts";
import { PluginStateSchema, type Binding, type Job } from "../../shared/state.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const binding: Binding = { chatId: "oc_g2c", ownerOpenId: "ou_owner", agentId: "agent-g2c", boundAt: NOW };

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

const sentReply = {
  text: "formal answer",
  state: "sent" as const,
  attempts: 1,
  cardsSent: 1,
  nextAt: NOW,
  code: null,
  messageId: "om_reply",
  outcome: "reply" as const,
};

const failedReply = { ...sentReply, state: "failed" as const, cardsSent: 0, messageId: null, code: "FEISHU_99991672" };
const entityCard = {
  messageId: "om_card",
  shown: { kind: "done" as const, endedAt: NOW },
  attempts: 0,
  nextAt: NOW,
  closed: true,
  cardId: "card_1",
};

test("G2c-05 an old archive loads without the optional collapse marker", () => {
  const oldState = PluginStateSchema.parse({ version: 1, bindings: [binding], seen: [], jobs: [job()] });
  assert.equal(oldState.jobs[0].previewCollapsed, undefined);

  const newState = PluginStateSchema.parse({
    version: 1, bindings: [binding], seen: [],
    jobs: [job({ reply: sentReply, card: entityCard, previewCollapsed: true })],
  });
  assert.equal(newState.jobs[0].previewCollapsed, true);
});

test("G2c-01 a sent normal reply is a done view and a bodyless last update", () => {
  const saved = job({ reply: sentReply, card: { ...entityCard, shown: { kind: "writing", endedAt: null }, closed: false } });
  assert.deepEqual(desiredView(saved, { ahead: false, progress: null, now: NOW }), { kind: "done", endedAt: NOW });
  const memory = { ...newStreamMemory(false), mode: "off" as const, hasBody: true, body: "preview text" };
  assert.deepEqual(statusOpFor(memory, { kind: "done", endedAt: NOW }, en), { kind: "put", body: null });
});

test("G2c-02 a failed final reply keeps the preview body", () => {
  const memory = { ...newStreamMemory(false), mode: "off" as const, hasBody: true, body: "partial preview" };
  assert.deepEqual(statusOpFor(memory, { kind: "failed", endedAt: NOW }, en, true), { kind: "put", body: "partial preview" });
  assert.deepEqual(statusOpFor(memory, { kind: "failed", endedAt: NOW }, en, false), { kind: "put", body: null });

  const failed = job({ reply: failedReply, card: { ...entityCard, shown: { kind: "failed", endedAt: NOW } } });
  assert.deepEqual(desiredView(failed, { ahead: false, progress: null, now: NOW }), { kind: "failed", endedAt: NOW });
  const card = renderStatusCard({ kind: "failed", endedAt: NOW }, { texts: en, entity: true, body: "partial preview", keepBody: true });
  assert.ok(JSON.stringify(card).includes("partial preview"));
  assert.ok(!JSON.stringify(renderStatusCard({ kind: "failed", endedAt: NOW },
    { texts: en, entity: true, body: "partial preview" })).includes("partial preview"));
});

test("G2c-03 a stopped job still shows the stopped card with its preview", () => {
  const stopped = job({ stoppedAt: NOW });
  assert.deepEqual(desiredView(stopped, { ahead: false, progress: null, now: NOW }), { kind: "cancelled", endedAt: NOW });
  const card = renderStatusCard({ kind: "cancelled", endedAt: NOW }, { texts: en, entity: true, body: "partial preview" });
  assert.ok(JSON.stringify(card).includes("partial preview"));
});

test("G2c-04 a normal done card never re-adds the preview body", () => {
  const card = renderStatusCard({ kind: "done", endedAt: NOW }, { texts: en, entity: true, body: "partial preview" });
  assert.ok(!JSON.stringify(card).includes("partial preview"));
});

test("G2c-06 the collapse uses the existing replied and stopped labels in both locales", () => {
  assert.equal(messages("zh-CN").cardDone, "已回复");
  assert.equal(messages("en").cardDone, "Replied");
  assert.equal(zhCN.cardDone, "已回复");
  assert.equal(en.cardDone, "Replied");
  assert.equal(messages("zh-CN").cardCancelled, "已停止");
  assert.equal(messages("en").cardCancelled, "Stopped");
});
