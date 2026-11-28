import assert from "node:assert/strict";
import test from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import {
  STOP_COMMAND,
  STOP_REQUEST_LIMIT,
  STOP_REQUEST_TTL_MS,
  decideStop,
  executeStop,
  hasStopRequest,
  isStopCommand,
  isStopEventExpired,
  rememberStopRequest,
  stopCandidates,
  type StopAgent,
  type StopSnapshot,
} from "../../server/commands/stop.ts";
import { createAgentPort } from "../../server/paseo/agents.ts";
import { messages } from "../../server/i18n.ts";
import { PluginStateSchema, type Binding, type Job } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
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

// Advances the injected clock when a timer is scheduled and runs it as a macrotask so
// already-resolved promise continuations run first.
class PollClock {
  private time = Date.parse("2026-01-01T00:00:00.000Z");
  now = () => new Date(this.time).toISOString();
  setTimeout = (fn: () => void, ms: number) => {
    this.time += ms;
    return setTimeout(fn, 0);
  };
  clearTimeout = (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>);
}

class TimerOnlyClock {
  elapsed = 0;
  now = () => "2026-01-01T00:00:00.000Z";
  setTimeout = (fn: () => void, ms: number) => {
    this.elapsed += ms;
    return setTimeout(fn, 0);
  };
  clearTimeout = (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>);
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

test("G2-01 trims leading and trailing JS whitespace but not inner characters", () => {
  assert.equal(STOP_COMMAND, "停止");
  for (const text of ["停止", "停止 ", "停止\n", "停止\t", "\n停止", "停止\u2028", "\u2029停止\u2029"]) {
    assert.equal(isStopCommand(text), true, JSON.stringify(text));
  }
  for (const text of ["", "停 止", "停\u200B止", "请停止", "停止！", "stop", "STOP"]) {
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

test("G2-02 a later steer in a turn started elsewhere is not this binding's turn", async () => {
  const paseo = new FakePaseo();
  const cancels: string[] = [];
  const original = paseo.api.agents.ref.bind(paseo.api.agents);
  const api = { agents: { ref: (id: string) => ({
    timeline: original(id).timeline,
    refresh: async () => ({ agent: { archivedAt: null, status: "running", activeTurn: { turnId: "turn-external" } } }),
  }) } } as unknown as PaseoApi;
  const agent = createAgentPort({
    api, receiptsSupported: () => true, cancelAgent: async id => { cancels.push(id); },
  }) as StopAgent;
  paseo.append("agent-stop", "turn-external", { type: "user_message", text: "started by Paseo UI", clientMessageId: "ui-first" });
  paseo.append("agent-stop", "turn-external", { type: "user_message", text: "later Feishu steer", clientMessageId: "m_job" });
  const result = await executeStop({
    binding, jobs: [activeJob()], agent, clock: new PollClock(), stillCurrent: () => true,
    timeouts: { verifyMs: 0 },
  });
  assert.equal(result, "stopChanged");
  assert.deepEqual(cancels, []);
});

test("G2-02 host before-pages distinguish the initiator from a later steer", async () => {
  const entries = [
    { turnId: "turn-1", seqStart: 1, seqEnd: 1, item: { type: "user_message", text: "ui", clientMessageId: "ui-first" } },
    { turnId: "turn-1", seqStart: 2, seqEnd: 2, item: { type: "user_message", text: "job", clientMessageId: "m_job" } },
  ];
  const api = { agents: { ref: () => ({
    timeline: { refetch: async ({ direction, cursor }: { direction: string; cursor?: { seq: number } }) => {
      if (direction === "before") {
        return {
          epoch: "e", entries: entries.filter(entry => entry.seqStart < (cursor?.seq ?? 0)),
          hasOlder: true, hasNewer: false, endCursor: null, reset: false, staleCursor: false, gap: false,
        };
      }
      return {
        epoch: "e", entries: entries.filter(entry => entry.seqStart > (cursor?.seq ?? 0)),
        hasOlder: true, hasNewer: false, endCursor: null, reset: false, staleCursor: false, gap: false,
      };
    } },
  }) } } as unknown as PaseoApi;
  const port = createAgentPort({ api, receiptsSupported: () => true });
  assert.ok(port.turnOf);
  assert.equal(await port.turnOf("agent-stop", { epoch: "e", seq: 1 }, "m_job"), null);
});

test("G2-02 incomplete before page must not prove origin", async () => {
  const target = { turnId: "turn-ui", seqStart: 102, seqEnd: 102, item: { type: "user_message", text: "later steer", clientMessageId: "m_job" } };
  const earlier = { turnId: "turn-ui", seqStart: 1, seqEnd: 1, item: { type: "user_message", text: "UI first", clientMessageId: "ui_first" } };
  const foreign = { turnId: "turn-prior", seqStart: 101, seqEnd: 101, item: { type: "user_message", text: "foreign" } };
  const api = { agents: { ref: () => ({
    refresh: async () => ({ agent: { status: "running", archivedAt: null, activeTurn: { turnId: "turn-ui" } } }),
    timeline: { refetch: async ({ direction, cursor }: { direction: string; cursor: { seq: number } }) => {
      const common = { direction, epoch: "e", reset: false, staleCursor: false, gap: false, window: { minSeq: 1, maxSeq: 102, nextSeq: 103 }, hasNewer: false };
      if (direction === "before") {
        return { ...common, entries: [foreign], hasOlder: true, hasNewer: true,
          startCursor: { epoch: "e", seq: 101 }, endCursor: { epoch: "e", seq: 101 } };
      }
      return { ...common, entries: cursor.seq === 0 ? [earlier, foreign, target] : [target], hasOlder: cursor.seq !== 0,
        startCursor: { epoch: "e", seq: cursor.seq + 1 }, endCursor: { epoch: "e", seq: 102 } };
    } },
  }) } } as unknown as PaseoApi;
  const cancels: string[] = [];
  const port = createAgentPort({ api, receiptsSupported: () => true, cancelAgent: async id => { cancels.push(id); } }) as StopAgent;
  const result = await executeStop({
    binding, jobs: [activeJob({ after: { epoch: "e", seq: 101 } })], agent: port,
    clock: new PollClock(), stillCurrent: () => true, timeouts: { verifyMs: 0 },
  });
  assert.equal(result, "stopUnverified");
  assert.deepEqual(cancels, []);
});

test("G2-02 an empty before page without a cursor is not origin evidence", async () => {
  const target = { turnId: "turn-ui", seqStart: 102, seqEnd: 102, item: { type: "user_message", text: "later steer", clientMessageId: "m_job" } };
  const api = { agents: { ref: () => ({
    refresh: async () => ({ agent: { status: "running", archivedAt: null, activeTurn: { turnId: "turn-ui" } } }),
    timeline: { refetch: async ({ direction }: { direction: string }) => ({
      direction, epoch: "e", gap: false, staleCursor: false, reset: false, window: { minSeq: 102, maxSeq: 102, nextSeq: 103 },
      hasOlder: false, hasNewer: direction === "before", entries: direction === "before" ? [] : [target],
      startCursor: direction === "before" ? null : { epoch: "e", seq: 102 },
      endCursor: direction === "before" ? null : { epoch: "e", seq: 102 },
    }) },
  }) } } as unknown as PaseoApi;
  const cancels: string[] = [];
  const port = createAgentPort({ api, receiptsSupported: () => true, cancelAgent: async id => { cancels.push(id); } }) as StopAgent;
  const result = await executeStop({
    binding, jobs: [activeJob({ after: { epoch: "e", seq: 101 } })], agent: port,
    clock: new PollClock(), stillCurrent: () => true, timeouts: { verifyMs: 0 },
  });
  assert.equal(result, "stopUnverified");
  assert.deepEqual(cancels, []);
});

test("G2-02 a first-entry turn after prior history is attributable", async () => {
  const target = { turnId: "turn-ours", seqStart: 2, seqEnd: 2, item: { type: "user_message", text: "job", clientMessageId: "m_job" } };
  const prior = { turnId: "turn-prior", seqStart: 1, seqEnd: 1, item: { type: "user_message", text: "prior" } };
  const api = { agents: { ref: () => ({
    refresh: async () => ({ agent: { status: "running", archivedAt: null, activeTurn: { turnId: "turn-ours" } } }),
    timeline: { refetch: async ({ direction }: { direction: string }) => ({
      direction, epoch: "e", gap: false, staleCursor: false, reset: false, window: { minSeq: 1, maxSeq: 2, nextSeq: 3 },
      hasOlder: direction === "before" ? false : true,
      hasNewer: direction === "before" ? true : false,
      entries: direction === "before" ? [prior] : direction === "after" ? [prior, target] : [target],
      startCursor: { epoch: "e", seq: 1 }, endCursor: { epoch: "e", seq: direction === "before" ? 1 : 2 },
    }) },
  }) } } as unknown as PaseoApi;
  const cancels: string[] = [];
  const port = createAgentPort({ api, receiptsSupported: () => true, cancelAgent: async id => { cancels.push(id); } }) as StopAgent;
  await executeStop({
    binding, jobs: [activeJob({ after: { epoch: "e", seq: 1 } })], agent: port,
    clock: new PollClock(), stillCurrent: () => true, timeouts: { verifyMs: 0 },
  });
  assert.deepEqual(cancels, ["agent-stop"]);
});

test("G2-02 unverified origin uses the required bilingual message", () => {
  assert.equal(messages("zh-CN").stopUnverified, "无法确认正在进行的任务来自本群，所以没有停止。");
  assert.equal(messages("en").stopUnverified, "Couldn’t confirm the running task came from this chat, so it wasn’t stopped.");
});

// Recorded page shapes from the offline Paseo 0.17.4 TimelineProjection probes
// in G2-review.md, plus the synthetic missing-page control.
for (const { name, minSeq, targetSeq, beforeHasNewer, expected } of [
  { name: "an earlier user row without a turn id leaves origin unverified", minSeq: 1, targetSeq: 2, beforeHasNewer: true, expected: "stopUnverified" },
  { name: "an empty before page that contradicts the after page leaves origin unverified", minSeq: 102, targetSeq: 102, beforeHasNewer: false, expected: "stopUnverified" },
  { name: "the first Feishu turn in a complete short history can be cancelled", minSeq: 1, targetSeq: 1, beforeHasNewer: true, expected: "stopDone" },
] as const) {
  test(`G2-R1.2 ${name}`, async () => {
    const target = { turnId: "turn-current", seqStart: targetSeq, seqEnd: targetSeq,
      item: { type: "user_message", text: "Feishu prompt", clientMessageId: "m_job" } };
    const earlier = { seqStart: 1, seqEnd: 1,
      item: { type: "user_message", text: "UI prompt", clientMessageId: "ui-first" } };
    const api = { agents: { ref: () => ({
      refresh: async () => ({ agent: { status: stopped ? "idle" : "running", archivedAt: null,
        activeTurn: stopped ? null : { turnId: target.turnId } } }),
      timeline: { refetch: async ({ direction }: { direction: string }) => {
        const entries = direction === "before" ? targetSeq === 2 ? [earlier] : [] : [target];
        const seq = entries[0]?.seqStart;
        const cursor = seq === undefined ? null : { epoch: "e", seq };
        return {
          direction, epoch: "e", gap: false, staleCursor: false, reset: false, entries,
          window: { minSeq, maxSeq: targetSeq, nextSeq: targetSeq + 1 },
          hasOlder: direction === "after" && targetSeq === 2,
          hasNewer: direction === "before" && beforeHasNewer,
          startCursor: cursor, endCursor: cursor,
        };
      } },
    }) } } as unknown as PaseoApi;
    const cancels: string[] = [];
    let stopped = false;
    const agent = createAgentPort({ api, receiptsSupported: () => true, cancelAgent: async id => {
      cancels.push(id);
      stopped = true;
    } }) as StopAgent;
    const result = await executeStop({
      binding, jobs: [activeJob({ after: { epoch: "e", seq: targetSeq - 1 } })], agent,
      clock: new PollClock(), stillCurrent: () => true, timeouts: { verifyMs: 0 },
    });
    assert.deepEqual({ result, cancels }, { result: expected, cancels: expected === "stopDone" ? [binding.agentId] : [] });
  });
}

test("G2-R5.2 an idle snapshot predates a newly attributable turn that is still active", async () => {
  let active = false;
  let snapshots = 0;
  const agent: StopAgent = {
    stopSnapshot: async () => {
      snapshots++;
      return { archived: false, busy: active, activeTurnId: active ? "turn-1" : null };
    },
    turnOf: async () => null,
    turnOrigin: async () => {
      active = true;
      return { kind: "ours", turnId: "turn-1" };
    },
    cancelAgent: async () => assert.fail("the initially idle turn must not be cancelled"),
  };
  const result = await executeStop({ binding, jobs: [activeJob()], agent, clock: new PollClock(), stillCurrent: () => true });
  assert.deepEqual({ result, snapshots }, { result: "stopUncertain", snapshots: 2 });
});

test("G2-02 refreshes the active turn after attribution before cancelling", async () => {
  const { agent, calls } = fakeAgent(
    [
      { archived: false, busy: true, activeTurnId: "turn-1" },
      { archived: false, busy: true, activeTurnId: "turn-other" },
    ],
    { m_job: "turn-1" },
  );
  const result = await executeStop({
    binding, jobs: [activeJob()], agent, clock: new PollClock(), stillCurrent: () => true,
    timeouts: { verifyMs: 0 },
  });
  assert.equal(result, "stopChanged");
  assert.deepEqual(calls.cancels, []);
  assert.equal(calls.snapshots, 2);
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

test("G2-01 old state loads with an empty stop-request list", () => {
  const parsed = PluginStateSchema.parse({ version: 1, bindings: [], seen: [], jobs: [] });
  assert.equal(parsed.stopRequests, undefined);
  assert.deepEqual(parsed.stopRequests ?? [], []);
});

test("G2-01 stop records are app-scoped, capped at 200, and expire after 24h", () => {
  const now = "2026-01-01T00:00:00.000Z";
  let records: ReturnType<typeof rememberStopRequest> = [];
  for (let i = 0; i <= STOP_REQUEST_LIMIT; i++) records = rememberStopRequest(records, "cli_a", "m" + i, now);
  assert.equal(records.length, STOP_REQUEST_LIMIT);
  assert.equal(records[0].messageId, "m1");
  assert.equal(records.at(-1)!.messageId, "m200");
  assert.equal(hasStopRequest(records, "cli_a", "m200", now), true);
  assert.equal(hasStopRequest(records, "cli_b", "m200", now), false);
  assert.equal(hasStopRequest(records, "cli_a", "m0", now), false);

  const later = new Date(Date.parse(now) + STOP_REQUEST_TTL_MS + 1).toISOString();
  assert.equal(hasStopRequest(records, "cli_a", "m200", later), false);
  assert.equal(isStopEventExpired(now, later), true);
  assert.equal(isStopEventExpired("0", later), false);
});

test("G2-01 stop windows are half-open at the 24 hour boundary", () => {
  const createdAt = "2026-01-01T00:00:00.000Z";
  const records = rememberStopRequest([], "cli_a", "m", createdAt);
  const justBefore = new Date(Date.parse(createdAt) + STOP_REQUEST_TTL_MS - 1).toISOString();
  const exact = new Date(Date.parse(createdAt) + STOP_REQUEST_TTL_MS).toISOString();
  const justAfter = new Date(Date.parse(createdAt) + STOP_REQUEST_TTL_MS + 1).toISOString();
  assert.equal(hasStopRequest(records, "cli_a", "m", justBefore), true);
  assert.equal(hasStopRequest(records, "cli_a", "m", exact), false);
  assert.equal(hasStopRequest(records, "cli_a", "m", justAfter), false);
  assert.equal(isStopEventExpired(createdAt, justBefore), false);
  assert.equal(isStopEventExpired(createdAt, exact), true);
  assert.equal(isStopEventExpired(createdAt, justAfter), true);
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
      { archived: false, busy: true, activeTurnId: "turn-1" },
      { archived: false, busy: false, activeTurnId: null },
    ],
    { m_job: "turn-1" },
  );
  const result = await executeStop({ binding, jobs: [activeJob()], agent, clock: new PollClock(), stillCurrent: () => true });
  assert.equal(result, "stopDone");
  assert.deepEqual(calls.cancels, [binding.agentId]);
  assert.equal(calls.snapshots, 3);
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
  const idle = { archived: false, busy: false, activeTurnId: null };
  const { agent, calls } = fakeAgent([idle, idle], { m_job: "turn-1" });
  const result = await executeStop({ binding, jobs: [activeJob()], agent, clock: new PollClock(), stillCurrent: () => true });
  assert.equal(result, "stopDone");
  assert.equal(calls.snapshots, 2);
  assert.deepEqual(calls.cancels, []);
});

test("G2-03 idle with only an unconfirmed sending intent reports idle", async () => {
  const { agent, calls } = fakeAgent([{ archived: false, busy: false, activeTurnId: null }], {});
  const result = await executeStop({
    binding, jobs: [activeJob({ dispatch: "sending" })], agent, clock: new PollClock(), stillCurrent: () => true,
  });
  assert.equal(result, "stopIdle");
  assert.deepEqual(calls.cancels, []);
});

test("G2-03 idle with a sent job but no origin evidence reports idle", async () => {
  const { agent, calls } = fakeAgent([{ archived: false, busy: false, activeTurnId: null }], {});
  const result = await executeStop({
    binding, jobs: [activeJob()], agent, clock: new PollClock(), stillCurrent: () => true,
  });
  assert.equal(result, "stopIdle");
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
    [
      { archived: false, busy: true, activeTurnId: "turn-1" },
      { archived: false, busy: true, activeTurnId: "turn-1" },
    ],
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
    [
      { archived: false, busy: true, activeTurnId: "turn-1" },
      { archived: false, busy: true, activeTurnId: "turn-1" },
    ],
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

test("G2-05 an acknowledged cancel with busy but no turn id stays uncertain", async () => {
  const { agent, calls } = fakeAgent(
    [
      { archived: false, busy: true, activeTurnId: "turn-1" },
      { archived: false, busy: true, activeTurnId: "turn-1" },
      { archived: false, busy: true, activeTurnId: null },
      { archived: false, busy: true, activeTurnId: null },
      { archived: false, busy: true, activeTurnId: null },
    ],
    { m_job: "turn-1" },
  );
  const result = await executeStop({
    binding, jobs: [activeJob()], agent, clock: new PollClock(), stillCurrent: () => true,
    timeouts: { verifyMs: 500, pollMs: 250 },
  });
  assert.equal(result, "stopUncertain");
  assert.deepEqual(calls.cancels, ["agent-stop"]);
});

test("G2-05 cancel timeout uses the injected timer with a frozen wall clock", async () => {
  const clock = new TimerOnlyClock();
  const { agent, calls } = fakeAgent(
    [
      { archived: false, busy: true, activeTurnId: "turn-1" },
      { archived: false, busy: true, activeTurnId: "turn-1" },
    ],
    { m_job: "turn-1" },
    () => new Promise<void>(() => {}),
  );
  const result = await executeStop({
    binding, jobs: [activeJob()], agent, clock, stillCurrent: () => true,
    timeouts: { cancelMs: 20 },
  });
  assert.equal(result, "stopUncertain");
  assert.deepEqual(calls.cancels, ["agent-stop"]);
  assert.equal(clock.elapsed, 20);
});

test("G2-05 verification budget uses injected timers when the wall clock is frozen", async () => {
  const clock = new TimerOnlyClock();
  let polls = 0;
  const agent: StopAgent = {
    async stopSnapshot() {
      polls += 1;
      return polls <= 8 ? { archived: false, busy: true, activeTurnId: "turn-1" } : null;
    },
    async turnOf() {
      return "turn-1";
    },
    async cancelAgent() {},
  };
  const result = await executeStop({
    binding, jobs: [activeJob()], agent, clock, stillCurrent: () => true,
    timeouts: { cancelMs: 1, verifyMs: 500, pollMs: 250 },
  });
  assert.equal(result, "stopUncertain");
  assert.ok(polls <= 5, "polls=" + polls);
  assert.ok(clock.elapsed >= 500 && clock.elapsed <= 1000, "elapsed=" + clock.elapsed);
});

test("G2-05 verification budget leaves no pending poll timer", async () => {
  const clock = new FakeClock();
  const agent: StopAgent = {
    async stopSnapshot() {
      return { archived: false, busy: true, activeTurnId: "turn-1" };
    },
    async turnOf() {
      return "turn-1";
    },
    async cancelAgent() {},
  };
  const pending = executeStop({
    binding, jobs: [activeJob()], agent, clock, stillCurrent: () => true,
    timeouts: { cancelMs: 1, verifyMs: 100, pollMs: 250 },
  });
  await new Promise(resolve => setImmediate(resolve));
  clock.advance(100);
  const raced = await Promise.race([
    pending,
    new Promise<string>(resolve => setTimeout(() => resolve("still-pending"), 20)),
  ]);
  if (raced === "still-pending") {
    clock.advance(250);
    await pending;
  }
  assert.equal(raced, "stopUncertain");
  assert.equal(clock.pending, 0);
});

test("G2-05 treats non-Error throws as an unconfirmed stop", async () => {
  for (const thrown of ["boom", undefined, null] as const) {
    const { agent, calls } = fakeAgent(
      [
        { archived: false, busy: true, activeTurnId: "turn-1" },
        { archived: false, busy: true, activeTurnId: "turn-1" },
      ],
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
