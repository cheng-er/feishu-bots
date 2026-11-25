import assert from "node:assert/strict";
import test from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import {
  STOP_COMMAND,
  decideStop,
  executeStop,
  isStopCommand,
  stopCandidates,
  type StopAgent,
  type StopSnapshot,
} from "../../server/commands/stop.ts";
import { createAgentPort } from "../../server/paseo/agents.ts";
import type { Binding, Job } from "../../shared/state.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";

const boundAt = "2026-01-01T00:00:00.000Z";
const binding: Binding = {
  chatId: "oc_stop",
  ownerOpenId: "ou_owner",
  agentId: "agent-stop",
  boundAt,
};

function activeJob(patch: Partial<Job> = {}): Job {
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

const sentReply = {
  text: "done",
  state: "sent" as const,
  attempts: 1,
  cardsSent: 1,
  nextAt: "2026-01-01T00:00:02.000Z",
  code: null,
  messageId: "om_reply",
  outcome: "reply" as const,
};

// Advances the injected clock by the requested delay and runs the timer as a microtask.
class PollClock {
  private time = Date.parse("2026-01-01T00:00:00.000Z");
  now = () => new Date(this.time).toISOString();
  setTimeout = (fn: () => void, ms: number) => {
    this.time += ms;
    queueMicrotask(fn);
    return 1;
  };
  clearTimeout = () => {};
}

function fakeAgent(
  snapshots: (StopSnapshot | null)[],
  turns: Record<string, string | null>,
  cancel: () => Promise<void> = async () => {},
) {
  const calls = {
    snapshots: 0,
    turns: [] as string[],
    cancels: [] as string[],
  };
  const agent: StopAgent = {
    async stopSnapshot() {
      calls.snapshots += 1;
      return snapshots.length ? snapshots.shift()! : null;
    },
    async turnOf(_agentId, _after, requestId) {
      calls.turns.push(requestId);
      return turns[requestId] ?? null;
    },
    async cancelAgent(agentId) {
      calls.cancels.push(agentId);
      return cancel();
    },
  };
  return { agent, calls };
}

test("G2-01 recognizes only the exact stop command", () => {
  assert.equal(STOP_COMMAND, "停止");
  assert.equal(isStopCommand("停止"), true);
  for (const text of ["", "停止 ", "停 止", "请停止", "停止！", "停止\n", "stop", "STOP"]) {
    assert.equal(isStopCommand(text), false, JSON.stringify(text));
  }
});

test("G2-02 maps the host active turn, recorded request turn, and cancel call", async () => {
  const paseo = new FakePaseo();
  const port = createAgentPort({ api: paseo.api, receiptsSupported: () => true });
  paseo.append("agent-stop", "turn-1", { type: "user_message", text: "hi", clientMessageId: "m_job" });
  assert.ok(port.turnOf);
  assert.equal(await port.turnOf("agent-stop", { epoch: "e", seq: 0 }, "m_job"), "turn-1");
  assert.equal(await port.turnOf("agent-stop", { epoch: "e", seq: 0 }, "other"), null);

  const cancels: string[] = [];
  const api = { agents: { ref: () => ({
    refresh: async () => ({ agent: {
      status: "running", activeTurn: { turnId: "turn-9", startedAt: null }, archivedAt: null,
    } }),
  }) } } as unknown as PaseoApi;
  const live = createAgentPort({
    api,
    receiptsSupported: () => true,
    cancelAgent: async id => { cancels.push(id); },
  });
  assert.ok(live.stopSnapshot);
  assert.deepEqual(await live.stopSnapshot("agent-stop"), { archived: false, busy: true, activeTurnId: "turn-9" });
  assert.ok(live.cancelAgent);
  await live.cancelAgent("agent-stop");
  assert.deepEqual(cancels, ["agent-stop"]);
});

test("G2-01 attributes only unresolved jobs from this binding generation", () => {
  const beforeBinding = activeJob({ id: "m_old", createdAt: "2025-12-31T23:59:59.000Z" });
  const replied = activeJob({ id: "m_replied", reply: sentReply });
  const otherChat = activeJob({ id: "m_other_chat", chatId: "oc_other" });
  const otherAgent = activeJob({ id: "m_other_agent", agentId: "agent-other" });
  const pending = activeJob({ id: "m_pending", dispatch: "pending", after: null });
  const sending = activeJob({ id: "m_sending", dispatch: "sending", createdAt: "2026-01-01T00:00:02.000Z" });
  const candidates = stopCandidates(binding, [
    beforeBinding, replied, otherChat, otherAgent, pending, sending, activeJob(),
  ]);
  assert.deepEqual(candidates.map(job => job.id), ["m_sending", "m_job"]);
});

test("G2-01 treats a job created exactly at the binding generation as current", () => {
  const atBoundary = activeJob({ id: "m_boundary", createdAt: boundAt });
  const justBefore = activeJob({ id: "m_just_before", createdAt: "2025-12-31T23:59:59.999Z" });
  assert.deepEqual(stopCandidates(binding, [atBoundary, justBefore]).map(job => job.id), ["m_boundary"]);
});

test("G2-02 cancels once when the active turn belongs to the binding's job", async () => {
  const { agent, calls } = fakeAgent(
    [
      { archived: false, busy: true, activeTurnId: "turn-1" },
      { archived: false, busy: false, activeTurnId: null },
    ],
    { m_job: "turn-1" },
  );
  const result = await executeStop({ binding, jobs: [activeJob()], agent, clock: new PollClock(), stillCurrent: () => true });
  assert.equal(result, "stopDone");
  assert.deepEqual(calls.cancels, [binding.agentId]);
  assert.equal(calls.snapshots, 2);
});

test("G2-02 trusts the refreshed active turn and not the recorded job alone", async () => {
  const { agent, calls } = fakeAgent(
    [{ archived: false, busy: true, activeTurnId: "turn-2" }],
    { m_job: "turn-1" },
  );
  const result = await executeStop({ binding, jobs: [activeJob()], agent, clock: new PollClock(), stillCurrent: () => true });
  assert.equal(result, "stopChanged");
  assert.deepEqual(calls.cancels, []);
});

test("G2-03 skips idle agents and reports that there is nothing to stop", async () => {
  const { agent, calls } = fakeAgent([{ archived: false, busy: false, activeTurnId: null }], {});
  const result = await executeStop({ binding, jobs: [], agent, clock: new PollClock(), stillCurrent: () => true });
  assert.equal(result, "stopIdle");
  assert.deepEqual(calls.cancels, []);
});

test("G2-03 reports a recorded job whose turn already ended as stopped", async () => {
  const { agent, calls } = fakeAgent([{ archived: false, busy: false, activeTurnId: null }], { m_job: "turn-1" });
  const result = await executeStop({ binding, jobs: [activeJob()], agent, clock: new PollClock(), stillCurrent: () => true });
  assert.equal(result, "stopDone");
  assert.deepEqual(calls.cancels, []);
});

test("G2-03 skips an active turn that cannot be attributed to this binding", async () => {
  const { agent, calls } = fakeAgent(
    [{ archived: false, busy: true, activeTurnId: "turn-other" }],
    { m_job: null },
  );
  const result = await executeStop({ binding, jobs: [activeJob()], agent, clock: new PollClock(), stillCurrent: () => true });
  assert.equal(result, "stopChanged");
  assert.deepEqual(calls.cancels, []);
});

test("G2-03 skips an active turn from another source", async () => {
  const { agent, calls } = fakeAgent(
    [{ archived: false, busy: true, activeTurnId: "turn-other" }],
    {},
  );
  const result = await executeStop({ binding, jobs: [], agent, clock: new PollClock(), stillCurrent: () => true });
  assert.equal(result, "stopChanged");
  assert.deepEqual(calls.cancels, []);
});

test("G2-03 skips when the turn changed before the precheck finished", async () => {
  const { agent, calls } = fakeAgent(
    [{ archived: false, busy: true, activeTurnId: "turn-1" }],
    { m_job: "turn-2" },
  );
  const result = await executeStop({ binding, jobs: [activeJob()], agent, clock: new PollClock(), stillCurrent: () => true });
  assert.equal(result, "stopChanged");
  assert.deepEqual(calls.cancels, []);
});

test("G2-03 returns changed when the binding is replaced during the check", async () => {
  const { agent, calls } = fakeAgent(
    [{ archived: false, busy: true, activeTurnId: "turn-1" }],
    { m_job: "turn-1" },
  );
  let current = 0;
  const result = await executeStop({
    binding, jobs: [activeJob()], agent, clock: new PollClock(),
    stillCurrent: () => ++current === 1,
  });
  assert.equal(result, "stopChanged");
  assert.deepEqual(calls.cancels, []);
});

test("G2-04 cancels only the bound agent and never touches another binding's job", async () => {
  const other: Binding = { ...binding, chatId: "oc_other", agentId: "agent-other", ownerOpenId: "ou_other" };
  const otherJob = activeJob({ id: "m_other", chatId: other.chatId, agentId: other.agentId });
  const { agent, calls } = fakeAgent(
    [
      { archived: false, busy: true, activeTurnId: "turn-1" },
      { archived: false, busy: false, activeTurnId: null },
    ],
    { m_job: "turn-1", m_other: "turn-2" },
  );
  const result = await executeStop({ binding, jobs: [otherJob, activeJob()], agent, clock: new PollClock(), stillCurrent: () => true });
  assert.equal(result, "stopDone");
  assert.deepEqual(calls.cancels, ["agent-stop"]);
  assert.deepEqual(calls.turns, ["m_job"]);
});

test("G2-05 reports uncertainty after a failed cancel and never repeats it", async () => {
  const { agent, calls } = fakeAgent(
    [{ archived: false, busy: true, activeTurnId: "turn-1" }],
    { m_job: "turn-1" },
    async () => {
      throw new Error("transport lost");
    },
  );
  const result = await executeStop({
    binding, jobs: [activeJob()], agent, clock: new PollClock(), stillCurrent: () => true,
    timeouts: { cancelMs: 50 },
  });
  assert.equal(result, "stopUncertain");
  assert.deepEqual(calls.cancels, ["agent-stop"]);
});

test("G2-05 reports uncertainty when cancel times out and never retries", async () => {
  const { agent, calls } = fakeAgent(
    [{ archived: false, busy: true, activeTurnId: "turn-1" }],
    { m_job: "turn-1" },
    () => new Promise<void>(() => {}),
  );
  const result = await executeStop({
    binding, jobs: [activeJob()], agent, clock: new PollClock(), stillCurrent: () => true,
    timeouts: { cancelMs: 20 },
  });
  assert.equal(result, "stopUncertain");
  assert.deepEqual(calls.cancels, ["agent-stop"]);
});

test("G2-05 reports uncertainty when the checked turn cannot be confirmed stopped", async () => {
  const { agent, calls } = fakeAgent(
    [
      { archived: false, busy: true, activeTurnId: "turn-1" },
      { archived: false, busy: true, activeTurnId: "turn-1" },
    ],
    { m_job: "turn-1" },
  );
  const result = await executeStop({
    binding, jobs: [activeJob()], agent, clock: new PollClock(), stillCurrent: () => true,
    timeouts: { verifyMs: 500, pollMs: 250 },
  });
  assert.equal(result, "stopUncertain");
  assert.deepEqual(calls.cancels, ["agent-stop"]);
  assert.equal(calls.snapshots, 3);
});

test("G2-05 treats non-Error throws as an unconfirmed stop", async () => {
  for (const thrown of ["boom", undefined, null] as const) {
    const { agent, calls } = fakeAgent(
      [{ archived: false, busy: true, activeTurnId: "turn-1" }],
      { m_job: "turn-1" },
      async () => {
        throw thrown;
      },
    );
    const result = await executeStop({ binding, jobs: [activeJob()], agent, clock: new PollClock(), stillCurrent: () => true });
    assert.equal(result, "stopUncertain", String(thrown));
    assert.deepEqual(calls.cancels, ["agent-stop"]);
  }

  const snapshotThrower: StopAgent = {
    async stopSnapshot() {
      throw undefined;
    },
    async turnOf() {
      return "turn-1";
    },
    async cancelAgent() {},
  };
  assert.equal(
    await executeStop({ binding, jobs: [activeJob()], agent: snapshotThrower, clock: new PollClock(), stillCurrent: () => true }),
    "stopUncertain",
  );

  const turnThrower: StopAgent = {
    async stopSnapshot() {
      return { archived: false, busy: true, activeTurnId: "turn-1" };
    },
    async turnOf(): Promise<string | null> {
      throw null;
    },
    async cancelAgent() {},
  };
  assert.equal(
    await executeStop({ binding, jobs: [activeJob()], agent: turnThrower, clock: new PollClock(), stillCurrent: () => true }),
    "stopUncertain",
  );
});

test("G2-06 does not cancel a new turn after the host accepted the stop", async () => {
  const { agent, calls } = fakeAgent(
    [
      { archived: false, busy: true, activeTurnId: "turn-1" },
      { archived: false, busy: true, activeTurnId: "turn-2" },
    ],
    { m_job: "turn-1" },
  );
  const result = await executeStop({ binding, jobs: [activeJob()], agent, clock: new PollClock(), stillCurrent: () => true });
  assert.equal(result, "stopDone");
  assert.deepEqual(calls.cancels, ["agent-stop"]);
});

test("G2-06 treats a missing agent after cancel as uncertain", async () => {
  const { agent, calls } = fakeAgent(
    [
      { archived: false, busy: true, activeTurnId: "turn-1" },
      null,
    ],
    { m_job: "turn-1" },
  );
  const result = await executeStop({ binding, jobs: [activeJob()], agent, clock: new PollClock(), stillCurrent: () => true });
  assert.equal(result, "stopUncertain");
  assert.deepEqual(calls.cancels, ["agent-stop"]);
});

test("G2-03 decideStop keeps the explicit result mapping", () => {
  const jobs = [activeJob()];
  assert.deepEqual(
    decideStop(binding, jobs, { archived: false, busy: true, activeTurnId: "turn-1" }, new Map([["m_job", "turn-1"]])),
    { kind: "cancel", job: jobs[0], turnId: "turn-1" },
  );
  assert.deepEqual(
    decideStop(binding, [], { archived: false, busy: false, activeTurnId: null }, new Map()),
    { kind: "result", result: "stopIdle" },
  );
  assert.deepEqual(
    decideStop(binding, [], { archived: false, busy: true, activeTurnId: null }, new Map()),
    { kind: "result", result: "stopChanged" },
  );
  assert.deepEqual(
    decideStop(binding, [], null, new Map()),
    { kind: "result", result: "stopChanged" },
  );
});
