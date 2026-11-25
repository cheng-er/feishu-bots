import assert from "node:assert/strict";
import test from "node:test";
import { executeStop, stopCandidates, type StopAgent, type StopSnapshot } from "../../server/commands/stop.ts";
import { messages } from "../../server/i18n.ts";
import { badgeFor, desiredView, renderStatusCard } from "../../server/core/status-card.ts";
import { newStreamMemory, statusOpFor } from "../../server/core/stream-card.ts";
import { PluginStateSchema, type Binding, type Job } from "../../shared/state.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const binding: Binding = {
  chatId: "oc_g2b",
  ownerOpenId: "ou_owner",
  agentId: "agent-g2b",
  boundAt: "2026-01-01T00:00:00.000Z",
};

function job(patch: Partial<Job> = {}): Job {
  return {
    id: "m_job",
    chatId: binding.chatId,
    agentId: binding.agentId,
    text: "please work",
    createdAt: "2026-01-01T00:00:01.000Z",
    dispatch: "sent",
    after: { epoch: "e", seq: 1 },
    reply: null,
    card: null,
    ...patch,
  };
}

const pendingReply = {
  text: "partial answer",
  state: "pending" as const,
  attempts: 2,
  cardsSent: 0,
  nextAt: "2026-01-01T00:05:00.000Z",
  code: null,
  messageId: null,
  outcome: "reply" as const,
};

const sentReply = {
  ...pendingReply,
  state: "sent" as const,
  attempts: 1,
  cardsSent: 1,
  messageId: "om_reply",
};

class PollClock {
  private time = Date.parse("2026-01-01T00:00:00.000Z");
  now = () => new Date(this.time).toISOString();
  setTimeout = (fn: () => void, ms: number) => {
    this.time += ms;
    return setTimeout(fn, 0);
  };
  clearTimeout = (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>);
}

const busy = (turnId: string): StopSnapshot => ({ archived: false, busy: true, activeTurnId: turnId });
const idle: StopSnapshot = { archived: false, busy: false, activeTurnId: null };

function fakeAgent(input: {
  snapshots: (StopSnapshot | null)[];
  turns?: Record<string, string | null>;
  unknownOrigin?: boolean;
  cancelError?: Error;
}) {
  const calls: { cancelled: string[]; reported: string[] } = { cancelled: [], reported: [] };
  const agent: StopAgent = {
    async stopSnapshot() {
      return input.snapshots.length ? input.snapshots.shift()! : idle;
    },
    async turnOf(_agentId, _after, requestId) {
      return input.turns?.[requestId] ?? null;
    },
    ...(input.unknownOrigin
      ? { async turnOrigin() { return { kind: "unknown" as const }; } }
      : {}),
    async cancelAgent(agentId) {
      calls.cancelled.push(agentId);
      if (input.cancelError) throw input.cancelError;
    },
  };
  return { agent, calls };
}

test("G2b-01 a confirmed cancel reports the exact active job once", async () => {
  const { agent, calls } = fakeAgent({
    snapshots: [busy("turn-2"), busy("turn-2"), idle],
    turns: { m_old: "turn-1", m_new: "turn-2" },
  });
  const jobs = [
    job({ id: "m_old", createdAt: "2026-01-01T00:00:01.000Z" }),
    job({ id: "m_new", createdAt: "2026-01-01T00:00:02.000Z" }),
  ];
  const result = await executeStop({
    binding, jobs, agent, clock: new PollClock(), stillCurrent: () => true,
    onStopped: stopped => { calls.reported.push(stopped.id); },
  });
  assert.equal(result, "stopDone");
  assert.deepEqual(calls.cancelled, [binding.agentId]);
  assert.deepEqual(calls.reported, ["m_new"], "only the job whose turn was cancelled may be marked");
});

test("G2b-02 a pending reply is still stoppable; a sent reply is settled", () => {
  const jobs = [
    job({ id: "m_pending", reply: pendingReply }),
    job({ id: "m_sent", reply: sentReply }),
  ];
  assert.deepEqual(stopCandidates(binding, jobs).map(row => row.id), ["m_pending"]);
});

test("G2b-01 an idle host confirmation still reports the attributed job", async () => {
  const { agent, calls } = fakeAgent({ snapshots: [idle], turns: { m_job: "turn-1" } });
  const result = await executeStop({
    binding, jobs: [job()], agent, clock: new PollClock(), stillCurrent: () => true,
    onStopped: stopped => { calls.reported.push(stopped.id); },
  });
  assert.equal(result, "stopDone");
  assert.deepEqual(calls.reported, ["m_job"]);
});

test("G2b-04 stopUncertain and stopUnverified never report a stopped job", async t => {
  await t.test("uncertain cancel", async () => {
    const { agent, calls } = fakeAgent({
      snapshots: [busy("turn-1"), busy("turn-1")],
      turns: { m_job: "turn-1" },
      cancelError: new Error("connection lost"),
    });
    const result = await executeStop({
      binding, jobs: [job()], agent, clock: new PollClock(), stillCurrent: () => true,
      onStopped: stopped => { calls.reported.push(stopped.id); },
    });
    assert.equal(result, "stopUncertain");
    assert.deepEqual(calls.reported, []);
  });

  await t.test("unknown origin", async () => {
    const { agent, calls } = fakeAgent({
      snapshots: [busy("turn-1")],
      unknownOrigin: true,
    });
    const result = await executeStop({
      binding, jobs: [job()], agent, clock: new PollClock(), stillCurrent: () => true,
      onStopped: stopped => { calls.reported.push(stopped.id); },
    });
    assert.equal(result, "stopUnverified");
    assert.deepEqual(calls.reported, []);
  });

  await t.test("idle", async () => {
    const { agent, calls } = fakeAgent({ snapshots: [idle] });
    const result = await executeStop({
      binding, jobs: [job()], agent, clock: new PollClock(), stillCurrent: () => true,
      onStopped: stopped => { calls.reported.push(stopped.id); },
    });
    assert.equal(result, "stopIdle");
    assert.deepEqual(calls.reported, []);
  });

  await t.test("changed turn", async () => {
    const { agent, calls } = fakeAgent({
      snapshots: [busy("turn-other")],
      turns: { m_job: "turn-1" },
    });
    const result = await executeStop({
      binding, jobs: [job()], agent, clock: new PollClock(), stillCurrent: () => true,
      onStopped: stopped => { calls.reported.push(stopped.id); },
    });
    assert.equal(result, "stopChanged");
    assert.deepEqual(calls.reported, []);
  });
});

test("G2b-06 old archives load unchanged and keep their old final view", () => {
  const oldState = PluginStateSchema.parse({
    version: 1,
    bindings: [binding],
    seen: [],
    jobs: [job({ reply: sentReply })],
  });
  assert.equal(oldState.jobs[0].stoppedAt, undefined);
  assert.deepEqual(desiredView(oldState.jobs[0], { ahead: false, progress: null, now: NOW }),
    { kind: "done", endedAt: NOW });

  const stoppedState = PluginStateSchema.parse({
    version: 1,
    bindings: [binding],
    seen: [],
    jobs: [job({ stoppedAt: NOW, reply: pendingReply })],
  });
  assert.equal(stoppedState.jobs[0].stoppedAt, NOW);
});

test("G2b-05 a stopped job never reverts to Replied even if an old shown view says done", () => {
  const stopped = job({
    stoppedAt: NOW,
    reply: sentReply,
    card: {
      messageId: "om_card",
      shown: { kind: "done", endedAt: "2025-12-31T23:59:59.000Z" },
      attempts: 0,
      nextAt: NOW,
      closed: true,
      cardId: null,
    },
  });
  assert.deepEqual(desiredView(stopped, { ahead: false, progress: null, now: "2026-01-01T00:10:00.000Z" }),
    { kind: "cancelled", endedAt: NOW });
});

test("G2b-01 the stopped card keeps the accepted streaming body", () => {
  const card = renderStatusCard({ kind: "cancelled", endedAt: NOW }, {
    texts: en,
    entity: true,
    body: "partial preview",
  });
  const text = JSON.stringify(card);
  assert.ok(text.includes("Stopped"));
  assert.ok(text.includes("partial preview"));
  assert.equal(badgeFor("cancelled"), "stopped");
  const memory = { ...newStreamMemory(false), mode: "off" as const, hasBody: true, body: "partial preview" };
  assert.deepEqual(statusOpFor(memory, { kind: "cancelled", endedAt: NOW }, en), { kind: "put", body: "partial preview" });
});

test("G2b-07 the stopped label exists in both locales", () => {
  assert.equal(messages("zh-CN").cardCancelled, "已停止");
  assert.equal(messages("en").cardCancelled, "Stopped");
  assert.equal(zhCN.cardCancelled, "已停止");
  assert.equal(en.cardCancelled, "Stopped");
});
