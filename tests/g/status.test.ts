import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import {
  createGroupStatus, createStatusGate, hasGroupStatusReply, isGroupStatusCommand, matchesGroupStatusScope,
  rememberGroupStatusReply, type GroupStatusDeps, type GroupStatusRequest, type GroupStatusScope,
} from "../../server/commands/status.ts";
import { emptyState, type Approval, type GroupStatusReply, type Job, type PluginState } from "../../shared/state.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import { FakeClock } from "../fakes/fake-clock.ts";

const AT = "2026-01-01T00:00:00.000Z";

function approval(id: string, chatId: string, state: Approval["state"]): Approval {
  return {
    id, jobId: "job-" + id, chatId, agentId: "agent", requestId: "req-" + id, kind: "tool",
    title: "Approve", body: "Body", choices: [], nonce: "0".repeat(32), state, chosen: null, note: null,
    messageId: null, attempts: 0, nextAt: AT, createdAt: AT,
  };
}

function sentJob(id: string, chatId: string, endedAt: string | null, createdAt = AT): Job {
  return {
    id, chatId, agentId: "agent", text: "hello", createdAt, dispatch: "sent",
    after: { epoch: "e", seq: 1 },
    reply: { text: "hi", state: "sent", attempts: 0, cardsSent: 1, nextAt: AT, code: null,
      messageId: "m-" + id, outcome: "reply" },
    card: endedAt === null ? null : {
      messageId: "c-" + id, shown: { kind: "done", endedAt }, attempts: 0, nextAt: AT, closed: true, cardId: null,
    },
  };
}

function pendingReplyJob(id: string, chatId: string): Job {
  return {
    id, chatId, agentId: "agent", text: "hello", createdAt: AT, dispatch: "sent",
    after: { epoch: "e", seq: 1 },
    reply: { text: "queued", state: "pending", attempts: 0, cardsSent: 0, nextAt: AT, code: null,
      messageId: null, outcome: "reply" },
    card: null,
  };
}

function queuedJob(id: string, chatId: string): Job {
  return { id, chatId, agentId: "agent", text: "hello", createdAt: AT, dispatch: "pending",
    after: null, reply: null, card: null };
}

function activeJob(id: string, chatId: string, createdAt: string): Job {
  return { id, chatId, agentId: "agent", text: "hello", createdAt, dispatch: "sent",
    after: { epoch: "e", seq: 1 }, reply: null, card: null };
}

function stateWith(mutate: (state: PluginState) => void): PluginState {
  const state = emptyState();
  mutate(state);
  return state;
}

function fixture(overrides: (clock: FakeClock) => Partial<GroupStatusDeps> = () => ({})) {
  const clock = new FakeClock();
  const outbox: { chatId: string; text: string; key: string }[] = [];
  const deps: GroupStatusDeps = {
    now: () => 0,
    clock,
    active: () => true,
    connection: () => "connected",
    refresh: async () => ({ busy: false }),
    state: () => emptyState(),
    texts: () => en,
    timeZone: "UTC",
    verify: () => true,
    ...overrides(clock),
  };
  const scope: GroupStatusScope = {
    appId: "cli_0000000000000002", chatId: "chat", agentId: "agent",
    ownerOpenId: "owner", authorizationGeneration: 2, generation: 1, signal: new AbortController().signal,
  };
  const command = createGroupStatus(deps);
  function request(overrides: Partial<GroupStatusRequest> = {}): GroupStatusRequest {
    const merged = { scope, messageId: "st1", ...overrides };
    const send = merged.send ?? (async (text: string, key: string) => {
      outbox.push({ chatId: merged.scope.chatId, text, key });
      return { kind: "sent" as const, messageId: "out-1" };
    });
    return { ...merged, send };
  }
  function run(overrides: Partial<GroupStatusRequest> = {}) {
    return command.run(request(overrides));
  }
  return { clock, outbox, deps, command, scope, request, run };
}

function lines(text: string): string[] {
  return text.split("\n");
}

test("G7-S01 exact command is recognized and the summary carries seven fields", async () => {
  for (const text of ["状态", " 状态 ", "status", " Status ", "STATUS", "\tstatus\n"]) {
    assert.equal(isGroupStatusCommand(text), true, JSON.stringify(text));
  }
  const f = fixture();
  await f.run();
  assert.equal(f.outbox.length, 1);
  assert.equal(f.outbox[0].chatId, "chat");
  assert.deepEqual(lines(f.outbox[0].text), [
    "Group status",
    "Connection: Connected",
    "Current turn: Idle",
    "Pending approvals: 0",
    "Queued for Feishu: 0",
    "Waiting for agent: 0",
    "Last confirmed reply: None",
    "Sampled at: 00:00:00",
  ]);
});

test("G7-S03 near-miss commands stay ordinary messages", () => {
  for (const text of ["查状态", "状态 一下", "状态status", "status now", "", "  ", "Status!"]) {
    assert.equal(isGroupStatusCommand(text), false, JSON.stringify(text));
  }
});

test("G7-S06 the gate allows one summary per ten seconds per group", () => {
  let now = 0;
  const gate = createStatusGate(() => now);
  assert.equal(gate.allow("chat"), true);
  now = 1;
  assert.equal(gate.allow("chat"), false);
  now = 9999;
  assert.equal(gate.allow("chat"), false);
  now = 10000;
  assert.equal(gate.allow("chat"), true);
  now = 10000 + 9999;
  assert.equal(gate.allow("chat"), false);
  now = 10000 + 10000;
  assert.equal(gate.allow("chat"), true);
});

test("G7-S09 a refresh slower than two seconds reports an unknown turn", async () => {
  const state = stateWith(draft => {
    draft.jobs.push(activeJob("live", "chat", "2026-01-01T08:30:00.000Z"));
  });
  const f = fixture(clock => ({
    state: () => state,
    refresh: () => new Promise(resolve => {
      clock.setTimeout(() => resolve({ busy: true }), 3000);
    }),
  }));
  const running = f.run();
  f.clock.advance(1999);
  await tick();
  assert.equal(f.outbox.length, 0);
  f.clock.advance(1);
  await running;
  assert.equal(f.outbox.length, 1);
  assert.match(f.outbox[0].text, /^Current turn: Unknown$/m);
  f.clock.advance(1000);
  await tick();
  assert.equal(f.outbox.length, 1);
});

test("G7-S10 any refresh failure is contained as an unknown turn", async () => {
  for (const thrown of [new Error("boom"), "boom", undefined]) {
    const f = fixture(() => ({
      refresh: () => { throw thrown; },
    }));
    await assert.doesNotReject(f.run());
    assert.equal(f.outbox.length, 1);
    assert.match(f.outbox[0].text, /^Current turn: Unknown$/m);
  }
});

test("G7-S11 counts and the last confirmed reply come from this group exactly", async () => {
  const state = stateWith(draft => {
    draft.approvals.push(approval("a1", "chat", "open"), approval("a2", "chat", "sending"),
      approval("a3", "chat", "answered"), approval("x1", "other", "open"));
    draft.jobs.push(pendingReplyJob("p1", "chat"), pendingReplyJob("p2", "chat"), pendingReplyJob("p3", "chat"),
      queuedJob("q1", "chat"),
      sentJob("s1", "chat", "2026-01-01T08:00:00.000Z"),
      sentJob("s2", "chat", "2026-01-01T09:05:00.000Z"),
      queuedJob("x2", "other"));
  });
  const f = fixture(() => ({ state: () => state }));
  await f.run();
  assert.deepEqual(lines(f.outbox[0].text), [
    "Group status",
    "Connection: Connected",
    "Current turn: Idle",
    "Pending approvals: 2",
    "Queued for Feishu: 3",
    "Waiting for agent: 1",
    "Last confirmed reply: 09:05",
    "Sampled at: 00:00:00",
  ]);
});

test("G7-S12 a group that never delivered a reply shows none", async () => {
  const state = stateWith(draft => { draft.jobs.push(queuedJob("q1", "chat")); });
  const f = fixture(() => ({ state: () => state }));
  await f.run();
  assert.match(f.outbox[0].text, /^Last confirmed reply: None$/m);
});

test("G7-S13 groups keep separate rate limits and separate numbers", async () => {
  let now = 0;
  const gate = createStatusGate(() => now);
  assert.equal(gate.allow("a"), true);
  assert.equal(gate.allow("b"), true);
  now = 1;
  assert.equal(gate.allow("a"), false);
  assert.equal(gate.allow("b"), false);
  now = 10000;
  assert.equal(gate.allow("a"), true);
  assert.equal(gate.allow("b"), true);

  const state = stateWith(draft => {
    draft.jobs.push(pendingReplyJob("a1", "a"), pendingReplyJob("a2", "a"), pendingReplyJob("a3", "a"));
    draft.approvals.push(approval("a4", "a", "open"), approval("a5", "a", "open"));
  });
  const f = fixture(() => ({ state: () => state }));
  await f.run({ scope: { ...f.scope, chatId: "b", agentId: "agent-b" }, messageId: "st-b" });
  assert.deepEqual(lines(f.outbox[0].text).slice(3, 7), [
    "Pending approvals: 0",
    "Queued for Feishu: 0",
    "Waiting for agent: 0",
    "Last confirmed reply: None",
  ]);
  await f.run({ scope: { ...f.scope, chatId: "a", agentId: "agent" }, messageId: "st-a" });
  assert.deepEqual(lines(f.outbox[1].text).slice(3, 6), [
    "Pending approvals: 2",
    "Queued for Feishu: 3",
    "Waiting for agent: 0",
  ]);
});

test("G7-S15 a failed summary send logs once and never retries", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  let attempts = 0;
  const f = fixture();
  await f.run({
    send: async () => {
      attempts += 1;
      return { kind: "rejected", code: "FEISHU_REJECTED" };
    },
  });
  assert.equal(attempts, 1);
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(warn.mock.calls[0].arguments[1], "FEISHU_REJECTED");
  assert.deepEqual(warn.mock.calls[0].arguments[2], { operation: "status" });
});

test("G7-S16 an active turn shows the start time of the submitted job", async () => {
  const state = stateWith(draft => {
    draft.jobs.push(activeJob("live", "chat", "2026-01-01T08:30:00.000Z"));
  });
  const running = fixture(() => ({ state: () => state, refresh: async () => ({ busy: true }) }));
  await running.run();
  assert.match(running.outbox[0].text, /^Current turn: Running \(started 08:30\)$/m);

  const idle = fixture(() => ({ state: () => state, refresh: async () => ({ busy: false }) }));
  await idle.run();
  assert.match(idle.outbox[0].text, /^Current turn: Idle$/m);
});

test("G7-S17 the Chinese summary uses the same seven fields", async () => {
  const f = fixture(() => ({ texts: () => zhCN }));
  await f.run();
  assert.deepEqual(lines(f.outbox[0].text), [
    "群状态",
    "连接：已连接",
    "当前回合：空闲",
    "待审批：0",
    "待发送：0",
    "待处理：0",
    "最后一次确认送达的回复：暂无",
    "采样时间：00:00:00",
  ]);
});

test("G7-S18 an unloaded state reports unknown numbers instead of zero", async () => {
  const f = fixture(() => ({ state: () => null }));
  await f.run();
  assert.deepEqual(lines(f.outbox[0].text), [
    "Group status",
    "Connection: Connected",
    "Current turn: Idle",
    "Pending approvals: Unknown",
    "Queued for Feishu: Unknown",
    "Waiting for agent: Unknown",
    "Last confirmed reply: Unknown",
    "Sampled at: 00:00:00",
  ]);
});

test("G7-S19 a delivered reply without a status-card time is unknown, not invented", async () => {
  const state = stateWith(draft => {
    draft.jobs.push(sentJob("s1", "chat", null));
  });
  const f = fixture(() => ({ state: () => state }));
  await f.run();
  assert.match(f.outbox[0].text, /^Last confirmed reply: Unknown$/m);
});

test("G7-S20 send errors never escape the command", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const f = fixture();
  await assert.doesNotReject(f.run({ send: async () => { throw new Error("socket closed"); } }));
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(warn.mock.calls[0].arguments[1], "INTERNAL");
});

test("G7-S21 a command that arrives while the runtime is not active sends nothing", async () => {
  let active = false;
  const f = fixture(() => ({ active: () => active }));
  await f.run();
  assert.equal(f.outbox.length, 0);
  active = true;
  await f.run();
  assert.equal(f.outbox.length, 1);
});

test("G7-R06 the newest delivered reply without a time is unknown, not an older time", async () => {
  const state = stateWith(draft => {
    draft.jobs.push(sentJob("old", "chat", "2026-01-01T09:05:00.000Z", "2026-01-01T08:00:00.000Z"));
    draft.jobs.push(sentJob("new", "chat", null, "2026-01-01T09:06:00.000Z"));
  });
  const f = fixture(() => ({ state: () => state }));
  await f.run();
  assert.match(f.outbox[0].text, /^Last confirmed reply: Unknown$/m);
});

test("G7-R06b (Q04) the latest delivered time wins over creation order", async () => {
  const state = stateWith(draft => {
    draft.jobs.push(sentJob("old", "chat", "2026-01-01T09:15:00.000Z", "2026-01-01T08:00:00.000Z"));
    draft.jobs.push(sentJob("new", "chat", "2026-01-01T09:05:00.000Z", "2026-01-01T09:00:00.000Z"));
  });
  const f = fixture(() => ({ state: () => state }));
  await f.run();
  assert.match(f.outbox[0].text, /^Last confirmed reply: 09:15$/m);
});

test("G7-R06c a delivered reply without a final time keeps the answer unknown", async () => {
  const state = stateWith(draft => {
    draft.jobs.push(sentJob("old", "chat", null, "2026-01-01T08:00:00.000Z"));
    draft.jobs.push(sentJob("new", "chat", "2026-01-01T09:05:00.000Z", "2026-01-01T09:00:00.000Z"));
  });
  const f = fixture(() => ({ state: () => state }));
  await f.run();
  assert.match(f.outbox[0].text, /^Last confirmed reply: Unknown$/m);
});

test("G7-R03c the scope matcher requires app, generation, signal and the bound identity", () => {
  const signal = new AbortController().signal;
  const scope: GroupStatusScope = {
    appId: "cli_a", chatId: "chat", agentId: "agent", ownerOpenId: "owner", authorizationGeneration: 12,
    generation: 7, signal,
  };
  const live = {
    appId: "cli_a", generation: 7, signal,
    binding: { agentId: "agent", ownerOpenId: "owner", groupStatusAuthorization: { appId: "cli_a", generation: 12 } },
  };
  assert.equal(matchesGroupStatusScope(scope, live), true);
  assert.equal(matchesGroupStatusScope(scope, { ...live, appId: "cli_b" }), false);
  assert.equal(matchesGroupStatusScope(scope, { ...live, generation: 8 }), false);
  assert.equal(matchesGroupStatusScope(scope, { ...live, signal: new AbortController().signal }), false);
  assert.equal(matchesGroupStatusScope(scope, { ...live, binding: null }), false);
  assert.equal(matchesGroupStatusScope(scope, { ...live, binding: { ...live.binding, agentId: "other" } }), false);
  assert.equal(matchesGroupStatusScope(scope, { ...live, binding: { ...live.binding, ownerOpenId: "other" } }), false);
  const withAuthorization = (appId: string, generation: number) => ({
    ...live, binding: { ...live.binding, groupStatusAuthorization: { appId, generation } },
  });
  assert.equal(matchesGroupStatusScope(scope, withAuthorization("cli_a", 13)), false);
  assert.equal(matchesGroupStatusScope(scope, withAuthorization("cli_b", 12)), false);
  assert.equal(matchesGroupStatusScope(scope, {
    ...live, binding: { ...live.binding, groupStatusAuthorization: undefined },
  }), false);
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(matchesGroupStatusScope({ ...scope, signal: aborted.signal }, { ...live, signal: aborted.signal }), false);
});

test("G7-R05b replied records are keyed by app and message, kept 24 hours and capped at 200", () => {
  const now = "2026-01-02T00:00:00.000Z";
  assert.equal(hasGroupStatusReply([], "cli_a", "m1", now), false);
  let replies = rememberGroupStatusReply([], { appId: "cli_a", messageId: "m1" }, now);
  assert.equal(hasGroupStatusReply(replies, "cli_a", "m1", now), true);
  assert.equal(hasGroupStatusReply(replies, "cli_b", "m1", now), false);
  const later = "2026-01-03T00:00:00.000Z";
  assert.equal(hasGroupStatusReply(replies, "cli_a", "m1", later), false);
  replies = rememberGroupStatusReply(replies, { appId: "cli_a", messageId: "m2" }, later);
  assert.equal(replies.length, 1);
  let many: GroupStatusReply[] = [];
  for (let index = 0; index < 205; index++) {
    many = rememberGroupStatusReply(many, { appId: "cli_a", messageId: "m" + index },
      new Date(Date.parse(now) + index * 1000).toISOString());
  }
  assert.equal(many.length, 200);
  const after = new Date(Date.parse(now) + 204_000).toISOString();
  assert.equal(hasGroupStatusReply(many, "cli_a", "m0", after), false);
  assert.equal(hasGroupStatusReply(many, "cli_a", "m204", after), true);
});

test("G7-R07 clock cleanup failure cannot escape or hang the command", async () => {
  const f = fixture(clock => {
    clock.clearTimeout = () => { throw new Error("clear failed"); };
    return { refresh: () => Promise.reject(new Error("refresh failed")) };
  });
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", listener);
  try {
    const outcome = await Promise.race([
      f.run().then(() => "done"),
      new Promise<string>(resolve => setTimeout(() => resolve("timeout"), 300)),
    ]);
    await tick();
    assert.equal(outcome, "done");
    assert.equal(f.outbox.length, 1);
    assert.match(f.outbox[0].text, /^Current turn: Unknown$/m);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", listener);
  }
});
