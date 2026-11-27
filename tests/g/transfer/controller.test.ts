import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { UserFacingError } from "../../../server/core/errors.ts";
import { createTransferController } from "../../../server/transfer/controller.ts";
import { messages } from "../../../server/i18n.ts";
import { gInputFingerprint, gRequestKey } from "../../../shared/g-common.ts";
import { renderTransferCard, transferCardUuid, transferMessageId } from "../../../shared/g-transfer.ts";
import {
  APP, ASSISTANT, FakeCards, FakeTransferPort, MemoryStore, OTHER_APP, QUESTION, REQUEST_ID,
  declaration, ready, record, requestId,
} from "./fakes.ts";

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function fingerprint(routeId = "to-assistant", text = "请处理", id = REQUEST_ID) {
  return gInputFingerprint("transfer", { requestId: id, routeId, text }, sha256);
}

function scopeFor(binding = QUESTION, appId = APP, id = REQUEST_ID) {
  return {
    agentId: binding.agentId, chatId: binding.chatId, boundAt: binding.boundAt,
    appId, operation: "transfer" as const, requestId: id,
  };
}

const scopeDigest = (binding = QUESTION, appId = APP, id = REQUEST_ID) => sha256(gRequestKey(scopeFor(binding, appId, id)));

function seeded(
  state: { status: string; code?: string; retryAfterMs?: null },
  routeId = "to-assistant", text = "请处理",
) {
  return { scope: scopeFor(), fingerprint: fingerprint(routeId, text), state };
}

function harness(options: {
  session?: ReturnType<typeof ready>;
  manifest?: typeof declaration | null;
  store?: MemoryStore;
  locale?: "en" | "zh-CN";
  roleOwned?: (agentId: string) => boolean;
  slots?: { resolve(slotId: string): { slotId: string; agentId: string; displayName: string } | null };
} = {}) {
  const store = options.store ?? new MemoryStore();
  const port = new FakeTransferPort();
  const cards = new FakeCards();
  const current = {
    session: options.session ?? ready(),
    manifest: options.manifest === null ? undefined : options.manifest ?? declaration,
  };
  const controller = createTransferController({
    store,
    readSession: () => current.session,
    getDeclaration: () => current.manifest,
    agent: port,
    sendCard: cards.send,
    texts: () => messages(options.locale ?? "zh-CN"),
    sha256,
    roleOwned: options.roleOwned,
    ...(options.slots ? { slots: options.slots } : {}),
  });
  const run = (text = "请处理", routeId = "to-assistant", id = REQUEST_ID,
    agentId = QUESTION.agentId, signal?: AbortSignal) =>
    controller.execute({ agentId, input: { requestId: id, routeId, text }, signal });
  return { store, port, cards, current, controller, run };
}

test("G3-02c an accepted transfer submits the stable request key and the verified source agent", async () => {
  const h = harness();
  const out = await h.run();
  assert.deepEqual(out.result, { status: "confirmed" });
  assert.equal(out.text, "已转给 助理");
  assert.deepEqual(h.port.sends, [{
    agentId: "agent-assistant", text: "请处理", key: transferMessageId(scopeDigest(), REQUEST_ID),
    sourceAgentId: "agent-question",
  }]);
});

test("G3-02d a busy or approval-waiting target still receives the queued prompt", async () => {
  for (const busy of [true, false]) {
    const h = harness();
    h.port.snapshots.set("agent-assistant", { archived: false, busy });
    assert.deepEqual((await h.run()).result, { status: "confirmed" });
    assert.equal(h.port.sends.length, 1);
  }
});

test("G3-02e a missing or archived target is refused before any submit or receipt", async () => {
  for (const snapshot of [null, { archived: true, busy: false }]) {
    const h = harness();
    h.port.snapshots.set("agent-assistant", snapshot);
    h.cards.hasThrow = true;
    const out = await h.run();
    assert.deepEqual(out.result, { status: "rejected", code: "AGENT_GONE", retryAfterMs: null });
    assert.equal(out.text, "这个 agent 已不可用，请选择其他 agent。");
    assert.equal(h.port.sends.length, 0);
    assert.equal(h.cards.sent.length, 0);
    assert.deepEqual(h.store.get().gTransferRequests ?? [], []);
  }
});

test("G3-02f an unreachable target is a definite PASEO_UNAVAILABLE rejection with no intent record", async () => {
  const h = harness();
  h.port.hasSnapshotError = true;
  h.port.snapshotError = Error("DAEMON_CONNECTION_LOST");
  h.cards.hasThrow = true;
  const out = await h.run();
  assert.deepEqual(out.result, { status: "rejected", code: "PASEO_UNAVAILABLE", retryAfterMs: null });
  assert.equal(out.text, "无法连接 Paseo，请检查主机连接后重试。");
  assert.equal(h.port.sends.length, 0);
  assert.equal(h.cards.sent.length, 0);
  assert.equal((h.store.get().gTransferRequests ?? []).length, 0);

  const broken = harness();
  broken.port.hasSnapshotError = true;
  broken.port.snapshotError = "boom";
  assert.deepEqual((await broken.run()).result, { status: "rejected", code: "INTERNAL", retryAfterMs: null });
  assert.equal(broken.port.sends.length, 0);
});

test("G3-03a the submit intent is persisted before the host call and confirmed afterwards", async () => {
  const h = harness();
  let duringSend: string[] | undefined;
  h.port.entered = () => {
    duringSend = (h.store.get().gTransferRequests ?? []).map(row => row.state.status);
  };
  const out = await h.run();
  assert.deepEqual(duringSend, ["started"]);
  assert.deepEqual(out.result, { status: "confirmed" });
  const rows = h.store.get().gTransferRequests ?? [];
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].state, { status: "confirmed" });
  assert.deepEqual(rows[0].scope, scopeFor());
  assert.equal(rows[0].fingerprint, fingerprint());
});

test("G3-03b replaying the same request reuses confirmed without a second submit or receipt", async () => {
  const h = harness();
  const first = await h.run();
  const second = await h.run();
  assert.deepEqual(first.result, { status: "confirmed" });
  assert.deepEqual(second.result, { status: "confirmed" });
  assert.equal(second.text, "已转给 助理");
  assert.equal(h.port.sends.length, 1);
  assert.equal(h.cards.sent.length, 1);
});

test("G3-03c the same request ID with changed text or route conflicts without submitting", async () => {
  const h = harness();
  await h.run();
  const changedText = await h.run("请处理！");
  assert.deepEqual(changedText.result, { status: "rejected", code: "G_REQUEST_CONFLICT", retryAfterMs: null });
  assert.equal(changedText.text, "该请求 ID 已用于不同输入，请核对原请求。");
  const changedRoute = await h.run("请处理", "q-to-coding");
  assert.deepEqual(changedRoute.result, { status: "rejected", code: "G_REQUEST_CONFLICT", retryAfterMs: null });
  assert.equal(h.port.sends.length, 1);
  assert.equal(h.cards.sent.length, 1);
});

test("G3-03d a started or uncertain record from an earlier life becomes uncertain without a resubmit", async () => {
  for (const state of [{ status: "started" as const }, { status: "uncertain" as const, code: "SEND_UNCERTAIN" as const, retryAfterMs: null }]) {
    const store = new MemoryStore({ gTransferRequests: [seeded(state)] });
    const h = harness({ store });
    const out = await h.run();
    assert.deepEqual(out.result, { status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null });
    assert.equal(out.text, "转交结果待核对，请先在 Paseo 查看，再决定是否重试。");
    assert.equal(h.port.sends.length, 0);
    assert.equal(h.cards.sent.length, 0);
    assert.deepEqual((store.get().gTransferRequests ?? [])[0].state, { status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null });
  }
});

test("G3-03e concurrent identical calls are queued and a changed input conflicts", async () => {
  const h = harness();
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  h.port.gate = gate.promise;
  h.port.entered = () => entered.resolve();
  const first = h.run();
  await entered.promise;
  assert.deepEqual((await h.run()).result, { status: "queued" });
  assert.deepEqual((await h.run("别的")).result, { status: "rejected", code: "G_REQUEST_CONFLICT", retryAfterMs: null });
  gate.resolve();
  assert.deepEqual((await first).result, { status: "confirmed" });
  assert.equal(h.port.sends.length, 1);
  assert.equal(h.cards.sent.length, 1);
});

test("G3-03f the request key separates app and binding generation", async () => {
  const rebind = { agentId: QUESTION.agentId, chatId: QUESTION.chatId, boundAt: "2026-05-05T00:00:00.000Z" };
  const h = harness();
  await h.run();
  h.current.session = ready([rebind, ASSISTANT]);
  h.current.manifest = {
    ...declaration,
    bindings: [{ bindingId: "question", ...rebind }, declaration.bindings[1]],
  };
  assert.deepEqual((await h.run()).result, { status: "confirmed" });
  assert.equal(h.port.sends.length, 2);
  assert.equal(h.port.sends[1].key, transferMessageId(scopeDigest(rebind), REQUEST_ID));

  const otherApp = harness();
  await otherApp.run();
  otherApp.current.session = ready([QUESTION, ASSISTANT], OTHER_APP);
  otherApp.current.manifest = { ...declaration, appId: OTHER_APP };
  assert.deepEqual((await otherApp.run()).result, { status: "confirmed" });
  assert.equal(otherApp.port.sends.length, 2);
  assert.equal((otherApp.store.get().gTransferRequests ?? []).length, 2);
});

test("G3-03g a full store only evicts a rejected record and otherwise refuses with G_BUSY", async () => {
  const full = Array.from({ length: 200 }, (_, n) => record(n + 1, n < 150
    ? { status: "confirmed" }
    : { status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null }));
  const h = harness({ store: new MemoryStore({ gTransferRequests: full }) });
  const out = await h.run();
  assert.deepEqual(out.result, { status: "rejected", code: "G_BUSY", retryAfterMs: null });
  assert.equal(out.text, "队列已满，请稍后重试。");
  assert.equal(h.port.sends.length, 0);
  assert.equal((h.store.get().gTransferRequests ?? []).length, 200);

  const evictable = [...full.slice(0, 199), record(999, { status: "rejected", code: "AGENT_GONE", retryAfterMs: null })];
  const evicting = harness({ store: new MemoryStore({ gTransferRequests: evictable }) });
  assert.deepEqual((await evicting.run()).result, { status: "confirmed" });
  const rows = evicting.store.get().gTransferRequests ?? [];
  assert.equal(rows.length, 200);
  assert.equal(rows.some(row => row.scope.requestId === requestId(999)), false);
  assert.equal(rows.at(-1)?.scope.requestId, REQUEST_ID);
  assert.deepEqual(rows.at(-1)?.target, { agentId: "agent-assistant", label: "助理" });
});

test("G3-04a a confirmed transfer sends one receipt card with the target name and stable UUID", async () => {
  const zh = harness();
  await zh.run();
  assert.deepEqual(zh.cards.sent, [{
    chatId: "oc_question",
    card: renderTransferCard("已转给 助理"),
    uuid: transferCardUuid(scopeDigest()),
  }]);
  assert.equal(zh.cards.sent[0].uuid.startsWith("g3c:"), true);
  assert.equal(zh.cards.sent[0].uuid.length, 36);
  await zh.run();
  assert.equal(zh.cards.sent.length, 1);

  const en = harness({ locale: "en" });
  const out = await en.run();
  assert.equal(out.text, "Transferred to 助理");
  assert.deepEqual(en.cards.sent[0].card, renderTransferCard("Transferred to 助理"));
});

test("G3-04b rejected and uncertain outcomes use their own copy and never send a receipt", async () => {
  const uncertain = harness();
  uncertain.port.outcome = "uncertain";
  const result = await uncertain.run();
  assert.deepEqual(result.result, { status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null });
  assert.equal(result.text, "转交结果待核对，请先在 Paseo 查看，再决定是否重试。");
  assert.equal(uncertain.cards.sent.length, 0);
  assert.deepEqual((uncertain.store.get().gTransferRequests ?? [])[0].state,
    { status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null });

  const duplicate = harness();
  duplicate.port.outcome = "duplicate";
  const conflict = await duplicate.run();
  assert.deepEqual(conflict.result, { status: "rejected", code: "G_REQUEST_CONFLICT", retryAfterMs: null });
  assert.equal(duplicate.cards.sent.length, 0);

  const unconfigured = harness({ manifest: null });
  const missing = await unconfigured.run();
  assert.deepEqual(missing.result, { status: "rejected", code: "NOT_CONFIGURED", retryAfterMs: null });
  assert.equal(unconfigured.port.sends.length, 0);
});

test("G3-04c a failed receipt keeps the truthful confirmed result and logs one diagnostic", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const h = harness();
  h.cards.result = { kind: "rejected", code: "FEISHU_REJECTED" };
  const out = await h.run();
  assert.deepEqual(out.result, { status: "confirmed" });
  assert.equal(h.cards.sent.length, 1);
  assert.deepEqual(warn.mock.calls.map(call => call.arguments[1]), ["FEISHU_REJECTED"]);
  assert.deepEqual(warn.mock.calls[0].arguments[2], { operation: "g3.transferCard" });

  const thrown = harness();
  thrown.cards.hasThrow = true;
  thrown.cards.throwValue = new UserFacingError("STOPPED");
  assert.deepEqual((await thrown.run()).result, { status: "confirmed" });
  assert.deepEqual(warn.mock.calls.at(-1)?.arguments[1], "STOPPED");

  const broken = harness();
  broken.cards.hasThrow = true;
  broken.cards.throwValue = "boom";
  assert.deepEqual((await broken.run()).result, { status: "confirmed" });
  assert.deepEqual(warn.mock.calls.at(-1)?.arguments[1], "INTERNAL");
});

test("G3-04d a rebind during the host call keeps the confirmation without a receipt in the old chat", async () => {
  const h = harness();
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  h.port.gate = gate.promise;
  h.port.entered = () => {
    h.current.session = ready([{ ...QUESTION, boundAt: "2026-06-06T00:00:00.000Z" }, ASSISTANT]);
    entered.resolve();
  };
  const running = h.run();
  await entered.promise;
  gate.resolve();
  const out = await running;
  assert.deepEqual(out.result, { status: "confirmed" });
  assert.equal(h.cards.sent.length, 0);
});

test("G3-01e a binding, app or generation change during the target check stops the submit", async () => {
  const cases: { change: () => ReturnType<typeof ready>; code: string }[] = [
    { change: () => ready([{ ...QUESTION, boundAt: "2026-07-07T00:00:00.000Z" }, ASSISTANT]), code: "G_NOT_AUTHORIZED" },
    { change: () => ready([QUESTION, ASSISTANT], OTHER_APP), code: "G_NOT_AUTHORIZED" },
    { change: () => ready([QUESTION, ASSISTANT], APP, 2), code: "STOPPED" },
  ];
  for (const { change, code } of cases) {
    const h = harness();
    h.port.snapshotEntered = () => { h.current.session = change(); };
    const out = await h.run();
    assert.deepEqual(out.result, { status: "rejected", code, retryAfterMs: null });
    assert.equal(h.port.sends.length, 0);
    assert.equal(h.cards.sent.length, 0);
  }
});

test("G3-03j a settled request replays before the current target slot is resolved", async () => {
  const store = new MemoryStore({ gTransferRequests: [seeded({ status: "confirmed" })] });
  const h = harness({ store, slots: { resolve: () => null } });
  const out = await h.run();
  assert.deepEqual(out.result, { status: "confirmed" });
  // A legacy row without the frozen target must not borrow any current label.
  assert.equal(out.text, "转交已确认");
  assert.equal(h.port.sends.length, 0);
  assert.equal(h.cards.sent.length, 0);
});

test("G3-08a non-Error throws after submission stay uncertain and are never retried", async () => {
  for (const value of ["boom", undefined, null]) {
    const h = harness();
    h.port.hasThrow = true;
    h.port.throwValue = value;
    const first = await h.run();
    assert.deepEqual(first.result, { status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null }, String(value));
    assert.equal(first.text, "转交结果待核对，请先在 Paseo 查看，再决定是否重试。");
    assert.deepEqual((h.store.get().gTransferRequests ?? [])[0].state,
      { status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null });
    const second = await h.run();
    assert.deepEqual(second.result, { status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null });
    assert.equal(h.port.sends.length, 1);
    assert.equal(h.cards.sent.length, 0);
  }
});

test("G3-08b a state write failure after acceptance keeps confirmed and blocks a resubmit", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const h = harness();
  h.store.failAt = 2;
  const out = await h.run();
  assert.deepEqual(out.result, { status: "confirmed" });
  assert.equal(h.cards.sent.length, 1);
  assert.deepEqual((h.store.get().gTransferRequests ?? [])[0].state, { status: "started" });
  assert.deepEqual(warn.mock.calls.map(call => call.arguments[1]), ["INTERNAL"]);
  assert.deepEqual(warn.mock.calls[0].arguments[2], { operation: "g3.transfer.settle" });
  const replay = await h.run();
  assert.deepEqual(replay.result, { status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null });
  assert.equal(h.port.sends.length, 1);
});

test("G3-08c an unavailable store before the submit rejects STOPPED without any external effect", async () => {
  const h = harness();
  h.store.failAt = 1;
  const out = await h.run();
  assert.deepEqual(out.result, { status: "rejected", code: "STOPPED", retryAfterMs: null });
  assert.equal(h.port.sends.length, 0);
  assert.equal(h.cards.sent.length, 0);
});

test("G3-08d simultaneous target and receipt failures report the target error once", async () => {
  const h = harness();
  h.port.snapshots.set("agent-assistant", { archived: true, busy: false });
  h.cards.hasThrow = true;
  const out = await h.run();
  assert.deepEqual(out.result, { status: "rejected", code: "AGENT_GONE", retryAfterMs: null });
  assert.equal(h.cards.sent.length, 0);
  assert.equal(h.port.sends.length, 0);
});


test("M5c transfer rejects an already role-owned target with no effect", async () => {
  const h = harness({ roleOwned: id => id === ASSISTANT.agentId });
  let snapshots = 0; h.port.snapshotEntered = () => { snapshots++; };
  const before = h.store.get();
  const out = await h.run();
  assert.deepEqual(out.result, { status: "rejected", code: "G_NOT_AUTHORIZED", retryAfterMs: null });
  assert.equal(snapshots, 0);
  assert.equal(h.store.updateCount, 0);
  assert.equal(h.port.sends.length, 0);
  assert.equal(h.cards.sent.length, 0);
  assert.deepEqual(h.store.get(), before);
});

test("M5c transfer rejects when target becomes role-owned during inspection", async () => {
  let occupied = false;
  const h = harness({ roleOwned: id => id === ASSISTANT.agentId && occupied });
  h.port.snapshotEntered = () => { occupied = true; };
  const before = h.store.get();
  const out = await h.run();
  assert.deepEqual(out.result, { status: "rejected", code: "G_NOT_AUTHORIZED", retryAfterMs: null });
  assert.equal(h.store.updateCount, 0);
  assert.equal(h.port.sends.length, 0);
  assert.equal(h.cards.sent.length, 0);
  assert.deepEqual(h.store.get(), before);
});


test("M5c transfer rejects ownership acquired at publication", async () => {
  let occupied = false;
  const h = harness({ roleOwned: id => id === ASSISTANT.agentId && occupied });
  h.store.beforePublish = () => { occupied = true; };
  const before = h.store.get();
  const out = await h.run();
  assert.deepEqual(out.result, { status: "rejected", code: "G_NOT_AUTHORIZED", retryAfterMs: null });
  assert.equal(h.port.sends.length, 0);
  assert.deepEqual(h.store.get(), before);
});


test("M5c role ownership after intent settles once and replays after restart", async () => {
  let occupied = false;
  const store = new MemoryStore({ bindings: [{ ...QUESTION, ownerOpenId: "ou_owner" }] });
  const h = harness({ store, roleOwned: id => id === ASSISTANT.agentId && occupied });
  const original = store.update.bind(store);
  store.update = async (...args) => {
    const result = await original(...args);
    occupied = true;
    return result;
  };
  const before = store.get();
  const result = await h.run();
  assert.deepEqual(result.result, { status: "rejected", code: "G_NOT_AUTHORIZED", retryAfterMs: null });
  assert.equal(h.port.sends.length, 0);
  assert.equal(h.cards.sent.length, 0);
  assert.deepEqual(store.get().bindings, before.bindings);
  assert.deepEqual(store.get().roleFollow, before.roleFollow);
  const expected = [{ scope: scopeFor(), fingerprint: fingerprint(),
    state: { status: "rejected", code: "G_NOT_AUTHORIZED", retryAfterMs: null },
    target: { agentId: ASSISTANT.agentId, label: declaration.roleSlots[1]!.displayName }, refusal: "ROLE_OWNED" }];
  assert.deepEqual(store.get().gTransferRequests, expected);
  store.update = original;
  occupied = false;
  const restarted = harness({ store, roleOwned: () => false });
  const replay = await restarted.run();
  assert.deepEqual(replay.result, result.result);
  assert.equal(replay.text, result.text);
  assert.equal(restarted.port.sends.length, 0);
  assert.equal(restarted.cards.sent.length, 0);
  assert.deepEqual(store.get().gTransferRequests, expected);
  assert.deepEqual(store.get().bindings, before.bindings);
  assert.deepEqual(store.get().roleFollow, before.roleFollow);
});
