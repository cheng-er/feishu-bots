import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import {
  APPROVAL_PATCH_MAX_FAILURES,
  createApprovalLane,
  type ApprovalChannel,
  type ApprovalLogic,
  type ApprovalPort,
  type RateGate,
} from "../../server/cards/approval-lane.ts";
import type { CardActionResponse, PermissionReply, RespondResult, SendResult } from "../../server/core/types.ts";
import { StateStore } from "../../server/store/state-store.ts";
import type { Approval } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";

type ChannelCall =
  | { method: "sendCard"; args: [string, object, string]; at: number }
  | { method: "patchCard"; args: [string, object]; at: number };

type PortCall = {
  agentId: string;
  requestId: string;
  reply: PermissionReply;
  signal: AbortSignal | undefined;
  at: number;
};

function addMs(iso: string, deltaMs: number): string {
  return new Date(Date.parse(iso) + deltaMs).toISOString();
}

function fakeLogic(): ApprovalLogic {
  return {
    render(approval) {
      return { s: approval.state, n: approval.note, c: approval.chosen };
    },
    markSent(approval, result, now) {
      if (result.kind === "sent") {
        return { ...approval, state: "open", messageId: result.messageId, attempts: 0, nextAt: now };
      }
      if (result.kind === "rate_limited") {
        const delay = Math.max(5000, result.retryAfterMs ?? 0);
        return { ...approval, nextAt: addMs(now, delay) };
      }
      if (result.kind === "rejected") {
        return { ...approval, state: "dropped", attempts: Math.min(10, approval.attempts + 1), nextAt: now };
      }
      const attempts = Math.min(10, approval.attempts + 1);
      if (attempts >= 3) {
        return { ...approval, state: "dropped", attempts, nextAt: now };
      }
      const delay = approval.attempts === 0 ? 1000 : approval.attempts === 1 ? 3000 : 5000;
      return { ...approval, attempts, nextAt: addMs(now, delay) };
    },
    markAnswering(approval, choiceId) {
      if (approval.state !== "open") return approval;
      return { ...approval, state: "answering", chosen: choiceId, note: null, attempts: 0 };
    },
    applyRespond(approval, result, now) {
      if (result.kind === "resolved") {
        return { ...approval, state: "answered", note: null };
      }
      if (result.kind === "gone") {
        return { ...approval, state: "elsewhere", note: null };
      }
      if (result.kind === "invalid") {
        return { ...approval, state: "open", chosen: null, note: "retry", attempts: 0 };
      }
      if (result.kind === "busy") {
        return approval;
      }
      const attempts = Math.min(10, approval.attempts + 1);
      if (attempts >= 3) {
        return { ...approval, state: "open", chosen: null, note: "retry", attempts: 0, nextAt: now };
      }
      const delay = approval.attempts === 0 ? 1000 : approval.attempts === 1 ? 3000 : 5000;
      return { ...approval, state: "answering", attempts, nextAt: addMs(now, delay) };
    },
    reconcile(approvals, agentId, pendingIds) {
      const pending = new Set(pendingIds);
      return approvals.map(item => {
        if (item.agentId !== agentId || pending.has(item.requestId)) return item;
        if (item.state === "answering") return { ...item, state: "answered", note: null };
        if (item.state === "sending" || item.state === "open") return { ...item, state: "elsewhere", note: null };
        return item;
      });
    },
    staleText() {
      return "This card is no longer valid";
    },
  };
}

function fakeChannel(clock: FakeClock) {
  const calls: ChannelCall[] = [];
  const sendQueue: Array<SendResult | Promise<SendResult>> = [];
  const patchQueue: Array<SendResult | Promise<SendResult>> = [];
  let msgSeq = 0;

  const channel: ApprovalChannel = {
    async sendCard(chatId, card, uuid) {
      calls.push({ method: "sendCard", args: [chatId, card, uuid], at: Date.parse(clock.now()) });
      const next = sendQueue.shift();
      return next !== undefined ? await next : { kind: "sent", messageId: "msg_" + ++msgSeq };
    },
    async patchCard(messageId, card) {
      calls.push({ method: "patchCard", args: [messageId, card], at: Date.parse(clock.now()) });
      const next = patchQueue.shift();
      return next !== undefined ? await next : { kind: "sent", messageId };
    },
  };

  return {
    channel,
    calls,
    sendQueue,
    patchQueue,
    sendCalls: () => calls.filter((c): c is Extract<ChannelCall, { method: "sendCard" }> => c.method === "sendCard"),
    patchCalls: () => calls.filter((c): c is Extract<ChannelCall, { method: "patchCard" }> => c.method === "patchCard"),
  };
}

function fakePort(clock: FakeClock) {
  const calls: PortCall[] = [];
  const queue: Array<RespondResult | Promise<RespondResult> | (() => Promise<RespondResult> | RespondResult)> = [];

  const port: ApprovalPort = {
    async respondPermission(agentId, requestId, reply, signal) {
      calls.push({ agentId, requestId, reply, signal, at: Date.parse(clock.now()) });
      const next = queue.shift();
      if (typeof next === "function") return await next();
      return next !== undefined ? await next : { kind: "resolved" };
    },
  };

  return { port, calls, queue };
}

function fakeGate() {
  let held: PromiseWithResolvers<void> | null = null;
  let calls = 0;
  let waiting = 0;

  const gate: RateGate = {
    wait(signal) {
      calls++;
      if (!held) return Promise.resolve();
      waiting++;
      const current = held;
      return new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          waiting--;
          reject(new Error("ABORTED"));
          return;
        }
        const onAbort = () => {
          waiting--;
          reject(new Error("ABORTED"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        void current.promise.then(() => {
          signal.removeEventListener("abort", onAbort);
          waiting--;
          resolve();
        });
      });
    },
  };

  return {
    gate,
    get calls() { return calls; },
    get waiting() { return waiting; },
    hold() {
      held = Promise.withResolvers<void>();
    },
    release() {
      const current = held;
      held = null;
      current?.resolve();
    },
  };
}

function makeApproval(clock: FakeClock, overrides: Partial<Approval> = {}): Approval {
  const now = clock.now();
  return {
    id: "ap_000000000000000000000001",
    jobId: "job_1",
    chatId: "chat_1",
    agentId: "agent_1",
    requestId: "req_1",
    kind: "tool",
    title: "Run shell command",
    body: "ls -la",
    choices: [
      { id: "allow", label: "Allow", reply: { behavior: "allow" } },
      { id: "deny", label: "Deny", reply: { behavior: "deny", message: "Denied in Feishu" } },
    ],
    nonce: "0123456789abcdef0123456789abcdef",
    state: "sending",
    chosen: null,
    note: null,
    messageId: null,
    attempts: 0,
    nextAt: now,
    createdAt: now,
    ...overrides,
  };
}

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "feishu-approval-lane-"));
  const store = new StateStore({ root });
  await store.load();
  const clock = new FakeClock();
  const ch = fakeChannel(clock);
  const pt = fakePort(clock);
  const gt = fakeGate();
  const logic = fakeLogic();
  const dropped: Approval[] = [];
  let active = true;

  const lane = createApprovalLane({
    store,
    channel: ch.channel,
    port: pt.port,
    clock,
    logic,
    gate: gt.gate,
    isActive: () => active,
    onDropped: approval => dropped.push(approval),
  });

  t.after(async () => {
    gt.release();
    try {
      await lane.stop();
    } finally {
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  async function flush(ms = 0) {
    clock.advance(ms);
    await tick();
    clock.advance(0);
    await tick();
  }

  async function until(condition: () => boolean, label: string) {
    const end = performance.now() + 2000;
    while (!condition() && performance.now() < end) {
      clock.advance(0);
      await tick();
    }
    assert.ok(condition(), "condition timed out: " + label);
    await flush();
  }

  async function put(...items: Approval[]) {
    await store.update(draft => {
      draft.approvals.push(...items);
    });
  }

  const get = (id = "ap_000000000000000000000001") => store.get().approvals.find(item => item.id === id);

  return {
    root,
    store,
    clock,
    ch,
    pt,
    gt,
    logic,
    dropped,
    lane,
    flush,
    until,
    put,
    get,
    setActive(next: boolean) { active = next; },
  };
}

test("F5e-01 sends a sending approval card once and avoids redundant patch on re-kick", async t => {
  const f = await setup(t);
  const ap = makeApproval(f.clock);
  await f.put(ap);

  f.lane.kick(ap.id);
  await f.until(() => f.get(ap.id)?.state === "open", "approval transitioned to open");

  assert.equal(f.ch.sendCalls().length, 1);
  assert.deepEqual(f.ch.sendCalls()[0].args, [ap.chatId, f.logic.render(ap), "ap:" + ap.id]);
  assert.equal(f.get(ap.id)?.messageId, "msg_1");
  assert.equal(f.ch.patchCalls().length, 0);

  f.lane.kick(ap.id);
  await f.flush();
  assert.equal(f.ch.sendCalls().length, 1);
  assert.equal(f.ch.patchCalls().length, 0);
});

test("F5e-02 retries unknown sendCard failures at nextAt and drops after 3 failures", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const f = await setup(t);
  const ap = makeApproval(f.clock);
  await f.put(ap);
  f.ch.sendQueue.push({ kind: "unknown" }, { kind: "unknown" }, { kind: "unknown" });

  f.lane.kick(ap.id);
  await f.until(() => f.ch.sendCalls().length === 1 && f.get(ap.id)?.attempts === 1, "first attempt recorded");
  assert.equal(f.get(ap.id)?.state, "sending");
  assert.equal(f.dropped.length, 0);

  await f.flush(999);
  assert.equal(f.ch.sendCalls().length, 1);
  await f.flush(1);
  await f.until(() => f.ch.sendCalls().length === 2 && f.get(ap.id)?.attempts === 2, "second attempt recorded");
  assert.equal(f.get(ap.id)?.state, "sending");

  await f.flush(2999);
  assert.equal(f.ch.sendCalls().length, 2);
  await f.flush(1);
  await f.until(() => f.get(ap.id)?.state === "dropped", "dropped after 3rd failure");

  assert.equal(f.ch.sendCalls().length, 3);
  assert.equal(f.dropped.length, 1);
  assert.equal(f.dropped[0].id, ap.id);
  assert.equal(f.dropped[0].state, "dropped");
  assert.ok(warn.mock.calls.some(c => c.arguments[1] === "FEISHU_REJECTED"));

  await f.flush(60_000);
  assert.equal(f.ch.sendCalls().length, 3);
});

test("F5e-03 rechecks snapshot synchronously after gate.wait before sendCard and patchCard", async t => {
  await t.test("skips sendCard when record changes to elsewhere while gate is held", async st => {
    const f = await setup(st);
    const ap = makeApproval(f.clock);
    await f.put(ap);

    f.gt.hold();
    f.lane.kick(ap.id);
    await f.until(() => f.gt.waiting === 1, "waiting at gate");

    await f.store.update(draft => {
      draft.approvals[0].state = "elsewhere";
    });
    f.gt.release();
    await f.flush();

    assert.equal(f.ch.sendCalls().length, 0);
    assert.equal(f.ch.patchCalls().length, 0);
  });

  await t.test("performs zero awaits between final snapshot read and channel sendCard/patchCard", async st => {
    const f = await setup(st);
    const apSend = makeApproval(f.clock, { id: "ap_00000000000000000000000a" });
    const apPatch = makeApproval(f.clock, {
      id: "ap_00000000000000000000000b",
      state: "elsewhere",
      messageId: "msg_existing",
    });
    await f.put(apSend, apPatch);

    const origGet = f.store.get.bind(f.store);
    let armed: "send" | "patch" | null = null;
    let callsAtMicrotask = -1;
    f.store.get = () => {
      const snap = origGet();
      if (armed !== null) {
        const mode = armed;
        armed = null;
        queueMicrotask(() => {
          callsAtMicrotask = mode === "send" ? f.ch.sendCalls().length : f.ch.patchCalls().length;
        });
      }
      return snap;
    };

    f.gt.hold();
    f.lane.kick(apSend.id);
    await f.until(() => f.gt.waiting === 1, "send waiting at gate");
    armed = "send";
    f.gt.release();
    await f.until(() => f.ch.sendCalls().length === 1, "sendCard executed");
    assert.equal(callsAtMicrotask, 1);

    callsAtMicrotask = -1;
    f.gt.hold();
    f.lane.kick(apPatch.id);
    await f.until(() => f.gt.waiting === 1, "patch waiting at gate");
    armed = "patch";
    f.gt.release();
    await f.until(() => f.ch.patchCalls().length === 1, "patchCard executed");
    assert.equal(callsAtMicrotask, 1);
  });
});

test("F5e-04 patches open card with messageId when changed to elsewhere and deduplicates re-kick", async t => {
  const f = await setup(t);
  const ap = makeApproval(f.clock, { state: "open", messageId: "msg_open_1" });
  await f.put(ap);

  await f.store.update(draft => {
    draft.approvals[0].state = "elsewhere";
  });

  f.lane.kick(ap.id);
  await f.until(() => f.ch.patchCalls().length === 1, "patched elsewhere card");

  const expected = f.logic.render(f.get(ap.id)!);
  assert.deepEqual(f.ch.patchCalls()[0].args, ["msg_open_1", expected]);

  f.lane.kick(ap.id);
  await f.flush();
  assert.equal(f.ch.patchCalls().length, 1);
});

test("F5e-05 backs off patchCard failures by 1000ms * count and stops after APPROVAL_PATCH_MAX_FAILURES", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const f = await setup(t);
  assert.equal(APPROVAL_PATCH_MAX_FAILURES, 3);
  const ap = makeApproval(f.clock, { state: "elsewhere", messageId: "msg_patch_fail" });
  await f.put(ap);
  f.ch.patchQueue.push({ kind: "unknown" }, { kind: "unknown" }, { kind: "unknown" });

  f.lane.kick(ap.id);
  await f.until(() => f.ch.patchCalls().length === 1, "1st patch attempt");

  await f.flush(999);
  assert.equal(f.ch.patchCalls().length, 1);
  await f.flush(1);
  await f.until(() => f.ch.patchCalls().length === 2, "2nd patch attempt at +1000ms");

  await f.flush(1999);
  assert.equal(f.ch.patchCalls().length, 2);
  await f.flush(1);
  await f.until(() => f.ch.patchCalls().length === 3, "3rd patch attempt at +2000ms");

  assert.deepEqual(
    warn.mock.calls.map(c => c.arguments.slice(1)),
    [["FEISHU_UNAVAILABLE", { operation: "approvalCard.patch" }]],
  );

  await f.flush(60_000);
  f.lane.kick(ap.id);
  await f.flush();
  assert.equal(f.ch.patchCalls().length, 3);
});

test("F5e-06 accept returns card immediately without awaiting port, then submits and patches answered", async t => {
  const f = await setup(t);
  const ap = makeApproval(f.clock, { state: "open", messageId: "msg_accept_1" });
  await f.put(ap);

  const portGate = Promise.withResolvers<RespondResult>();
  f.pt.queue.push(portGate.promise);

  const response: CardActionResponse = await f.lane.accept(ap.id, "allow");
  const afterAccept = f.get(ap.id)!;
  assert.equal(afterAccept.state, "answering");
  assert.equal(afterAccept.chosen, "allow");
  assert.deepEqual(response, { card: { type: "raw", data: f.logic.render(afterAccept) } });
  // Submission must not block accept and should launch after accept returns.
  assert.equal(f.pt.calls.length, 0);
  assert.equal(f.ch.patchCalls().length, 0);

  await f.until(() => f.pt.calls.length === 1, "respondPermission started asynchronously");
  assert.equal(f.pt.calls[0].agentId, ap.agentId);
  assert.equal(f.pt.calls[0].requestId, ap.requestId);
  assert.deepEqual(f.pt.calls[0].reply, { behavior: "allow" });
  assert.equal(f.ch.patchCalls().length, 0);

  portGate.resolve({ kind: "resolved" });
  await f.until(() => f.ch.patchCalls().length === 1, "answered card patched");
  assert.equal(f.get(ap.id)?.state, "answered");
  assert.deepEqual(f.ch.patchCalls()[0].args, ["msg_accept_1", f.logic.render(f.get(ap.id)!)]);
});

test("F5e-07 accept returns stale error toast for missing record or store failure without calling port", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const f = await setup(t);

  const missingRes = await f.lane.accept("ap_missing", "allow");
  assert.deepEqual(missingRes, { toast: { type: "error", content: f.logic.staleText() } });
  assert.equal(f.pt.calls.length, 0);

  const ap = makeApproval(f.clock, { state: "open", messageId: "msg_err" });
  await f.put(ap);
  const origUpdate = f.store.update.bind(f.store);
  f.store.update = async () => {
    throw new Error("disk error");
  };
  try {
    const errRes = await f.lane.accept(ap.id, "allow");
    assert.deepEqual(errRes, { toast: { type: "error", content: f.logic.staleText() } });
    assert.equal(f.pt.calls.length, 0);
    assert.ok(warn.mock.calls.some(c => c.arguments[1] === "INTERNAL"));
  } finally {
    f.store.update = origUpdate;
  }
});

test("F5e-08 applyRespond handles invalid -> open(retry) + patch and gone -> elsewhere + patch", async t => {
  const f = await setup(t);
  const apInvalid = makeApproval(f.clock, { id: "ap_000000000000000000000011", state: "open", messageId: "m_inv" });
  const apGone = makeApproval(f.clock, { id: "ap_000000000000000000000012", state: "open", messageId: "m_gone" });
  await f.put(apInvalid, apGone);

  f.pt.queue.push({ kind: "invalid" }, { kind: "gone" });

  await f.lane.accept(apInvalid.id, "allow");
  await f.until(() => f.ch.patchCalls().length === 1, "invalid patched");
  const afterInvalid = f.get(apInvalid.id)!;
  assert.equal(afterInvalid.state, "open");
  assert.equal(afterInvalid.note, "retry");
  assert.equal(afterInvalid.chosen, null);
  assert.deepEqual(f.ch.patchCalls()[0].args, ["m_inv", f.logic.render(afterInvalid)]);

  await f.lane.accept(apGone.id, "deny");
  await f.until(() => f.ch.patchCalls().length === 2, "gone patched");
  const afterGone = f.get(apGone.id)!;
  assert.equal(afterGone.state, "elsewhere");
  assert.deepEqual(f.ch.patchCalls()[1].args, ["m_gone", f.logic.render(afterGone)]);
});

test("F5e-09 retries uncertain and thrown submissions at nextAt and dedupes concurrent submissions", async t => {
  const f = await setup(t);
  const ap = makeApproval(f.clock, {
    id: "ap_000000000000000000000021",
    state: "answering",
    chosen: "allow",
    messageId: "m_uncertain",
  });
  await f.put(ap);

  f.pt.queue.push(
    { kind: "uncertain" },
    () => Promise.reject(new Error("transport reset")),
    { kind: "resolved" },
  );

  f.lane.resume();
  await f.until(() => f.pt.calls.length === 1 && f.get(ap.id)?.attempts === 1, "first uncertain attempt");
  assert.equal(f.get(ap.id)?.state, "answering");

  await f.flush(999);
  assert.equal(f.pt.calls.length, 1);
  await f.flush(1);
  await f.until(() => f.pt.calls.length === 2 && f.get(ap.id)?.attempts === 2, "thrown treated as uncertain");
  assert.equal(f.get(ap.id)?.state, "answering");

  await f.flush(2999);
  assert.equal(f.pt.calls.length, 2);
  await f.flush(1);
  await f.until(() => f.get(ap.id)?.state === "answered" && f.ch.patchCalls().length === 1, "resolved on 3rd try");
  assert.equal(f.pt.calls.length, 3);

  const apDedupe = makeApproval(f.clock, {
    id: "ap_000000000000000000000022",
    state: "answering",
    chosen: "allow",
    messageId: "m_dedupe",
  });
  await f.put(apDedupe);
  const held = Promise.withResolvers<RespondResult>();
  f.pt.queue.push(held.promise);

  f.lane.resume();
  f.lane.resume();
  await f.until(() => f.pt.calls.length === 4, "single in-flight call");
  await f.flush();
  assert.equal(f.pt.calls.length, 4);

  held.resolve({ kind: "resolved" });
  await f.until(() => f.get(apDedupe.id)?.state === "answered", "deduped call resolved");
});

test("F5e-10 reconcile marks missing request for target agent as elsewhere and patches only changed record", async t => {
  const f = await setup(t);
  const r1 = makeApproval(f.clock, {
    id: "ap_000000000000000000000031",
    agentId: "agent_1",
    requestId: "r1",
    state: "open",
    messageId: "m_r1",
  });
  const r2 = makeApproval(f.clock, {
    id: "ap_000000000000000000000032",
    agentId: "agent_1",
    requestId: "r2",
    state: "open",
    messageId: "m_r2",
  });
  const r3 = makeApproval(f.clock, {
    id: "ap_000000000000000000000033",
    agentId: "agent_2",
    requestId: "r3",
    state: "open",
    messageId: "m_r3",
  });
  await f.put(r1, r2, r3);

  await f.lane.reconcile("agent_1", ["r2"]);
  await f.until(() => f.ch.patchCalls().length === 1, "r1 patched");

  assert.equal(f.get(r1.id)?.state, "elsewhere");
  assert.equal(f.get(r2.id)?.state, "open");
  assert.equal(f.get(r3.id)?.state, "open");
  assert.deepEqual(f.ch.patchCalls()[0].args, ["m_r1", f.logic.render(f.get(r1.id)!)]);
});

test("F5e-11 resume sends sending, patches open, submits answering, and ignores answered", async t => {
  const f = await setup(t);
  const sending = makeApproval(f.clock, {
    id: "ap_000000000000000000000041",
    state: "sending",
    messageId: null,
  });
  const open = makeApproval(f.clock, {
    id: "ap_000000000000000000000042",
    state: "open",
    messageId: "m_open",
  });
  const answering = makeApproval(f.clock, {
    id: "ap_000000000000000000000043",
    state: "answering",
    chosen: "allow",
    messageId: "m_ans",
  });
  const answered = makeApproval(f.clock, {
    id: "ap_000000000000000000000044",
    state: "answered",
    chosen: "allow",
    messageId: "m_done",
  });
  await f.put(sending, open, answering, answered);

  const portGate = Promise.withResolvers<RespondResult>();
  f.pt.queue.push(portGate.promise);

  f.lane.resume();
  await f.until(
    () => f.ch.sendCalls().length === 1 && f.ch.patchCalls().length === 1 && f.pt.calls.length === 1,
    "sending sent, open patched, answering submitted",
  );

  assert.equal(f.ch.sendCalls()[0].args[2], "ap:" + sending.id);
  assert.equal(f.ch.patchCalls()[0].args[0], "m_open");
  assert.equal(f.pt.calls[0].requestId, answering.requestId);
  assert.equal(f.get(sending.id)?.state, "open");

  portGate.resolve({ kind: "resolved" });
  await f.until(() => f.get(answering.id)?.state === "answered" && f.ch.patchCalls().length === 2, "answering resolved");
  assert.equal(f.ch.patchCalls()[1].args[0], "m_ans");
  assert.ok(!f.ch.patchCalls().some(c => c.args[0] === "m_done"));
});

test("F5e-12 stop aborts signals, clears timers, fences late results, and blocks subsequent kicks", async t => {
  const f = await setup(t);
  const sending = makeApproval(f.clock, {
    id: "ap_000000000000000000000051",
    state: "sending",
    messageId: null,
  });
  const answering = makeApproval(f.clock, {
    id: "ap_000000000000000000000052",
    state: "answering",
    chosen: "allow",
    messageId: "m_resp",
  });
  const delayed = makeApproval(f.clock, {
    id: "ap_000000000000000000000053",
    state: "sending",
    messageId: null,
    nextAt: addMs(f.clock.now(), 5000),
  });
  await f.put(delayed, sending, answering);

  const sendGate = Promise.withResolvers<SendResult>();
  const portGate = Promise.withResolvers<RespondResult>();
  f.ch.sendQueue.push(sendGate.promise);
  f.pt.queue.push(portGate.promise);

  f.lane.resume();
  await f.until(
    () => f.ch.sendCalls().length === 1 && f.pt.calls.length === 1 && f.clock.pending >= 1,
    "inflight sendCard, respondPermission, and delayed timer active",
  );

  const snapshotBefore = f.store.get();
  const stopPromise = f.lane.stop();
  assert.equal(f.pt.calls[0].signal?.aborted, true);

  sendGate.resolve({ kind: "rejected", code: "FEISHU_1" });
  portGate.resolve({ kind: "resolved" });
  await stopPromise;

  assert.deepEqual(f.store.get(), snapshotBefore);
  assert.equal(f.dropped.length, 0);
  assert.equal(f.clock.pending, 0);

  f.lane.kick(sending.id);
  f.lane.kick(delayed.id);
  await f.flush(10_000);
  assert.equal(f.ch.sendCalls().length, 1);
  assert.equal(f.ch.patchCalls().length, 0);
  assert.equal(f.pt.calls.length, 1);
});

test("F5e-13 does nothing when isActive returns false", async t => {
  const f = await setup(t);
  f.setActive(false);
  const apSending = makeApproval(f.clock, { id: "ap_000000000000000000000061", state: "sending" });
  const apOpen = makeApproval(f.clock, { id: "ap_000000000000000000000062", state: "open", messageId: "m_inactive" });
  await f.put(apSending, apOpen);

  f.lane.kick(apSending.id);
  f.lane.kick(apOpen.id);
  f.lane.resume();
  await f.lane.reconcile(apOpen.agentId, []);
  await f.flush(5000);

  assert.equal(f.gt.calls, 0);
  assert.equal(f.ch.sendCalls().length, 0);
  assert.equal(f.ch.patchCalls().length, 0);
  assert.equal(f.pt.calls.length, 0);
  assert.equal(f.get(apOpen.id)?.state, "open");
});
