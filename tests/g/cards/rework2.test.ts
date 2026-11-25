import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGCardsController, type GCardsController } from "../../../server/extensions/cards.ts";
import { createGCardSender } from "../../../server/extensions/send.ts";
import { createSharedCardBudget } from "../../../server/extensions/budget.ts";
import { createF7SendController } from "../../../server/f7/send.ts";
import { renderExtensionCard } from "../../../server/core/extension-card.ts";
import { loadGCardRegistry } from "../../../server/extensions/registry.ts";
import {
  appId, binding, buttonValue, declaration, harness, ownerOpenId, readySession, registrySnapshot,
  roadmapEvent, taskEvent, type Harness,
} from "./fixtures.ts";

const signal = new AbortController().signal;
const texts = () => ({
  cardOpening: "Opening card…",
  cardOutdated: "This card is out of date.",
  cardRateLimited: "Sending too often. Try again shortly.",
  pinUncertain: "Could not confirm the pin.",
  approvalForbidden: "Only the connected person can use this card.",
});

function sleep(ms = 10) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function until(condition: () => boolean, label: string) {
  for (let i = 0; i < 200; i++) {
    if (condition()) return;
    await sleep(5);
  }
  assert.fail(label);
}

async function command(h: Harness, controller = h.controller, text = "roadmap", abort = signal) {
  const match = controller.matchCommand({ text, appId, binding: h.store.state.bindings[0] });
  assert.ok(match, "declared command");
  await controller.openCommand(match, abort);
}

async function overview() {
  const h = harness();
  await h.controller.deliver(roadmapEvent(1), signal);
  await command(h);
  return h;
}

function click(h: Harness, deliveryId?: string) {
  const instance = (h.store.state.gCardInstances ?? [])[0];
  const card = h.sender.sends[0].card;
  return {
    operatorOpenId: ownerOpenId,
    chatId: instance.chatId,
    messageId: instance.messageId!,
    value: buttonValue(card),
    ...(deliveryId ? { deliveryId } : {}),
  };
}

function controllerFor(
  h: Harness,
  sender: ReturnType<typeof createGCardSender>,
  registry = registrySnapshot,
  session = readySession(),
  now = 60_000,
): GCardsController {
  return createGCardsController({
    store: () => h.store,
    registry: () => registry,
    sender,
    readSession: () => session,
    texts,
    clock: { now: () => new Date(Date.UTC(2026, 0, 1) + now).toISOString() },
    nowMs: () => now,
    random: () => "abcdef0123456789abcdef0123456789",
    log: () => {},
  });
}

function taskDelivery(key: string, revision: number, check: () => string | null) {
  return {
    appId,
    producerId: "card-producer",
    eventId: `evt-${key}-${revision}`,
    type: "card-data",
    version: 1,
    expiresAt: "2026-01-02T00:00:00.000Z",
    receivedAt: "2026-01-01T00:00:00.000Z",
    destinationAlias: "cards",
    target: { kind: "binding" as const, bindingId: "coding" },
    binding: { bindingId: "coding", agentId: binding.agentId, chatId: binding.chatId, boundAt: binding.boundAt },
    session: { appId, generation: 1, check },
    payload: taskEvent(key, revision).payload,
  };
}

test("G4-V01 detail POST rechecks the current template at the final synchronous guard", async () => {
  const h = await overview();
  const registry = structuredClone(registrySnapshot) as typeof registrySnapshot;
  const posts: string[] = [];
  const source = {
    isCardGroup: async () => {
      const next = structuredClone(registry.cards) as unknown as { binding: { boundAt: string } }[];
      next[0].binding.boundAt = "2026-02-01T00:00:00.000Z";
      (registry as { cards: typeof next }).cards = next;
      return true;
    },
    sendCard: async (_chat: string, _card: object, uuid: string) => {
      posts.push(uuid);
      return { kind: "sent" as const, messageId: "om_detail" };
    },
    sendGuardedCard: async (_chat: string, _card: object, uuid: string, beforePost: () => boolean) => {
      if (!beforePost()) return { kind: "cancelled_before_post" as const };
      posts.push(uuid);
      return { kind: "dispatched" as const, result: { kind: "sent" as const, messageId: "om_detail" } };
    },
  };
  const session = { ...readySession(), source };
  const real = createGCardSender({ readSession: () => session, nowMs: () => 60_000 });
  const c = controllerFor(h, real, registry, session);
  const ack = await c.action(click(h, "V01") as never, appId);
  await sleep(100);
  assert.match((ack as { toast: { content: string } }).toast.content, /opening/i);
  assert.equal(posts.length, 0, "revoked template must not POST");
  const record = (h.store.state.gCardActions ?? [])[0];
  assert.ok(record, "action record exists");
  assert.notEqual(record.state, "sent");
});

test("G4-V02 pin deletion rechecks the captured session and evidence in the delete segment", async () => {
  const h = await overview();
  h.sender.patchOutcomes.push({ kind: "rejected", code: "FEISHU_1" });
  const changed = roadmapEvent(2);
  changed.payload.views[0].sections[0].items[0] = "changed";
  assert.equal(await h.controller.deliver(changed, signal), "accepted");
  const store = h.store;
  const original = store.update.bind(store);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let gated = false;
  store.update = async mutator => {
    if (!gated && mutator.toString().includes("operatorId: item.operatorId")) {
      gated = true;
      entered.resolve();
      await release.promise;
    }
    return original(mutator);
  };
  const abort = new AbortController();
  const running = command(h, h.controller, "roadmap", abort.signal);
  await entered.promise;
  abort.abort();
  h.store.state.bindings = [{ ...binding, boundAt: "2026-02-01T00:00:00.000Z" }];
  release.resolve();
  await running;
  assert.deepEqual(h.sender.unpinCalls, [], "stale session must keep the old pin ledger");
});

test("G4-V03 no-delivery-ID replay persists lastAction and capacity refuses without eviction", async () => {
  const h = await overview();
  const action = click(h);
  await h.controller.action(action as never, appId);
  await until(() => h.sender.sends.length === 2, "first detail");
  assert.ok((h.store.state.gCardInstances ?? [])[0].lastAction, "lastAction is persisted");
  await h.controller.stop();
  h.advance(1);
  const next = h.restart();
  const replay = await next.action(action as never, appId);
  await sleep(20);
  assert.match((replay as { toast: { content: string } }).toast.content, /out of date/i);
  assert.equal(h.sender.sends.length, 2);

  const f = await overview();
  const now = "2026-01-01T00:00:00.000Z";
  f.store.state.gCardActions = Array.from({ length: 200 }, (_, index) => ({
    appId, deliveryId: `filler-${index}`, fingerprint: "a".repeat(64),
    messageId: "om_1", actionId: "detail", version: 1, state: "sent" as const,
    outMessageId: "om_out", at: now,
  }));
  const capacity = await f.controller.action(click(f, "overflow-delivery") as never, appId);
  assert.match((capacity as { toast: { content: string } }).toast.content, /too often|frequent/i);
  assert.equal(f.sender.sends.length, 1, "full delivery table refuses a new request");
});

test("G4-V04 explicit detail command obeys data expiry", async () => {
  const h = await overview();
  h.advance(24 * 60 * 60 * 1000);
  const match = h.controller.matchCommand({ text: "roadmap-detail", appId, binding: h.store.state.bindings[0] });
  assert.ok(match);
  await h.controller.openCommand(match, signal);
  assert.equal(h.sender.sends.length, 2, "only the expiry prompt is sent");
  assert.ok(!JSON.stringify(h.sender.sends.at(-1)!.card).includes("Synthetic roadmap detail"));
});

test("G4-V05 a reservation is released when the session disappears before send", async () => {
  const h = await overview();
  const budget = createSharedCardBudget();
  let session: unknown = readySession();
  const source = { isCardGroup: async () => true, sendCard: async () => ({ kind: "sent", messageId: "om_detail" }) };
  const readSession = () => session as ReturnType<typeof readySession>;
  const sender = createGCardSender({ readSession, nowMs: () => 0, budget });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = sender.send.bind(sender);
  sender.send = async input => {
    entered.resolve();
    await release.promise;
    return original(input) as never;
  };
  const c = controllerFor(h, sender, registrySnapshot, { ...readySession(), source } as never, 0);
  const pending = c.action(click(h, "V05") as never, appId);
  await entered.promise;
  session = { kind: "stopped" };
  release.resolve();
  await pending;
  await until(() => (h.store.state.gCardActions ?? []).some(row => row.state !== "started"), "action settled");
  const admission = budget.admit(appId, binding.chatId, 120_000, { globalMs: 10_000, chatMs: 60_000 });
  assert.equal(admission.kind, "ok", "reservation was released exactly once");
});

test("G4-V06 unknown effects only reconcile, never resend automatically", async () => {
  const h = harness();
  h.sender.sendOutcomes.push({ kind: "unknown" });
  assert.equal(await h.controller.consume(taskDelivery("task-unknown", 1, () => null) as never, signal), "uncertain");
  assert.equal(await h.controller.consume(taskDelivery("task-unknown", 2, () => null) as never, signal), "uncertain");
  assert.equal(h.sender.sends.length, 1, "no automatic second POST for a new revision");

  const f = await overview();
  f.sender.patchOutcomes.push({ kind: "unknown" });
  await f.controller.deliver(roadmapEvent(2), signal);
  const patches = f.sender.patches.length;
  await command(f);
  assert.equal(f.sender.patches.length, patches, "unknown PATCH is not blindly repeated");

  const legacy = harness();
  await legacy.controller.deliver(roadmapEvent(1), signal);
  legacy.sender.sendOutcomes.push({ kind: "unknown" });
  await command(legacy);
  const intent = (legacy.store.state.gCardSends ?? [])[0];
  for (const key of ["fingerprint", "card", "views", "terminal"]) delete (intent as Record<string, unknown>)[key];
  await legacy.controller.deliver(roadmapEvent(2), signal);
  await command(legacy, legacy.restart());
  assert.equal(legacy.sender.sends.length, 1, "an unprovable legacy intent is not resent");
});

test("G4-V07 a full version table refuses new instances instead of dropping old floors", async () => {
  const h = harness();
  const original = taskEvent("task-old", 1);
  await h.controller.deliver(original, signal);
  const old = (h.store.state.gCardVersions ?? [])[0];
  h.store.state.gCardData = [];
  h.store.state.gCardInstances = [];
  h.store.state.gCardVersions = [
    old,
    ...Array.from({ length: 999 }, (_, index) => ({ ...old, instanceKey: `fixture-${index}` })),
  ];
  const result = await h.controller.deliver(taskEvent("task-next", 1), signal);
  assert.ok(result === "accepted" || result === "ignored", result);
  assert.ok((h.store.state.gCardVersions ?? []).some(row => row.instanceKey === "task-old"),
    "old high-water record is retained");
  const posts = h.sender.sends.length;
  const replay = await h.restart().deliver({ ...original, eventId: "task-old-later" }, signal);
  assert.ok(replay === "ignored" || replay === "accepted", replay);
  assert.equal(h.sender.sends.length, posts, "old task is not re-created");
});

test("G4-V08 an unknown pin creation keeps the intent for reconciliation", async () => {
  const h = harness();
  const real = h.sender.pin.bind(h.sender);
  h.sender.pin = async (messageId: string) => {
    await real(messageId);
    return { kind: "unknown" };
  };
  await h.controller.deliver(roadmapEvent(1), signal);
  await command(h);
  const instance = (h.store.state.gCardInstances ?? [])[0];
  assert.equal(instance.pin, "unconfirmed");
  const intent = (h.store.state.gCardPins ?? [])[0];
  assert.ok(intent, "pin intent survives an unknown create");
  assert.equal(intent.messageId, instance.messageId);
  assert.ok(h.sender.pinned.has(instance.messageId!), "platform pin exists");
});

test("G4-V09 F7 keeps its own busy/conflict identity when a shared budget is injected", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const budget = createSharedCardBudget();
  const session = {
    ...readySession(),
    source: {
      isCardGroup: async () => true,
      sendCard: async () => {
        entered.resolve();
        await release.promise;
        return { kind: "sent" as const, messageId: "om_review" };
      },
    },
  };
  const f7 = createF7SendController({
    nowMs: () => 0,
    readSession: () => session,
    renderCard: renderExtensionCard,
    budget,
    getRegistry: () => ({
      version: 1,
      cards: [{
        id: "news.daily", appId, title: "News",
        binding: { agentId: binding.agentId, chatId: binding.chatId, boundAt: binding.boundAt },
        sections: [{ key: "headlines", label: "Headlines", maxItems: 2 }],
      }],
    }),
  });
  const submit = (text: string) => f7.send({
    agentId: binding.agentId,
    input: {
      cardId: "news.daily", requestId: "10000000-0000-4000-8000-000000000001",
      sections: [{ key: "headlines", items: [text] }],
    },
  });
  const first = submit("Original");
  await entered.promise;
  const same = await submit("Original");
  const changed = await submit("Changed");
  release.resolve();
  await first;
  assert.deepEqual([same.ok ? "ok" : same.code, changed.ok ? "ok" : changed.code],
    ["F7_BUSY", "F7_REQUEST_CONFLICT"]);
});

test("G4-V10 G6 session and expiry are rechecked after the awaited group lookup", async () => {
  const h = harness();
  let sessionValid = true;
  const posts: string[] = [];
  const source = {
    isCardGroup: async () => {
      sessionValid = false;
      return true;
    },
    sendGuardedCard: async (_chat: string, _card: object, uuid: string, beforePost: () => boolean) => {
      if (!beforePost()) return { kind: "cancelled_before_post" as const };
      posts.push(uuid);
      return { kind: "dispatched" as const, result: { kind: "sent" as const, messageId: "om_v10" } };
    },
  };
  const guardedSession = { ...readySession(), source };
  const sender = createGCardSender({ readSession: () => guardedSession, nowMs: () => 60_000 });
  const c = controllerFor(h, sender, registrySnapshot, guardedSession);
  const result = await c.consume(
    taskDelivery("task-v10", 1, () => sessionValid ? null : "G_NOT_AUTHORIZED") as never,
    signal,
  );
  assert.equal(result, "retry");
  assert.equal(posts.length, 0, "expired/session-invalid event must not POST");
});

test("G4-V11 a UTF-8 BOM in the declaration is rejected", async t => {
  const home = await mkdtemp(join(tmpdir(), "g4-bom-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, "plugin-data", "feishu-bots");
  await mkdir(join(root, "extensions"), { recursive: true });
  await writeFile(join(root, "extensions", "interactive-cards.v1.json"),
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(declaration))]));
  assert.equal((await loadGCardRegistry(root)).cards.length, 0);
});
