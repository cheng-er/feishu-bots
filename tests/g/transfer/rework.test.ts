import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createNoteSender } from "../../../server/cards/status-lane.ts";
import { createRateLimiter } from "../../../server/cards/rate-gate.ts";
import { messages } from "../../../server/i18n.ts";
import { createAgentPort } from "../../../server/paseo/agents.ts";
import { createTransferController } from "../../../server/transfer/controller.ts";
import { StateStore } from "../../../server/store/state-store.ts";
import { renderTransferCard, transferCardUuid, transferMessageId } from "../../../shared/g-transfer.ts";
import { gRequestKey } from "../../../shared/g-common.ts";
import type { PluginState } from "../../../shared/state.ts";
import { FakeClock } from "../../fakes/fake-clock.ts";
import {
  APP, ASSISTANT, FakeCards, FakeTransferPort, MemoryStore, OTHER_APP, QUESTION, REQUEST_ID,
  declaration, ready, record, requestId,
} from "./fakes.ts";

const owner = { ...QUESTION, ownerOpenId: "ou_rework_owner" };
const input = { requestId: REQUEST_ID, routeId: "to-assistant", text: "返工正文" };
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const deferred = () => Promise.withResolvers<void>();

function scope(appId = APP) {
  return {
    agentId: QUESTION.agentId, chatId: QUESTION.chatId, boundAt: QUESTION.boundAt,
    appId, operation: "transfer" as const, requestId: REQUEST_ID,
  };
}

function rig(options: {
  session?: ReturnType<typeof ready>;
  config?: typeof declaration;
  store?: MemoryStore | StateStore;
  agent?: FakeTransferPort | ReturnType<typeof adapter>["port"];
  slots?: { resolve(slotId: string): { slotId: string; agentId: string; displayName: string } | null };
  sendCard?: (chatId: string, card: object, uuid: string, signal: AbortSignal, beforePost: () => boolean) =>
    Promise<{ kind: "sent"; messageId: string } | { kind: "unknown" }>;
} = {}) {
  let session = options.session ?? ready([owner, ASSISTANT]);
  let config = options.config ?? declaration;
  const store = options.store ?? new MemoryStore();
  const agent = options.agent ?? new FakeTransferPort();
  const cards = new FakeCards();
  const controller = createTransferController({
    store,
    readSession: () => session,
    getDeclaration: () => config,
    agent,
    sendCard: options.sendCard
      ?? ((chatId, card, uuid, signal, beforePost) => cards.send(chatId, card, uuid, signal, beforePost)),
    texts: () => messages("zh-CN"),
    sha256,
    ...(options.slots ? { slots: options.slots } : {}),
  });
  const execute = (fields: Partial<typeof input> = {}, signal?: AbortSignal, agentId = QUESTION.agentId) =>
    controller.execute({ agentId, input: { ...input, ...fields }, signal });
  return {
    controller, store, agent, cards, execute,
    session: (value: ReturnType<typeof ready>) => { session = value; },
    config: (value: typeof declaration) => { config = value; },
  };
}

function adapter(hooks: {
  refresh?: (id: string) => Promise<unknown>;
  send?: (id: string, body: string, options: Record<string, unknown>) => Promise<unknown> | unknown;
} = {}) {
  const calls = { refresh: [] as string[], send: [] as { id: string; body: string; options: Record<string, unknown> }[] };
  const port = createAgentPort({
    receiptsSupported: () => true,
    api: {
      agents: {
        ref: (id: string) => ({
          refresh: async () => {
            calls.refresh.push(id);
            return hooks.refresh ? await hooks.refresh(id) : { agent: { id, status: "idle" } };
          },
          send: async (body: string, options: Record<string, unknown>) => {
            calls.send.push({ id, body, options });
            return hooks.send ? await hooks.send(id, body, options) : undefined;
          },
        }),
      },
    } as never,
  });
  return { calls, port };
}

async function interruptAdmission(interrupt: (f: ReturnType<typeof rig>, abort: AbortController) => void) {
  const entered = deferred();
  const open = deferred();
  const store = new MemoryStore();
  const update = store.update.bind(store);
  store.update = async mutator => {
    const state = await update(mutator);
    if (store.updateCount === 1) {
      entered.resolve();
      await open.promise;
    }
    return state;
  };
  const remote = adapter();
  const f = rig({ agent: remote.port, store });
  const abort = new AbortController();
  const pending = f.execute({}, abort.signal);
  await entered.promise;
  interrupt(f, abort);
  open.resolve();
  const outcome = await pending;
  return {
    result: outcome.result,
    sends: remote.calls.send.length,
    cards: f.cards.sent.length,
    state: (store.get().gTransferRequests ?? [])[0]?.state.status,
    refreshes: remote.calls.refresh.length,
  };
}

test("G3-R1a a cancel after the durable intent but before dispatch records a definite stop with no send", async () => {
  const row = await interruptAdmission((_f, abort) => abort.abort());
  assert.equal(row.sends, 0);
  assert.deepEqual(row.result, { status: "rejected", code: "STOPPED", retryAfterMs: null });
  assert.equal(row.state, "rejected");
  assert.equal(row.cards, 0);
  assert.equal(row.refreshes, 1);
});

test("G3-R1b the pre-dispatch guard stops an unbind, app swap or restart during the intent write", async () => {
  const rows = [];
  for (const [session, expected] of [
    [ready([]), "G_NOT_AUTHORIZED"],
    [ready([owner], OTHER_APP), "G_NOT_AUTHORIZED"],
    [ready([owner], APP, 2), "STOPPED"],
  ] as const) {
    rows.push({ ...(await interruptAdmission(f => f.session(session))), expected });
  }
  assert.deepEqual(rows.map(row => row.sends), [0, 0, 0]);
  assert.deepEqual(rows.map(row => row.result.code), ["G_NOT_AUTHORIZED", "G_NOT_AUTHORIZED", "STOPPED"]);
  assert.deepEqual(rows.map(row => row.state), ["rejected", "rejected", "rejected"]);
});

test("G3-R1c an initially cancelled call makes no snapshot request and no store write", async () => {
  const remote = adapter();
  const f = rig({ agent: remote.port });
  const outcome = await f.execute({}, AbortSignal.abort());
  assert.deepEqual(outcome.result, { status: "rejected", code: "STOPPED", retryAfterMs: null });
  assert.deepEqual(remote.calls.refresh, []);
  assert.deepEqual(remote.calls.send, []);
  assert.equal((f.store as MemoryStore).updateCount, 0);
});

test("G3-R1d a cancel during the target snapshot leaves no intent record and no send", async () => {
  const entered = deferred();
  const open = deferred();
  const remote = adapter({
    refresh: async id => {
      entered.resolve();
      await open.promise;
      return { agent: { id, status: "idle" } };
    },
  });
  const f = rig({ agent: remote.port });
  const abort = new AbortController();
  const pending = f.execute({}, abort.signal);
  await entered.promise;
  abort.abort();
  open.resolve();
  const outcome = await pending;
  assert.deepEqual(outcome.result, { status: "rejected", code: "STOPPED", retryAfterMs: null });
  assert.deepEqual(remote.calls.send, []);
  assert.equal((f.store as MemoryStore).updateCount, 0);
});

test("G3-R2a only rejected records are evictable and a full store refuses new requests", async () => {
  const rows = Array.from({ length: 200 }, (_, n) => record(n + 1, n < 100
    ? { status: "confirmed" }
    : n < 150 ? { status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null } : { status: "started" }));
  const full = rig({ store: new MemoryStore({ gTransferRequests: rows }) });
  const busy = await full.execute();
  assert.deepEqual(busy.result, { status: "rejected", code: "G_BUSY", retryAfterMs: null });
  assert.equal((full.agent as FakeTransferPort).sends.length, 0);
  assert.equal((full.store.get().gTransferRequests ?? []).length, 200);

  const withRejected = [...rows.slice(0, 199), record(999, { status: "rejected", code: "AGENT_GONE", retryAfterMs: null })];
  const evicting = rig({ store: new MemoryStore({ gTransferRequests: withRejected }) });
  assert.deepEqual((await evicting.execute()).result, { status: "confirmed" });
  const after = evicting.store.get().gTransferRequests ?? [];
  assert.equal(after.length, 200);
  assert.equal(after.some(row => row.scope.requestId === requestId(999)), false);
  assert.equal(after.at(-1)?.scope.requestId, REQUEST_ID);
  assert.deepEqual(after.at(-1)?.target, { agentId: "agent-assistant", label: "助理" });
});

test("G3-R2b a retained uncertain record replays uncertain after a slot change and never retargets", async t => {
  const path = await mkdtemp(join(tmpdir(), "g3-rework-state-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  let store = new StateStore({ root: path });
  try {
    await store.load();
    const remote = new FakeTransferPort();
    remote.outcome = "uncertain";
    const first = rig({ store, agent: remote });
    assert.equal((await first.execute()).result.status, "uncertain");
    await store.update(draft => {
      for (let i = 2; i <= 200; i++) draft.gTransferRequests!.push(record(i, { status: "confirmed" }));
    });
    remote.outcome = "accepted";
    const blocked = await first.execute({ requestId: requestId(201) });
    assert.deepEqual(blocked.result, { status: "rejected", code: "G_BUSY", retryAfterMs: null });
    assert.equal(remote.sends.length, 1);
    await store.close();

    store = new StateStore({ root: path });
    await store.load();
    const retry = rig({ store, agent: remote });
    const updated = structuredClone(declaration);
    updated.roleSlots.find(slot => slot.slotId === "assistant")!.agentId = "agent-assistant-new";
    retry.config(updated);
    const beforeReplay = store.get().gTransferRequests?.some(row => row.scope.requestId === REQUEST_ID);
    assert.equal(beforeReplay, true);
    const outcome = await retry.execute();
    assert.deepEqual(outcome.result, { status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null });
    assert.equal(remote.sends.filter(send => send.key.endsWith(REQUEST_ID)).length, 1);
  } finally {
    await store.close();
  }
});

test("G3-R3a a cancel after acceptance during settlement keeps confirmed and sends no receipt", async () => {
  const store = new MemoryStore();
  const entered = deferred();
  const open = deferred();
  const update = store.update.bind(store);
  store.update = async mutator => {
    const state = await update(mutator);
    if (store.updateCount === 2) {
      entered.resolve();
      await open.promise;
    }
    return state;
  };
  const abort = new AbortController();
  const f = rig({ store });
  const pending = f.execute({}, abort.signal);
  await entered.promise;
  abort.abort();
  open.resolve();
  const outcome = await pending;
  assert.deepEqual(outcome.result, { status: "confirmed" });
  assert.equal(f.cards.sent.length, 0);
  assert.equal(f.agent.sends.length, 1);
});

test("G3-R3b a rebind or cancel during the receipt rate-limit wait sends no card", async () => {
  const observed: { change: string; result: string; chats: string[] }[] = [];
  for (const change of ["rebind", "abort"] as const) {
    const entered = deferred();
    const cards = new FakeCards();
    const abort = new AbortController();
    const clock = new FakeClock();
    const limiter = createRateLimiter(clock);
    for (let i = 0; i < 5; i++) limiter.record();
    const waitForSlot = limiter.waitForSlot;
    limiter.waitForSlot = (...args) => {
      entered.resolve();
      return waitForSlot(...args);
    };
    const sender = createNoteSender({ sendCard: cards.send }, limiter);
    const f = rig({
      sendCard: (chatId, card, uuid, signal, beforePost) =>
        sender(chatId, card, uuid, signal, () => true, beforePost),
    });
    const pending = f.execute({}, abort.signal);
    await entered.promise;
    if (change === "rebind") {
      f.session(ready([{ ...owner, chatId: "oc_other", ownerOpenId: "ou_other", boundAt: "2026-01-02" }, ASSISTANT]));
    }
    clock.advance(1000);
    if (change === "abort") abort.abort();
    const outcome = await pending;
    observed.push({ change, result: outcome.result.status, chats: cards.sent.map(card => card.chatId) });
  }
  assert.deepEqual(observed.map(row => row.chats), [[], []]);
  assert.deepEqual(observed.map(row => row.result), ["confirmed", "confirmed"]);
});

test("G3-R4a a duplicate before the intent is durable is busy, not queued", async () => {
  const entered = deferred();
  const open = deferred();
  const remote = adapter({
    refresh: async id => {
      entered.resolve();
      await open.promise;
      return { agent: { id, status: "idle" } };
    },
  });
  const f = rig({ agent: remote.port });
  const abort = new AbortController();
  const pending = f.execute({}, abort.signal);
  let repeated!: Awaited<ReturnType<typeof f.execute>>;
  let conflict!: Awaited<ReturnType<typeof f.execute>>;
  let rows: unknown[] = [];
  try {
    await entered.promise;
    rows = f.store.get().gTransferRequests ?? [];
    repeated = await f.execute();
    conflict = await f.execute({ text: "changed" });
  } finally {
    abort.abort();
    open.resolve();
  }
  const original = await pending;
  assert.deepEqual(repeated.result, { status: "rejected", code: "G_BUSY", retryAfterMs: null });
  assert.equal(conflict.result.code, "G_REQUEST_CONFLICT");
  assert.equal(rows.length, 0);
  assert.deepEqual(original.result, { status: "rejected", code: "STOPPED", retryAfterMs: null });
  assert.equal(remote.calls.send.length, 0);
});

test("G3-R4b a replay during receipt transport returns the persisted confirmation", async () => {
  const entered = deferred();
  const open = deferred();
  const abort = new AbortController();
  const f = rig({
    sendCard: async () => {
      entered.resolve();
      await open.promise;
      return { kind: "sent", messageId: "om_rework" };
    },
  });
  const pending = f.execute({}, abort.signal);
  await entered.promise;
  const confirmed = (f.store.get().gTransferRequests ?? [])[0]?.state.status;
  abort.abort();
  const replay = await f.execute();
  open.resolve();
  const outcome = await pending;
  assert.equal(confirmed, "confirmed");
  assert.deepEqual(outcome.result, { status: "confirmed" });
  assert.deepEqual(replay.result, { status: "confirmed" });
  assert.equal(f.agent.sends.length, 1);
});

test("G3-R5a a definite host refusal is rejected with the failure copy", async () => {
  const remote = adapter({ send: () => { throw Error("sendAgentMessage rejected"); } });
  const f = rig({ agent: remote.port });
  const outcome = await f.execute();
  assert.deepEqual(outcome.result, { status: "rejected", code: "INTERNAL", retryAfterMs: null });
  assert.equal(outcome.text, "转交失败");
  assert.equal(remote.calls.send.length, 1);
  assert.equal(f.cards.sent.length, 0);
  assert.equal((f.store.get().gTransferRequests ?? [])[0]?.state.status, "rejected");
  const replay = await rig({ store: f.store, agent: remote.port }).execute();
  assert.deepEqual(replay.result, outcome.result);
  assert.equal(remote.calls.send.length, 1);
});

test("G3-R6a different request scopes derive different external message IDs and card UUIDs", async () => {
  const seen = new Map<string, string>();
  const remote = adapter({
    send: (id, body, options) => {
      const key = JSON.stringify([id, options.messageId]);
      if (seen.has(key) && seen.get(key) !== body) throw Error("agent_request_key_conflict");
      seen.set(key, body);
    },
  });
  const f = rig({ agent: remote.port });
  const question = await f.execute({ routeId: "q-to-coding", text: "question" });
  const assistant = await f.execute({ routeId: "to-coding", text: "assistant" }, undefined, ASSISTANT.agentId);
  assert.deepEqual(question.result, { status: "confirmed" });
  assert.deepEqual(assistant.result, { status: "confirmed" });
  assert.equal(remote.calls.send.length, 2);
  const [first, second] = remote.calls.send.map(call => String(call.options.messageId));
  assert.notEqual(first, second);
  assert.ok(remote.calls.send.every(call => String(call.options.messageId).length <= 128));
  assert.ok(first.endsWith(REQUEST_ID) && second.endsWith(REQUEST_ID));
  assert.equal(first, transferMessageId(sha256(gRequestKey(scope())), REQUEST_ID));
  assert.equal(f.cards.sent[0].uuid, transferCardUuid(sha256(gRequestKey(scope()))));
  assert.notEqual(f.cards.sent[0].uuid, f.cards.sent[1].uuid);
  assert.ok(f.cards.sent.every(card => String(card.uuid).length <= 50));
  assert.deepEqual(f.cards.sent.map(card => card.card), [
    renderTransferCard("已转给 编码"), renderTransferCard("已转给 编码"),
  ]);
});

test("G3-R7a a missing effective slot points at the transfer configuration", async () => {
  const f = rig({ slots: { resolve: () => null } });
  const outcome = await f.execute();
  assert.deepEqual(outcome.result, { status: "rejected", code: "NOT_CONFIGURED", retryAfterMs: null });
  assert.equal(outcome.text, "转交目标槽未配置，请检查 capabilities.v1.json。");
  assert.equal(f.agent.sends.length, 0);
});

test("G3-R9a a replay keeps the label frozen at the first settlement", async () => {
  const first = rig();
  const sent = await first.execute();
  assert.equal(sent.text, "已转给 助理");
  const restart = rig({ store: first.store, agent: first.agent });
  const updated = structuredClone(declaration);
  Object.assign(updated.roleSlots.find(slot => slot.slotId === "assistant")!, {
    agentId: "agent-assistant-new", displayName: "新助理",
  });
  restart.config(updated);
  const repeated = await restart.execute();
  assert.equal(repeated.text, sent.text);
  assert.equal(first.agent.sends.length, 1);
  assert.deepEqual((first.store.get().gTransferRequests ?? [])[0]?.target,
    { agentId: "agent-assistant", label: "助理" });
});

test("G3-R9b the first settlement freezes the resolved target and a started record never retargets", async () => {
  const entered = deferred();
  const open = deferred();
  const remote = adapter({
    send: async () => {
      entered.resolve();
      await open.promise;
    },
  });
  const f = rig({ agent: remote.port });
  const pending = f.execute({}, new AbortController().signal);
  await entered.promise;
  const frozen = (f.store.get().gTransferRequests ?? [])[0]?.target;
  open.resolve();
  await pending;
  assert.deepEqual(frozen, { agentId: "agent-assistant", label: "助理" });
  const before = remote.calls.send.length;

  const restart = rig({ store: f.store, agent: remote.port });
  const updated = structuredClone(declaration);
  updated.roleSlots.find(slot => slot.slotId === "assistant")!.agentId = "agent-assistant-new";
  restart.config(updated);
  const replay = await restart.execute();
  assert.deepEqual(replay.result, { status: "confirmed" });
  assert.equal(remote.calls.send.length, before);
});

test("G3-R2c a started record left by a prior process is uncertain and never retargets", async () => {
  const store = new MemoryStore({ gTransferRequests: [{
    scope: scope(), fingerprint: createHash("sha256").update(JSON.stringify(["transfer", "to-assistant", "返工正文"]), "utf8").digest("hex"),
    state: { status: "started" },
    target: { agentId: "agent-assistant", label: "助理" },
  }] });
  const f = rig({ store });
  const updated = structuredClone(declaration);
  updated.roleSlots.find(slot => slot.slotId === "assistant")!.agentId = "agent-assistant-new";
  f.config(updated);
  const outcome = await f.execute();
  assert.deepEqual(outcome.result, { status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null });
  assert.equal(f.agent.sends.length, 0);
});

test("G3-R5b other transport failures stay uncertain", async () => {
  for (const message of ["DAEMON_CONNECTION_LOST", "Timeout waiting for message", "fixture failure"]) {
    const remote = adapter({ send: () => { throw Error(message); } });
    const f = rig({ agent: remote.port });
    const outcome = await f.execute();
    assert.deepEqual(outcome.result, { status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null }, message);
  }
});

