import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GCardTemplateV1Schema } from "../../../shared/g-cards.ts";
import { renderExtensionCard } from "../../../server/core/extension-card.ts";
import { loadGCardRegistry } from "../../../server/extensions/registry.ts";
import { createF7SendController } from "../../../server/f7/send.ts";
import { createGCardSender } from "../../../server/extensions/send.ts";
import { createSharedCardBudget } from "../../../server/extensions/budget.ts";
import {
  appId, binding, buttonValue, declaration, harness, ownerOpenId, readySession, roadmapEvent,
  taskEvent, type Harness,
} from "./fixtures.ts";

const signal = new AbortController().signal;

function sleep(ms = 5) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function flush(condition: () => boolean, label: string) {
  for (let i = 0; i < 200; i++) {
    if (condition()) return;
    await sleep();
  }
  assert.fail(label);
}

async function command(h: Harness, controller = h.controller, text = "roadmap", abort = signal) {
  const match = controller.matchCommand({ text, appId, binding: h.store.state.bindings[0] });
  assert.ok(match, "command declared");
  await controller.openCommand(match, abort);
}

async function overview(h: Harness = harness()) {
  await h.controller.deliver(roadmapEvent(1), signal);
  await command(h);
  return h;
}

function click(h: Harness, extra: Record<string, unknown> = {}) {
  const instance = (h.store.state.gCardInstances ?? [])[0];
  const card = h.sender.sends.find(send => JSON.stringify(send.card).includes('"gc":1'));
  assert.ok(card, "overview card");
  return {
    operatorOpenId: ownerOpenId,
    chatId: instance.chatId,
    messageId: instance.messageId!,
    value: buttonValue(card.card),
    ...extra,
  };
}

function changed(rev: number, text = "changed") {
  const event = roadmapEvent(rev);
  event.payload.views[0].sections[0].items[0] = text;
  return event;
}

function gateMethod(target: Record<string, any>, name: string, sequence = 1) {
  const original = target[name].bind(target);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let count = 0;
  target[name] = async (...args: unknown[]) => {
    if (++count === sequence) {
      entered.resolve();
      await resume.promise;
    }
    return original(...args);
  };
  return { entered: entered.promise, resume: resume.resolve };
}

test("G4-R01 callbacks use the current template binding and app", async () => {
  const h = await overview();
  const action = click(h);
  const registry = structuredClone(declaration);
  registry.cards[0].binding.boundAt = "2026-02-01T00:00:00.000Z";
  const next = harness({ seed: h.store.get(), registry });
  const ack = await next.controller.action(action, appId);
  assert.match((ack as any).toast.content, /out of date/i);
  assert.equal(next.sender.sends.length, 0);
});

test("G4-R02 never deletes a pin recreated or held by another operator", async () => {
  const h = await overview();
  const instance = (h.store.state.gCardInstances ?? [])[0];
  assert.equal(instance.pin, "pinned");
  h.store.state.gCardPins = [{
    appId, templateId: "coding.roadmap", agentId: binding.agentId, chatId: binding.chatId,
    boundAt: binding.boundAt, messageId: instance.messageId!, at: "2026-01-01T00:00:00.000Z",
    operatorId: "bot", operatorIdType: "open_id", createTime: "2026-01-01T00:00:00.000Z", state: "confirmed",
  }];
  h.sender.pinItems = [{
    messageId: instance.messageId!, operatorId: "ou_other", operatorIdType: "open_id",
    createTime: "2026-01-01T00:00:30.000Z", own: false,
  }];
  h.sender.patchOutcomes.push({ kind: "rejected", code: "FEISHU_230020" });
  assert.equal(await h.controller.deliver(changed(2), signal), "accepted");
  h.advance(60_000);
  await command(h);
  assert.ok(!h.sender.unpinCalls.includes(instance.messageId!), "foreign pin must stay");
  assert.ok(h.sender.pinned.has(instance.messageId!));
});

test("G4-R03 one callback delivery never sends a second detail after restart", async () => {
  const h = await overview();
  const action = click(h, { deliveryId: "evt-delivery-1" });
  h.advance(60_000);
  const ack = await h.controller.action(action as never, appId);
  assert.match((ack as any).toast.content, /opening/i);
  await flush(() => h.sender.sends.length === 2, "first detail sent");
  const first = h.sender.sends.at(-1)!;
  await h.controller.stop();
  const next = h.restart();
  h.advance(60_000);
  const replay = await next.action(action as never, appId);
  await sleep(20);
  assert.equal(h.sender.sends.length, 2, "replayed delivery did not send another card");
  assert.match((replay as any).toast.content, /opening|out of date/i);
  assert.equal(h.sender.sends.at(-1)!.uuid, first.uuid);
});

test("G4-R04 rejects expired data and queued callbacks that lost their version", async () => {
  const expired = await overview();
  const old = click(expired);
  expired.advance(24 * 60 * 60 * 1000);
  const ack = await expired.controller.action(old, appId);
  assert.match((ack as any).toast.content, /out of date/i);
  assert.equal(expired.sender.sends.length, 1);

  const h = await overview();
  const action = click(h);
  const gate = gateMethod(h.sender, "patch", 1);
  const event = roadmapEvent(2);
  event.payload.views[0].sections[0].items[0] = "OVERVIEW_REVISION_2";
  event.payload.views[1].sections[0].items[0] = "DETAIL_REVISION_2";
  const running = h.controller.deliver(event, signal);
  await gate.entered;
  await h.controller.action(action, appId);
  gate.resume();
  await running;
  await sleep(20);
  assert.ok(!JSON.stringify(h.sender.sends.at(-1)!.card).includes("DETAIL_REVISION_2"),
    "detail must not use queued revision 2");
});

test("G4-R05 a rate-limited detail click reports busy instead of opening", async () => {
  const h = await overview();
  h.sender.reserveOutcome = { kind: "rate_limited", retryAfterMs: 60_000 };
  const ack = await h.controller.action(click(h), appId);
  assert.match((ack as any).toast.content, /too often|frequent/i);
  assert.equal(h.sender.sends.length, 1);
});

test("G4-R06 a newer revision leaves the frozen unknown send available for reconciliation", async () => {
  const h = harness();
  await h.controller.deliver(roadmapEvent(1), signal);
  h.sender.sendOutcomes.push({ kind: "unknown" });
  await command(h);
  const intent = (h.store.state.gCardSends ?? [])[0];
  assert.ok(intent);
  assert.equal(typeof intent.card, "string", "intent freezes the rendered card");
  await h.controller.deliver(changed(2), signal);
  const next = h.restart();
  await command(h, next);
  assert.equal(h.sender.sends.length, 1);
  const [first] = h.sender.sends;
  assert.equal(first.uuid, intent.uuid);
  assert.equal(JSON.stringify(first.card), intent.card);
  assert.equal(buttonValue(first.card).x, intent.token);
  assert.deepEqual(h.store.state.gCardSends, [intent]);
});

test("G4-R07 stale data after eviction never lowers the instance version", async () => {
  const h = await overview();
  assert.equal(await h.controller.deliver(changed(4), signal), "accepted");
  const views = roadmapEvent(1).payload.views;
  h.store.state.gCardData = Array.from({ length: 200 }, (_, index) => ({
    appId,
    templateId: "coding.roadmap",
    instanceKey: `unused-${index}`,
    agentId: binding.agentId,
    chatId: binding.chatId,
    boundAt: binding.boundAt,
    revision: 1,
    terminal: false,
    views: structuredClone(views),
    expiresAt: "2026-01-02T00:00:00.000Z",
    updatedAt: new Date(Date.parse("2026-01-01T00:01:00.000Z") + index).toISOString(),
  }));
  const replay = await h.controller.deliver(roadmapEvent(1), signal);
  assert.ok(replay === "ignored" || replay === "accepted", replay);
  await command(h);
  const instance = (h.store.state.gCardInstances ?? [])[0];
  assert.ok(instance.contentVersion >= 4, `contentVersion ${instance.contentVersion}`);
  for (const patch of h.sender.patches) {
    assert.ok(Number(buttonValue(patch.card).v) >= 4, "no PATCH below the high-water version");
  }
});

test("G4-R08 a known-unsent event can retry and terminal history never creates a card", async () => {
  const h = harness();
  h.sender.sendOutcomes.push({ kind: "rate_limited", retryAfterMs: 60_000 });
  assert.equal(await h.controller.deliver(taskEvent("task-rate", 1), signal), "accepted");
  assert.equal((h.store.state.gCardInstances ?? []).length, 0);
  h.advance(60_000);
  assert.equal(await h.controller.deliver(taskEvent("task-rate", 1), signal), "accepted");
  assert.equal((h.store.state.gCardInstances ?? []).length, 1);
  assert.equal(h.sender.completedSends, 2);

  const history = harness();
  assert.equal(await history.controller.deliver(taskEvent("historical", 1, true), signal), "accepted");
  assert.equal(history.sender.sends.length, 0);
});

test("G4-R09 an aborted command does not POST after its intent write", async () => {
  const h = harness();
  await h.controller.deliver(roadmapEvent(1), signal);
  const gate = gateMethod(h.store as unknown as Record<string, any>, "update", 1);
  const abort = new AbortController();
  const running = command(h, h.controller, "roadmap", abort.signal);
  await gate.entered;
  abort.abort();
  gate.resume();
  await running;
  assert.equal(h.sender.sends.length, 0);
});

test("G4-R10 a pending pin intent survives an unknown confirmation", async () => {
  const h = harness();
  let lists = 0;
  const original = h.sender.listPins.bind(h.sender);
  h.sender.listPins = async () => (++lists === 2 ? { kind: "unknown" } : original());
  await h.controller.deliver(roadmapEvent(1), signal);
  await command(h);
  const instance = (h.store.state.gCardInstances ?? [])[0];
  assert.equal(instance.pin, "unconfirmed");
  const intent = (h.store.state.gCardPins ?? [])[0];
  assert.ok(intent, "pin intent is persisted before creation");
  assert.equal(intent.messageId, instance.messageId);
  const later = h.restart();
  await later.deliver(changed(2), signal);
  const recovered = (h.store.state.gCardPins ?? [])[0];
  assert.equal(recovered.state, "confirmed");
  assert.equal(recovered.operatorId, "bot");
});

test("G4-R11 F7 and G4 share one App send admission", async () => {
  const sends: string[] = [];
  const session = {
    ...readySession(),
    source: {
      isCardGroup: async () => true,
      sendCard: async (_chat: string, _card: object, uuid: string) => {
        sends.push(uuid);
        await sleep(30);
        return { kind: "sent" as const, messageId: `om_${sends.length}` };
      },
      sendGuardedCard: async (_chat: string, _card: object, uuid: string, guard: () => boolean) => {
        assert.ok(guard(), "authorized request");
        sends.push(uuid);
        return { kind: "dispatched" as const, result: { kind: "sent" as const, messageId: "om_g4" } };
      },
    },
  };
  const budget = createSharedCardBudget();
  const f7 = createF7SendController({
    nowMs: () => 0,
    readSession: () => session,
    getRegistry: () => ({
      version: 1,
      cards: [{
        id: "news.daily", appId, title: "News",
        binding: { agentId: binding.agentId, chatId: binding.chatId, boundAt: binding.boundAt },
        sections: [{ key: "headlines", label: "Headlines", maxItems: 2 }],
      }],
    }),
    renderCard: renderExtensionCard,
    budget,
  } as never);
  const g4 = createGCardSender({ nowMs: () => 0, readSession: () => session, budget } as never);
  void f7.send({
    agentId: binding.agentId,
    input: {
      cardId: "news.daily", requestId: "10000000-0000-4000-8000-000000000001",
      sections: [{ key: "headlines", items: ["Item"] }],
    },
  });
  void g4.send({ appId, binding, card: {}, uuid: "g4:review" });
  await sleep(10);
  assert.equal(sends.length, 1, "only one App send may be in flight");
});

test("G4-R12 the G6 consumer keeps the authorized target and rechecks its session", async () => {
  const h = harness();
  const views = [{
    key: "task",
    sections: [
      { key: "state", items: ["running"] },
      { key: "steps", items: ["one"] },
    ],
  }];
  const delivery = {
    appId,
    producerId: "card-producer",
    eventId: "evt-consume-1",
    type: "card-data",
    version: 1,
    expiresAt: "2026-01-02T00:00:00.000Z",
    receivedAt: "2026-01-01T00:00:00.000Z",
    destinationAlias: "cards",
    target: { kind: "binding" as const, bindingId: "coding" },
    binding: {
      bindingId: "coding", agentId: binding.agentId, chatId: binding.chatId, boundAt: binding.boundAt,
    },
    session: { appId, generation: 1, check: () => null },
    payload: {
      templateId: "coding.task", instanceKey: "task-consume", revision: 1, terminal: false, views,
    },
  };
  assert.equal(await h.controller.consume(delivery as never, signal), "settled");
  assert.equal(h.sender.sends.length, 1);
  assert.equal(h.sender.sends[0].binding.chatId, binding.chatId);

  const wrongTarget = {
    ...delivery,
    eventId: "evt-consume-2",
    binding: { ...delivery.binding, chatId: "oc_other" },
    payload: { ...delivery.payload, instanceKey: "task-wrong" },
  };
  assert.equal(await h.controller.consume(wrongTarget as never, signal), "settled");
  assert.equal(h.sender.sends.length, 1);

  const denied = {
    ...delivery,
    eventId: "evt-consume-3",
    payload: { ...delivery.payload, instanceKey: "task-denied" },
    session: { ...delivery.session, check: () => "G_NOT_AUTHORIZED" as const },
  };
  assert.equal(await h.controller.consume(denied as never, signal), "retry");
  assert.equal(h.sender.sends.length, 1);
});

test("G4-R13 templates require an interactive_cards capability grant", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "g4-caps-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, "plugin-data", "feishu-bots");
  await mkdir(join(root, "extensions"), { recursive: true });
  await writeFile(join(root, "extensions", "interactive-cards.v1.json"), JSON.stringify(declaration), "utf8");
  assert.equal((await loadGCardRegistry(root, undefined, { capabilities: true })).cards.length, 0,
    "missing capabilities disables templates");

  const capabilities = {
    version: 1, appId,
    bindings: [{ bindingId: "coding", agentId: binding.agentId, chatId: binding.chatId, boundAt: binding.boundAt }],
    roleSlots: [],
    capabilities: [{ bindingId: "coding", capability: "interactive_cards" }],
    routes: [],
    producers: [],
  };
  await writeFile(join(root, "extensions", "capabilities.v1.json"), JSON.stringify(capabilities), "utf8");
  assert.equal((await loadGCardRegistry(root, undefined, { capabilities: true })).cards.length, 3,
    "granted template loads");
});

test("G4-R14 zero-width text and lone surrogates are rejected before revision", async () => {
  const h = harness();
  const zero = changed(1);
  zero.payload.views[0].sections[0].items[0] = "\u200b";
  assert.equal(await h.controller.deliver(zero, signal), "invalid");
  const surrogate = changed(1);
  surrogate.payload.views[0].sections[0].items[0] = "\ud800";
  assert.equal(await h.controller.deliver(surrogate, signal), "invalid");
  assert.equal((h.store.state.gCardData ?? []).length, 0);
  assert.equal(GCardTemplateV1Schema.safeParse({
    ...declaration.cards[0], title: "\u200b",
  }).success, false);
});
