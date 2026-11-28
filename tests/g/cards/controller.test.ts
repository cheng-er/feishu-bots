import assert from "node:assert/strict";
import test from "node:test";
import type { CardAction } from "../../../server/core/types.ts";
import { buttonValue, harness, ownerOpenId, roadmapEvent, planEvent, taskEvent, binding, appId, otherAppId, readySession, type Harness } from "./fixtures.ts";

const signal = new AbortController().signal;

async function flush(condition: () => boolean, label: string) {
  for (let i = 0; i < 200; i++) {
    if (condition()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail(label);
}

async function command(h: Harness, text = "roadmap", controller = h.controller) {
  const current = h.store.state.bindings[0];
  const match = controller.matchCommand({ text, appId: current ? appId : appId, binding: current });
  assert.ok(match, "command is declared");
  await controller.openCommand(match, signal);
}

function overviewValue(h: Harness): Record<string, unknown> {
  const instance = (h.store.state.gCardInstances ?? [])[0];
  assert.ok(instance, "overview instance exists");
  const card = h.sender.sends.find(send => JSON.stringify(send.card).includes(`"${instance.instanceKey}"`) &&
    JSON.stringify(send.card).includes('"gc":1'));
  assert.ok(card, "overview card was sent");
  return buttonValue(card.card);
}

function click(h: Harness, value: Record<string, unknown>, overrides?: {
  operator?: string; chatId?: string; messageId?: string;
}): CardAction {
  const instance = (h.store.state.gCardInstances ?? [])[0];
  return {
    operatorOpenId: overrides?.operator ?? ownerOpenId,
    chatId: overrides?.chatId ?? instance.chatId,
    messageId: overrides?.messageId ?? instance.messageId!,
    value,
  };
}

test("G4-03 resolves only exact declared aliases for the bound owner", async () => {
  const h = harness();
  assert.ok(h.controller.matchCommand({ text: "roadmap", appId, binding }));
  assert.ok(h.controller.matchCommand({ text: " roadmap ", appId, binding }));
  assert.ok(h.controller.matchCommand({ text: "roadmap-detail", appId, binding }));
  assert.ok(h.controller.matchCommand({ text: "plan", appId, binding }));
  assert.equal(h.controller.matchCommand({ text: "hello", appId, binding }), null);
  assert.equal(h.controller.matchCommand({ text: "roadmap", appId: otherAppId, binding }), null);
  assert.equal(h.controller.matchCommand({ text: "roadmap", appId, binding: { ...binding, chatId: "oc_other" } }), null);
  assert.equal(h.controller.matchCommand({ text: "roadmap", appId, binding: { ...binding, boundAt: "2026-02-01T00:00:00.000Z" } }), null);
});

test("G4-03 a command without approved data only prompts and creates no job or card", async () => {
  const h = harness();
  await command(h);
  assert.equal(h.sender.sends.length, 1);
  assert.match(JSON.stringify(h.sender.sends[0].card), /out of date/);
  assert.deepEqual(h.store.state.gCardInstances ?? [], []);
  assert.equal(h.store.state.jobs.length, 0);
});

test("G4-03 the overview command sends the declared view and repeats PATCH the same instance", async () => {
  const h = harness();
  assert.equal(await h.controller.deliver(roadmapEvent(1), signal), "accepted");
  assert.equal(h.sender.sends.length, 0, "data alone does not create a command-opened card");
  await command(h);
  assert.equal(h.sender.sends.length, 1);
  const card = h.sender.sends[0].card as any;
  assert.equal(card.header.title.content, "Synthetic roadmap overview");
  assert.equal(card.body.elements[0].text.content, "Goal");
  assert.equal(card.body.elements[1].text.content, "• Deliver synthetic overview");
  assert.equal(h.store.state.jobs.length, 0);
  const instance = (h.store.state.gCardInstances ?? [])[0];
  assert.equal(instance.messageId, "om_sent_1");
  assert.equal(instance.contentVersion, 1);
  assert.equal(instance.view, "overview");

  h.advance(60_000);
  await command(h);
  assert.equal(h.sender.patches.length, 0, "identical command content is skipped");
  assert.equal(h.sender.sends.length, 1);
});

test("G4-03 a detail command and a detail-only template send declared detail views", async () => {
  const h = harness();
  await h.controller.deliver(roadmapEvent(1), signal);
  await command(h);
  const before = h.sender.sends.length;
  h.advance(60_000);
  await command(h, "roadmap-detail");
  assert.equal(h.sender.sends.length, before + 1);
  assert.equal((h.sender.sends.at(-1)!.card as any).header.title.content, "Synthetic roadmap detail");
  assert.equal((h.store.state.gCardInstances ?? []).length, 1, "one-off detail is not an instance");

  await h.controller.deliver(planEvent(1), signal);
  h.advance(60_000);
  await command(h, "plan");
  assert.equal((h.sender.sends.at(-1)!.card as any).header.title.content, "Synthetic plan detail");
});

test("G4-03 stale or rebound bindings produce no external effect", async () => {
  const h = harness();
  await h.controller.deliver(roadmapEvent(1), signal);
  const match = h.controller.matchCommand({ text: "roadmap", appId, binding })!;
  h.advance(24 * 60 * 60 * 1000);
  await h.controller.openCommand(match, signal);
  assert.equal(h.sender.sends.length, 1, "expired data prompts instead of rendering");
  assert.match(JSON.stringify(h.sender.sends[0].card), /out of date/);

  const rebound = harness();
  await rebound.controller.deliver(roadmapEvent(1), signal);
  const stale = rebound.controller.matchCommand({ text: "roadmap", appId, binding })!;
  const nextBinding = { ...binding, boundAt: "2026-02-01T00:00:00.000Z" };
  rebound.store.state.bindings = [nextBinding];
  rebound.setSession(readySession([nextBinding]));
  await rebound.controller.openCommand(stale, signal);
  assert.equal(rebound.sender.sends.length, 0);
});

test("G4-04 acknowledges the detail click before sending and then posts in the same chat", async () => {
  const h = harness();
  await h.controller.deliver(roadmapEvent(1), signal);
  h.advance(60_000);
  await command(h);
  const value = overviewValue(h);
  const gate = Promise.withResolvers<void>();
  h.sender.sendGate = gate.promise;
  const before = h.sender.completedSends;
  const response = await h.controller.action(click(h, value), appId);
  assert.deepEqual(response, { toast: { type: "info", content: "Opening card…" } });
  assert.equal(h.sender.completedSends, before, "ACK resolved before the detail send completed");
  gate.resolve();
  await flush(() => h.sender.completedSends === before + 1, "detail send completed");
  assert.equal(h.sender.sends.at(-1)!.binding.chatId, binding.chatId);
  assert.equal((h.sender.sends.at(-1)!.card as any).header.title.content, "Synthetic roadmap detail");
});

test("G4-04 rejects every mismatched source card, chat, owner, binding, token and version", async () => {
  const scenarios: { name: string; overrides?: { operator?: string; chatId?: string; messageId?: string }; value?: (value: Record<string, unknown>) => Record<string, unknown>; text: string }[] = [
    { name: "message", overrides: { messageId: "om_other" }, text: "out of date" },
    { name: "chat", overrides: { chatId: "oc_other" }, text: "out of date" },
    { name: "owner", overrides: { operator: "ou_other" }, text: "Only the connected person" },
    { name: "token", value: value => ({ ...value, x: "c".repeat(32) }), text: "out of date" },
    { name: "version", value: value => ({ ...value, v: Number(value.v) + 1 }), text: "out of date" },
    { name: "view", value: value => ({ ...value, r: "detail" }), text: "out of date" },
    { name: "action", value: value => ({ ...value, a: "missing" }), text: "out of date" },
  ];
  for (const scenario of scenarios) {
    const h = harness();
    await h.controller.deliver(roadmapEvent(1), signal);
    h.advance(60_000);
    await command(h);
    const value = scenario.value ? scenario.value(overviewValue(h)) : overviewValue(h);
    const sends = h.sender.sends.length;
    const response = await h.controller.action(click(h, value, scenario.overrides), appId);
    assert.match((response as any).toast.content, new RegExp(scenario.text), scenario.name);
    assert.equal(h.sender.sends.length, sends, scenario.name);
  }
});

test("G4-05 rejects replayed, malformed and cross-channel callbacks", async () => {
  const h = harness();
  await h.controller.deliver(roadmapEvent(1), signal);
  h.advance(60_000);
  await command(h);
  const value = overviewValue(h);
  const sends = h.sender.sends.length;
  assert.deepEqual(await h.controller.action(click(h, value), appId), { toast: { type: "info", content: "Opening card…" } });
  await flush(() => h.sender.sends.length === sends + 1, "first detail sent");
  assert.match(((await h.controller.action(click(h, value), appId)) as any).toast.content, /out of date/);
  assert.equal(h.sender.sends.length, sends + 1);
  h.advance(30_001);
  assert.deepEqual(await h.controller.action(click(h, value), appId), { toast: { type: "info", content: "Opening card…" } });

  assert.equal(await h.controller.action({ ...click(h, value), value: { fb: 1, a: "x", n: "n", c: "allow" } }, appId), null);
  assert.match(((await h.controller.action({ ...click(h, value), value: { gc: 1 } }, appId)) as any).toast.content, /out of date/);
});

test("G4-06 PATCHes the same message, skips identical content and exposes rejected or unknown outcomes", async () => {
  const h = harness();
  await h.controller.deliver(roadmapEvent(1), signal);
  h.advance(60_000);
  await command(h);
  const messageId = (h.store.state.gCardInstances ?? [])[0].messageId;

  const changed = roadmapEvent(2, {
    views: [{
      key: "overview", sections: [
        { key: "goal", items: ["Deliver synthetic overview"] },
        { key: "progress", items: ["Declaration parsed", "Renderer wired", "PATCH verified"] },
      ],
    }, {
      key: "detail", sections: [
        { key: "goal", items: ["Deliver synthetic overview"] },
        { key: "steps", items: ["Parse declaration", "Render card", "Deliver detail"] },
      ],
    }],
  });
  assert.equal(await h.controller.deliver(changed, signal), "accepted");
  assert.equal(h.sender.patches.length, 1);
  assert.equal(h.sender.patches[0].messageId, messageId);
  assert.equal((h.store.state.gCardInstances ?? [])[0].contentVersion, 2);

  const same = roadmapEvent(3, { views: changed.payload.views });
  assert.equal(await h.controller.deliver(same, signal), "accepted");
  assert.equal(h.sender.patches.length, 1, "identical rendered content is skipped");
  assert.equal((h.store.state.gCardInstances ?? [])[0].revision, 3);
  assert.equal((h.store.state.gCardInstances ?? [])[0].contentVersion, 2);

  assert.equal(await h.controller.deliver(roadmapEvent(2, { views: changed.payload.views }), signal), "ignored");
  assert.equal(h.sender.patches.length, 1);

  h.sender.patchOutcomes.push({ kind: "rejected", code: "FEISHU_230020" });
  const rejected = roadmapEvent(4, {
    views: [{ key: "overview", sections: [
      { key: "goal", items: ["Deliver synthetic overview"] },
      { key: "progress", items: ["rejected path"] },
    ] }, ...changed.payload.views.slice(1)],
  });
  assert.equal(await h.controller.deliver(rejected, signal), "accepted");
  let instance = (h.store.state.gCardInstances ?? [])[0];
  assert.equal(instance.patch, "rejected");
  assert.equal(h.sender.sends.at(-1)!.card.body !== undefined, true);
  assert.match(JSON.stringify(h.sender.sends.at(-1)!.card), /out of date/);

  h.advance(60_000);
  h.sender.patchOutcomes.push({ kind: "unknown" });
  const unknown = roadmapEvent(5, {
    views: [{ key: "overview", sections: [
      { key: "goal", items: ["Deliver synthetic overview"] },
      { key: "progress", items: ["unknown path"] },
    ] }, ...changed.payload.views.slice(1)],
  });
  assert.equal(await h.controller.deliver(unknown, signal), "accepted");
  instance = (h.store.state.gCardInstances ?? [])[0];
  assert.equal(instance.patch, "unconfirmed");
  const patches = h.sender.patches.length;
  h.advance(60_000);
  await command(h);
  assert.equal(h.sender.patches.length, patches, "an unknown PATCH is not blindly repeated");
  instance = (h.store.state.gCardInstances ?? [])[0];
  assert.equal(instance.patch, "unconfirmed");
});

test("G4-06 a non-Error port throw settles as unknown and keeps the send intent", async () => {
  const h = harness();
  await h.controller.deliver(roadmapEvent(1), signal);
  h.advance(60_000);
  h.sender.send = async () => { throw undefined; };
  await command(h);
  assert.equal((h.store.state.gCardInstances ?? []).length, 0);
  assert.equal((h.store.state.gCardSends ?? []).length, 1);
  const intent = (h.store.state.gCardSends ?? [])[0];
  delete (h.sender as { send?: unknown }).send;
  h.advance(60_000);
  await command(h);
  assert.equal(h.sender.sends.length, 0, "the explicit command does not repeat an unknown POST");
  assert.equal((h.store.state.gCardInstances ?? []).length, 0);
  assert.deepEqual(h.store.state.gCardSends, [intent]);
});

test("G4-06 ignores events after rebinding or changing the app", async () => {
  const h = harness();
  await h.controller.deliver(roadmapEvent(1), signal);
  h.advance(60_000);
  await command(h);
  const patches = h.sender.patches.length;
  h.setSession(readySession([{ ...binding, boundAt: "2026-02-01T00:00:00.000Z" }]));
  assert.equal(await h.controller.deliver(roadmapEvent(2), signal), "ignored");
  h.setSession(readySession([{ ...binding }], otherAppId));
  assert.equal(await h.controller.deliver(roadmapEvent(3), signal), "ignored");
  assert.equal(h.sender.patches.length, patches);
});

test("G4-07 pins only after a full list, confirms the new pin, then removes only own old pins", async () => {
  const h = harness();
  await h.controller.deliver(roadmapEvent(1), signal);
  h.advance(60_000);
  await command(h);
  assert.deepEqual(h.sender.calls, ["send", "list", "pin", "list"]);
  assert.equal((h.store.state.gCardInstances ?? [])[0].pin, "pinned");
  assert.equal((h.store.state.gCardPins ?? []).length, 1);

  const first = (h.store.state.gCardInstances ?? [])[0];
  h.sender.pinned.add("om_foreign");
  h.sender.pinned.add("om_old");
  h.store.state.gCardPins = [
    ...(h.store.state.gCardPins ?? []),
    {
      appId, templateId: "coding.roadmap", agentId: binding.agentId, chatId: binding.chatId,
      boundAt: binding.boundAt, messageId: "om_old", at: "2026-01-01T00:00:00.000Z",
    },
  ];

  h.sender.patchOutcomes.push({ kind: "rejected", code: "FEISHU_230020" });
  const changed = roadmapEvent(2, {
    views: [{ key: "overview", sections: [
      { key: "goal", items: ["Deliver synthetic overview"] },
      { key: "progress", items: ["pin cleanup"] },
    ] }, ...roadmapEvent(1).payload.views.slice(1)],
  });
  assert.equal(await h.controller.deliver(changed, signal), "accepted");
  h.advance(60_000);
  h.sender.resetCalls();
  await command(h);
  assert.deepEqual(h.sender.calls, ["list", "send", "list", "pin", "list", "list", "unpin", "list", "unpin"]);
  assert.deepEqual([...h.sender.unpinCalls].sort(), ["om_old", first.messageId!].sort());
  const replacement = (h.store.state.gCardInstances ?? [])[0];
  assert.notEqual(replacement.messageId, first.messageId);
  assert.deepEqual([...h.sender.pinned].sort(), ["om_foreign", replacement.messageId!].sort());
  assert.deepEqual((h.store.state.gCardPins ?? []).map(pin => pin.messageId), [replacement.messageId!]);
});

test("G4-07 never re-pins the same version after a manual unpin and replaces on request", async () => {
  const h = harness();
  await h.controller.deliver(roadmapEvent(1), signal);
  h.advance(60_000);
  await command(h);
  const value = overviewValue(h);
  h.sender.pinned.clear();
  h.sender.resetCalls();
  h.advance(60_000);
  await command(h);
  const instance = (h.store.state.gCardInstances ?? [])[0];
  assert.equal(instance.manualUnpinVersion, 1);
  assert.equal(instance.pin, "none");
  assert.equal(h.sender.sends.length, 2, "the explicit command inserts a replacement card");
  assert.ok(!h.sender.calls.includes("pin"));
  assert.equal(buttonValue(h.sender.sends.at(-1)!.card).x, instance.token);
  assert.notEqual(value.v, undefined);
});

test("G4-07 keeps old pins when creation or confirmation fails and notices once", async () => {
  const h = harness();
  h.sender.pinResult = { kind: "rejected", code: "FEISHU_230020" };
  await h.controller.deliver(roadmapEvent(1), signal);
  h.advance(60_000);
  await command(h);
  const instance = (h.store.state.gCardInstances ?? [])[0];
  assert.equal(instance.pin, "unconfirmed");
  assert.equal((h.store.state.gCardPins ?? []).length, 0);
  assert.match(JSON.stringify(h.sender.sends.at(-1)!.card), /Could not confirm the pin/);
  assert.ok(!h.sender.calls.includes("unpin"));

  const second = harness();
  let lists = 0;
  second.sender.listPins = async () => {
    lists++;
    return { kind: "ok", messageIds: [] };
  };
  second.sender.pinned.add("om_old");
  second.store.state.gCardPins = [{
    appId, templateId: "coding.roadmap", agentId: binding.agentId, chatId: binding.chatId,
    boundAt: binding.boundAt, messageId: "om_old", at: "2026-01-01T00:00:00.000Z",
  }];
  await second.controller.deliver(roadmapEvent(1), signal);
  second.advance(60_000);
  await command(second);
  assert.equal((second.store.state.gCardInstances ?? [])[0].pin, "unconfirmed");
  assert.deepEqual(second.sender.unpinCalls, []);
  // The pending pin intent is kept for later ownership recovery (rework R10).
  assert.deepEqual((second.store.state.gCardPins ?? []).map(pin => pin.messageId).sort(),
    ["om_old", "om_sent_1"].sort());
});

test("G4-07 keeps both records when removing an old pin fails, and never rolls back the new pin", async () => {
  const h = harness();
  await h.controller.deliver(roadmapEvent(1), signal);
  h.advance(60_000);
  await command(h);
  const first = (h.store.state.gCardInstances ?? [])[0];
  h.store.state.gCardPins = [
    ...(h.store.state.gCardPins ?? []),
    {
      appId, templateId: "coding.roadmap", agentId: binding.agentId, chatId: binding.chatId,
      boundAt: binding.boundAt, messageId: "om_old", at: "2026-01-01T00:00:00.000Z",
    },
  ];
  h.sender.pinned.add("om_old");
  h.sender.unpinResult = { kind: "rejected", code: "FEISHU_230020" };
  h.sender.patchOutcomes.push({ kind: "rejected", code: "FEISHU_230020" });
  assert.equal(await h.controller.deliver(roadmapEvent(2, {
    views: [{ key: "overview", sections: [
      { key: "goal", items: ["Deliver synthetic overview"] },
      { key: "progress", items: ["unpin failure"] },
    ] }, ...roadmapEvent(1).payload.views.slice(1)],
  }), signal), "accepted");
  h.advance(60_000);
  await command(h);
  const replacement = (h.store.state.gCardInstances ?? [])[0];
  assert.notEqual(replacement.messageId, first.messageId);
  assert.equal(replacement.pin, "pinned");
  assert.deepEqual((h.store.state.gCardPins ?? []).map(pin => pin.messageId).sort(),
    ["om_old", first.messageId!, replacement.messageId!].sort());
  assert.ok(h.sender.pinned.has(replacement.messageId!));
  assert.ok(h.sender.pinned.has("om_old"));
});

test("G4-07 records a PATCH success and an unconfirmed pin together without dropping either", async () => {
  const h = harness();
  await h.controller.deliver(roadmapEvent(1), signal);
  h.advance(60_000);
  h.sender.pinListOverride = { kind: "unknown" };
  await command(h);
  const instance = (h.store.state.gCardInstances ?? [])[0];
  assert.equal(instance.patch, "ok");
  assert.equal(instance.pin, "unconfirmed");
  assert.equal(instance.notice?.reason, "pinUncertain");
});

test("G4-08 task cards keep one instance across create, change, terminal and restart replay", async () => {
  const h = harness();
  assert.equal(await h.controller.deliver(taskEvent("task-42", 1), signal), "accepted");
  assert.equal(h.sender.sends.length, 1);
  const messageId = (h.store.state.gCardInstances ?? [])[0].messageId;
  assert.equal((h.store.state.gCardInstances ?? [])[0].terminal, false);

  assert.equal(await h.controller.deliver(taskEvent("task-42", 2), signal), "accepted");
  assert.equal(h.sender.patches.at(-1)!.messageId, messageId);
  assert.equal(await h.controller.deliver(taskEvent("task-42", 3, true), signal), "accepted");
  assert.equal(h.sender.patches.at(-1)!.messageId, messageId);
  assert.equal((h.store.state.gCardInstances ?? [])[0].terminal, true);

  const restarted = h.restart();
  const patches = h.sender.patches.length;
  assert.equal(await restarted.deliver(taskEvent("task-42", 3, true), signal), "ignored");
  assert.equal(await restarted.deliver(taskEvent("task-42", 2), signal), "ignored");
  assert.equal(h.sender.patches.length, patches);
  assert.equal(await restarted.deliver(taskEvent("task-42", 4), signal), "accepted");
  assert.equal(h.sender.patches.at(-1)!.messageId, messageId);

  assert.equal(await restarted.deliver(taskEvent("task-43", 1), signal), "accepted");
  assert.equal(h.sender.sends.length, 2);
  assert.notEqual((h.store.state.gCardInstances ?? [])[1].messageId, messageId);
  assert.equal((h.store.state.gCardInstances ?? []).length, 2);
});

test("G4-08 does not batch-create cards for historical terminal replays", async () => {
  const h = harness();
  assert.equal(await h.controller.deliver(taskEvent("task-44", 5, true), signal), "accepted");
  assert.equal(h.sender.sends.length, 0);
  const data = (h.store.state.gCardData ?? []).find(row => row.instanceKey === "task-44");
  assert.equal(data?.revision, 5);
  assert.equal((h.store.state.gCardInstances ?? []).length, 0);
});
