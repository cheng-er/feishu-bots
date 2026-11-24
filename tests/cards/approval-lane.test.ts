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


test("F5e-15 late sendCard cannot overwrite reconciled elsewhere approval or concurrent job updates", async t => {
  const f = await setup(t);
  const target = makeApproval(f.clock);
  const other = makeApproval(f.clock, { id: "ap_000000000000000000000098", requestId: "other" });
  await f.put(target, other);
  await f.store.update(draft => {
    draft.jobs.push({
      id: "job_1",
      chatId: "chat_1",
      agentId: "agent_1",
      text: "initial job text",
      dispatch: "pending",
      createdAt: f.clock.now(),
      after: null,
      reply: null,
      card: null,
    });
  });
  const held = Promise.withResolvers<SendResult>();
  f.ch.sendQueue.push(held.promise);

  let expected!: ReturnType<typeof f.store.get>;
  let lateUpdateCalls = 0;
  const origUpdate = f.store.update.bind(f.store);
  try {
    try {
      f.lane.kick(target.id);
      await f.until(() => f.ch.sendCalls().length === 1, "sendCard held");
      await f.lane.reconcile(target.agentId, [other.requestId]);
      await f.store.update(draft => {
        draft.approvals[1].title = "concurrent update";
        draft.approvals[1].state = "open";
        draft.approvals[1].messageId = "m_other";
        draft.jobs[0].text = "updated job text";
      });
      expected = f.store.get();
      f.store.update = mutator => {
        lateUpdateCalls++;
        return origUpdate(mutator);
      };
    } finally {
      held.resolve({ kind: "sent", messageId: "m_late" });
    }

    f.lane.kick(other.id);
    await f.until(() => f.ch.patchCalls().length === 1, "queue drained past late send");
    await f.flush();
    const actual = f.store.get();
    assert.equal(lateUpdateCalls, 0);
    assert.equal(actual.approvals[0].state, "elsewhere");
    assert.equal(actual.approvals[0].messageId, null);
    assert.equal(actual.jobs[0].text, "updated job text");
    assert.deepEqual(actual.approvals[0], expected.approvals[0]);
    assert.deepEqual(actual.approvals[1], expected.approvals[1]);
    assert.deepEqual(actual.jobs, expected.jobs);
  } finally {
    f.store.update = origUpdate;
  }
});

test("F5e-16 accept with missing id does not call store.update or create state.json", async t => {
  const { access } = await import("node:fs/promises");
  const f = await setup(t);
  const statePath = join(f.root, "state.json");
  await assert.rejects(access(statePath), { code: "ENOENT" });

  let updateCalls = 0;
  const origUpdate = f.store.update.bind(f.store);
  f.store.update = mutator => {
    updateCalls++;
    return origUpdate(mutator);
  };

  try {
    assert.deepEqual(await f.lane.accept("ap_missing", "allow"), {
      toast: { type: "error", content: f.logic.staleText() },
    });
    assert.equal(updateCalls, 0);
    assert.equal(f.pt.calls.length, 0);
    await assert.rejects(access(statePath), { code: "ENOENT" });
  } finally {
    f.store.update = origUpdate;
  }
});

test("F5e-17 uncertain submission followed by resolved on attempt two transitions to answered", async t => {
  const f = await setup(t);
  const a = makeApproval(f.clock, {
    id: "ap_000000000000000000000102",
    state: "answering",
    chosen: "allow",
    messageId: "m_second",
  });
  await f.put(a);
  f.pt.queue.push({ kind: "uncertain" }, { kind: "resolved" });

  f.lane.resume();
  await f.until(() => f.get(a.id)?.attempts === 1, "uncertain persisted");
  assert.equal(f.pt.calls.length, 1);

  await f.flush(999);
  assert.equal(f.pt.calls.length, 1);
  await f.flush(1);
  await f.until(() => f.get(a.id)?.state === "answered" && f.ch.patchCalls().length === 2, "resolved on attempt two");
  assert.equal(f.pt.calls.length, 2);
  assert.deepEqual(f.ch.patchCalls()[1].args, ["m_second", f.logic.render(f.get(a.id)!)]);
});

test("F5e-18 resume honors persisted future nextAt on answering and ignores repeated resume or kick", async t => {
  const f = await setup(t);
  const a = makeApproval(f.clock, {
    id: "ap_000000000000000000000103",
    state: "answering",
    chosen: "allow",
    attempts: 1,
    nextAt: addMs(f.clock.now(), 1000),
    messageId: "m_resumed",
  });
  await f.put(a);
  f.pt.queue.push({ kind: "uncertain" }, { kind: "resolved" });

  f.lane.resume();
  f.lane.resume();
  f.lane.resume();
  f.lane.kick(a.id);
  await f.flush(999);
  assert.equal(f.pt.calls.length, 0);

  await f.flush(1);
  await f.until(() => f.pt.calls.length === 1 && f.get(a.id)?.attempts === 2, "submitted at persisted nextAt");

  f.lane.resume();
  f.lane.resume();
  f.lane.kick(a.id);
  await f.flush(2999);
  assert.equal(f.pt.calls.length, 1);

  await f.flush(1);
  await f.until(() => f.pt.calls.length === 2 && f.get(a.id)?.state === "answered", "resolved on second retry");
});

test("F5e-19 busy retries every 2000ms up to 5 times, stops with zero timers, and resets count on non-busy", async t => {
  await t.test("stops after initial attempt plus 5 busy retries every 2000ms", async st => {
    const f = await setup(st);
    const a = makeApproval(f.clock, {
      id: "ap_000000000000000000000104",
      state: "answering",
      chosen: "allow",
      messageId: "m_busy",
    });
    await f.put(a);
    let completedUpdates = 0;
    const origUpdate = f.store.update.bind(f.store);
    f.store.update = async mutator => {
      const res = await origUpdate(mutator);
      completedUpdates++;
      return res;
    };
    for (let i = 0; i < 7; i++) f.pt.queue.push({ kind: "busy" });

    f.lane.resume();
    await f.until(() => completedUpdates === 1 && f.clock.hasTimerAt(f.pt.calls[0].at + 2000), "initial submission");

    for (let retry = 1; retry <= 5; retry++) {
      await f.flush(1999);
      assert.equal(f.pt.calls.length, retry);
      await f.flush(1);
      await f.until(() => completedUpdates === retry + 1, "busy retry " + retry);
      if (retry < 5) {
        assert.ok(f.clock.hasTimerAt(f.pt.calls[retry].at + 2000));
      }
    }

    await f.flush();
    assert.equal(f.pt.calls.length, 6);
    assert.equal(f.clock.pending, 0);
    assert.equal(f.get(a.id)?.state, "answering");

    await f.flush(60_000);
    assert.equal(f.pt.calls.length, 6);
    assert.equal(f.clock.pending, 0);
  });

  await t.test("busy followed by resolved transitions to answered", async st => {
    const f = await setup(st);
    const a = makeApproval(f.clock, {
      id: "ap_000000000000000000000105",
      state: "answering",
      chosen: "allow",
      messageId: "m_busy_ok",
    });
    await f.put(a);
    f.pt.queue.push({ kind: "busy" }, { kind: "resolved" });

    f.lane.resume();
    await f.until(() => f.pt.calls.length === 1 && f.clock.hasTimerAt(f.pt.calls[0].at + 2000), "initial busy call");
    await f.flush(1999);
    assert.equal(f.pt.calls.length, 1);
    await f.flush(1);
    await f.until(() => f.get(a.id)?.state === "answered" && f.ch.patchCalls().length === 2, "resolved after busy");
    assert.equal(f.pt.calls.length, 2);
    assert.deepEqual(f.ch.patchCalls()[1].args, ["m_busy_ok", f.logic.render(f.get(a.id)!)]);
  });

  await t.test("non-busy result resets consecutive busy retry counter", async st => {
    const f = await setup(st);
    const a = makeApproval(f.clock, {
      id: "ap_000000000000000000000106",
      state: "answering",
      chosen: "allow",
      messageId: "m_busy_reset",
    });
    await f.put(a);
    f.pt.queue.push(
      { kind: "busy" },
      { kind: "busy" },
      { kind: "busy" },
      { kind: "uncertain" },
      { kind: "busy" },
      { kind: "busy" },
      { kind: "busy" },
      { kind: "busy" },
      { kind: "busy" },
      { kind: "resolved" },
    );

    f.lane.resume();
    await f.until(() => f.pt.calls.length === 1 && f.clock.hasTimerAt(f.pt.calls[0].at + 2000), "initial busy");
    for (let i = 1; i <= 2; i++) {
      await f.flush(2000);
      await f.until(() => f.pt.calls.length === i + 1 && f.clock.hasTimerAt(f.pt.calls[i].at + 2000), "busy " + (i + 1));
    }
    await f.flush(2000);
    await f.until(() => f.pt.calls.length === 4 && f.get(a.id)?.attempts === 1, "uncertain after 3 busy");

    await f.flush(1000);
    await f.until(() => f.pt.calls.length === 5 && f.clock.hasTimerAt(f.pt.calls[4].at + 2000), "first busy after uncertain");
    for (let i = 1; i <= 4; i++) {
      await f.flush(2000);
      await f.until(() => f.pt.calls.length === 5 + i && f.clock.hasTimerAt(f.pt.calls[4 + i].at + 2000), "post-reset busy " + i);
    }
    await f.flush(2000);
    await f.until(() => f.get(a.id)?.state === "answered", "answered after counter reset");
    assert.equal(f.pt.calls.length, 10);
  });
});

test("F5e-20 logs create diagnostics for non-terminal failures and uses separate approvalCard.dropped operation", async t => {
  await t.test("rate_limited then unknown x3 emits both FEISHU_RATE_LIMIT and approvalCard.dropped FEISHU_REJECTED", async st => {
    const warn = st.mock.method(console, "warn", () => {});
    const f = await setup(st);
    const a = makeApproval(f.clock, { id: "ap_000000000000000000000107" });
    await f.put(a);
    f.ch.sendQueue.push(
      { kind: "rate_limited", retryAfterMs: null },
      { kind: "unknown" },
      { kind: "unknown" },
      { kind: "unknown" },
    );

    f.lane.kick(a.id);
    await f.until(() => f.get(a.id)?.nextAt === addMs(f.clock.now(), 5000), "rate-limit persisted");
    await f.flush(5000);
    await f.until(() => f.get(a.id)?.attempts === 1, "unknown 1");
    await f.flush(1000);
    await f.until(() => f.get(a.id)?.attempts === 2, "unknown 2");
    await f.flush(3000);
    await f.until(() => f.dropped.length === 1, "dropped");

    assert.deepEqual(warn.mock.calls.map(c => c.arguments.slice(1)), [
      ["FEISHU_RATE_LIMIT", { operation: "approvalCard.create" }],
      ["FEISHU_REJECTED", { operation: "approvalCard.dropped" }],
    ]);
  });

  await t.test("non-terminal unknown and rejected emit approvalCard.create diagnostics with 5-minute cooldown", async st => {
    const warn = st.mock.method(console, "warn", () => {});
    const f1 = await setup(st);
    const a1 = makeApproval(f1.clock, { id: "ap_000000000000000000000108" });
    await f1.put(a1);
    f1.ch.sendQueue.push({ kind: "unknown" }, { kind: "unknown" }, { kind: "unknown" });

    f1.lane.kick(a1.id);
    await f1.until(() => f1.get(a1.id)?.attempts === 1, "first unknown");
    assert.deepEqual(warn.mock.calls.map(c => c.arguments.slice(1)), [
      ["FEISHU_UNAVAILABLE", { operation: "approvalCard.create" }],
    ]);

    await f1.flush(1000);
    await f1.until(() => f1.get(a1.id)?.attempts === 2, "second unknown");
    assert.equal(warn.mock.calls.length, 1);

    await f1.flush(3000);
    await f1.until(() => f1.dropped.length === 1, "dropped after 3 unknowns");
    assert.deepEqual(warn.mock.calls.map(c => c.arguments.slice(1)), [
      ["FEISHU_UNAVAILABLE", { operation: "approvalCard.create" }],
      ["FEISHU_REJECTED", { operation: "approvalCard.dropped" }],
    ]);

    warn.mock.resetCalls();
    const f2 = await setup(st);
    const origMarkSent = f2.logic.markSent;
    f2.logic.markSent = (approval, result, now) => {
      if (result.kind === "rejected" && approval.attempts === 0) {
        return { ...approval, attempts: 1, nextAt: addMs(now, 1000) };
      }
      return origMarkSent(approval, result, now);
    };
    const a2 = makeApproval(f2.clock, { id: "ap_000000000000000000000109" });
    await f2.put(a2);
    f2.ch.sendQueue.push({ kind: "rejected", code: "FEISHU_1" }, { kind: "rejected", code: "FEISHU_1" });

    f2.lane.kick(a2.id);
    await f2.until(() => f2.get(a2.id)?.attempts === 1, "first non-terminal rejected");
    assert.deepEqual(warn.mock.calls.map(c => c.arguments.slice(1)), [
      ["FEISHU_REJECTED", { operation: "approvalCard.create" }],
    ]);

    await f2.flush(1000);
    await f2.until(() => f2.dropped.length === 1, "dropped on second rejected");
    assert.deepEqual(warn.mock.calls.map(c => c.arguments.slice(1)), [
      ["FEISHU_REJECTED", { operation: "approvalCard.create" }],
      ["FEISHU_REJECTED", { operation: "approvalCard.dropped" }],
    ]);
  });
});

test("F5e-21 busy exhaustion blocks repeated resume until reconcile leaves answering", async t => {
  const f = await setup(t);
  const a = makeApproval(f.clock, {
    id: "ap_000000000000000000000110",
    state: "answering",
    chosen: "allow",
    messageId: "m_busy_exhausted",
  });
  await f.put(a);

  let completedUpdates = 0;
  const origUpdate = f.store.update.bind(f.store);
  f.store.update = async mutator => {
    const res = await origUpdate(mutator);
    completedUpdates++;
    return res;
  };

  try {
    for (let i = 0; i < 8; i++) f.pt.queue.push({ kind: "busy" });

    f.lane.resume();
    await f.until(() => completedUpdates === 1 && f.clock.hasTimerAt(f.pt.calls[0].at + 2000), "initial busy call");

    for (let retry = 1; retry <= 5; retry++) {
      await f.flush(1999);
      assert.equal(f.pt.calls.length, retry);
      await f.flush(1);
      await f.until(() => completedUpdates === retry + 1, "busy retry " + retry);
      if (retry < 5) {
        assert.ok(f.clock.hasTimerAt(f.pt.calls[retry].at + 2000));
      }
    }

    await f.flush();
    assert.equal(f.pt.calls.length, 6);
    assert.equal(f.clock.pending, 0);
    assert.equal(f.get(a.id)?.state, "answering");
    assert.equal(f.ch.patchCalls().length, 1);

    f.lane.resume();
    f.lane.resume();
    f.lane.kick(a.id);
    await f.flush(2000);
    assert.equal(f.pt.calls.length, 6);
    assert.equal(f.clock.pending, 0);
    assert.equal(f.get(a.id)?.state, "answering");
  } finally {
    f.store.update = origUpdate;
  }

  f.pt.queue.length = 0;
  await f.lane.reconcile(a.agentId, []);
  await f.until(
    () => f.get(a.id)?.state === "answered" && f.ch.patchCalls().length === 2,
    "reconcile transitions exhausted answering approval to answered",
  );
  assert.deepEqual(f.ch.patchCalls()[1].args, ["m_busy_exhausted", f.logic.render(f.get(a.id)!)]);

  // Verify busy exhaustion for this approval was cleared by reconcile.
  await f.store.update(draft => {
    draft.approvals[0] = {
      ...draft.approvals[0],
      state: "answering",
      chosen: "allow",
      note: null,
      attempts: 0,
      nextAt: f.clock.now(),
    };
  });
  f.pt.queue.push({ kind: "busy" }, { kind: "resolved" });

  f.lane.resume();
  await f.until(() => f.pt.calls.length === 7 && f.clock.hasTimerAt(f.pt.calls[6].at + 2000), "busy retries again after reconcile");
  await f.flush(1999);
  assert.equal(f.pt.calls.length, 7);
  await f.flush(1);
  await f.until(() => f.pt.calls.length === 8 && f.get(a.id)?.state === "answered", "resolved after post-reconcile busy retry");
});
