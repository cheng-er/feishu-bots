import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { loadLark } from "../../server/channel/feishu/runtime-loader.ts";
import { createRuntime } from "../../server/runtime.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { preferences } from "../../shared/settings.ts";
import type { PluginState } from "../../shared/state.ts";
import { PluginStateSchema as Legacy5b6fe20StateSchema } from "../fixtures/m6b-5b6fe20-state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";
import { wireCardAction } from "../fakes/fake-lark.ts";
import { FakeG4Feishu, messageEvent } from "../g/cards/fake-feishu.ts";
import {
  appId, binding, buttonValue, declaration, ownerOpenId, roadmapEvent,
} from "../g/cards/fixtures.ts";
import { taskEvent as makeTaskEvent } from "../g/cards/fixtures.ts";

async function until(condition: () => boolean | Promise<boolean>, label: string, advance: () => void = () => {}) {
  for (let i = 0; i < 800; i++) {
    if (await condition()) return;
    advance();
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(label);
}

async function setup(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "feishu-g4-vertical-"));
  const root = join(home, "plugin-data", "feishu-bots");
  await mkdir(join(root, "extensions"), { recursive: true });
  await writeFile(join(root, "extensions", "interactive-cards.v1.json"), JSON.stringify(declaration), "utf8");
  await writeFile(join(root, "extensions", "capabilities.v1.json"), JSON.stringify({
    version: 1,
    appId,
    bindings: [{
      bindingId: "coding", agentId: binding.agentId, chatId: binding.chatId, boundAt: binding.boundAt,
    }],
    roleSlots: [],
    capabilities: [{ bindingId: "coding", capability: "interactive_cards" }],
    routes: [],
    producers: [],
  }), "utf8");
  await writeAppSecret(root, { appId, appSecret: "fixture" });
  const seed = new StateStore({ root });
  await seed.load();
  await seed.update(state => { state.bindings = [{ ...binding }]; });
  await seed.close();

  const clock = new FakeClock();
  const paseo = new FakePaseo(clock);
  const feishu = new FakeG4Feishu(clock, await loadLark());
  const settings = new FakeSettings();
  let monotonic = 0;
  t.mock.method(performance, "now", () => monotonic);
  const runtime = createRuntime({
    root,
    home,
    preferences: settings.registerSettings(preferences),
    connect: async () => paseo,
    feishu: feishu.deps,
    clock,
    approvals: true,
    statusCards: false,
  });
  t.after(async () => {
    await runtime.dispose();
    await rm(home, { recursive: true, force: true });
  });
  await runtime.start();
  return {
    home, root, clock, paseo, feishu, runtime,
    advance(ms: number) { monotonic += ms; clock.advance(ms); },
    state: async () => JSON.parse(await readFile(join(root, "state.json"), "utf8")) as PluginState,
    pinStatus: async (index = 0) => {
      const st = JSON.parse(await readFile(join(root, "state.json"), "utf8")) as PluginState;
      const inst = st.gCardInstances?.[index];
      if (!inst) return undefined;
      try {
        const cfg = JSON.parse(await readFile(join(root, "pin-needs-configuration.v1.json"), "utf8")) as {
          entries?: Array<{ appId: string; agentId: string; chatId: string; boundAt: string; templateId: string; instanceKey: string }>;
        };
        if (cfg.entries?.some(e =>
          e.appId === inst.appId && e.agentId === inst.agentId && e.chatId === inst.chatId &&
          e.boundAt === inst.boundAt && e.templateId === inst.templateId && e.instanceKey === inst.instanceKey
        )) return "needs_configuration";
      } catch {}
      return inst.pin;
    },
    waitFor: (condition: () => boolean | Promise<boolean>, label: string) =>
      until(condition, label, () => clock.advance(1000)),
  };
}

test("G4-09 drives the synthetic external data slice through the real runtime", async t => {
  const f = await setup(t);
  const deliver = (event: Parameters<typeof f.runtime.gCards.deliver>[0]) => f.runtime.gCards.deliver(event);

  assert.equal(await deliver(roadmapEvent(1)), "accepted");
  assert.equal(f.feishu.sent.length, 0, "command-opened templates wait for the bound command");

  await f.feishu.invokeMessage(messageEvent("m_cmd", "roadmap", binding.chatId, ownerOpenId, f.clock.now()));
  await until(() => f.feishu.sent.length === 1, "overview card delivered");
  await f.waitFor(async () => (await f.state()).gCardInstances?.[0]?.pin === "pinned", "overview pinned");
  assert.equal(f.paseo.calls.length, 0, "the command creates no Paseo job");
  assert.equal(f.feishu.sent[0].chatId, binding.chatId);
  assert.equal(f.feishu.sent[0].card.header.title.content, "Synthetic roadmap overview");
  assert.deepEqual(f.feishu.pinOps, ["list", "create", "list"]);
  assert.ok(f.feishu.chatPins(binding.chatId).has("om_1"));

  const changed = roadmapEvent(2, {
    views: [{
      key: "overview", sections: [
        { key: "goal", items: ["Deliver synthetic overview"] },
        { key: "progress", items: ["Declaration parsed", "Renderer wired", "PATCH verified"] },
      ],
    }, ...roadmapEvent(1).payload.views.slice(1)],
  });
  assert.equal(await deliver(changed), "accepted");
  assert.equal(f.feishu.patched.length, 1);
  assert.equal(f.feishu.patched[0].messageId, "om_1");
  assert.equal(f.feishu.sent.length, 1, "the new revision patches the same message");

  f.advance(60_000);
  const value = buttonValue(f.feishu.patched[0].card);
  const ack = await f.feishu.invokeAction(wireCardAction(value, {
    openId: ownerOpenId, chatId: binding.chatId, messageId: "om_1",
  }));
  assert.deepEqual(ack, { toast: { type: "info", content: "Opening card…" } });
  await until(() => f.feishu.sent.length === 2, "detail card delivered");
  assert.equal(f.feishu.sent[1].card.header.title.content, "Synthetic roadmap detail");
  assert.equal(f.paseo.calls.length, 0);

  const replay = await f.feishu.invokeAction(wireCardAction(value, {
    openId: ownerOpenId, chatId: binding.chatId, messageId: "om_1",
  }));
  assert.match(replay.toast.content, /out of date/);
  assert.equal(f.feishu.sent.length, 2);
  assert.equal(f.paseo.responds.length, 0, "card clicks never reach the approval channel");

  f.advance(60_000);
  const taskOne = makeTaskEvent("task-42", 1);
  assert.equal(await deliver(taskOne), "accepted");
  await until(() => f.feishu.sent.length === 3, "task card created");
  const taskMessage = f.feishu.sent[2].card;
  assert.equal(f.feishu.patched.length, 1);
  assert.equal(await deliver(makeTaskEvent("task-42", 2)), "accepted");
  assert.equal(f.feishu.patched.length, 2);
  assert.equal(f.feishu.patched[1].messageId, "om_3");
  assert.notEqual(JSON.stringify(f.feishu.patched[1].card), JSON.stringify(taskMessage));
  assert.equal(await deliver(makeTaskEvent("task-42", 3, true)), "accepted");
  assert.equal(f.feishu.patched[2].messageId, "om_3");

  await f.runtime.stop();
  await f.runtime.start();
  const patches = f.feishu.patched.length;
  assert.equal(await deliver(makeTaskEvent("task-42", 3, true)), "ignored");
  assert.equal(await deliver(makeTaskEvent("task-42", 2)), "ignored");
  assert.equal(f.feishu.patched.length, patches);
  f.advance(60_000);
  assert.equal(await deliver(makeTaskEvent("task-42", 4)), "accepted");
  assert.equal(f.feishu.patched.at(-1)!.messageId, "om_3");

  const state = await f.state();
  const tasks = (state.gCardInstances ?? []).filter(card => card.templateId === "coding.task");
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].terminal, false, "revision 4 reopens the terminal task card");

  f.paseo.finish = "permission";
  f.paseo.pendingPermissionsByAgent.set(binding.agentId, [
    { id: "fixture-permission", kind: "tool", name: "Bash", title: "Run ls", description: "List files" },
  ]);
  await f.feishu.invokeMessage(messageEvent("m_normal", "please run the task", binding.chatId, ownerOpenId, f.clock.now()));
  await f.waitFor(async () => (await f.state()).approvals[0]?.state === "open", "approval card opened");
  const approval = (await f.state()).approvals[0];
  await f.feishu.invokeAction(wireCardAction({ fb: 1, a: approval.id, n: approval.nonce, c: "allow" }, {
    openId: ownerOpenId, chatId: binding.chatId, messageId: approval.messageId!,
  }));
  await until(() => f.paseo.responds.length === 1, "approval reached Paseo");
  assert.deepEqual(f.paseo.responds[0].response, { behavior: "allow" });
});

test("G4-09 keeps unbound chats, other people and stale apps out of the card slice", async t => {
  const f = await setup(t);
  await f.runtime.gCards.deliver(roadmapEvent(1));
  await f.feishu.invokeMessage(messageEvent("m_other_chat", "roadmap", "oc_other", ownerOpenId, f.clock.now()));
  await f.feishu.invokeMessage(messageEvent("m_other_person", "roadmap", binding.chatId, "ou_other", f.clock.now()));
  await f.feishu.invokeMessage(messageEvent("m_normal_text", "hello there", binding.chatId, ownerOpenId, f.clock.now()));
  await f.waitFor(() => f.paseo.calls.length === 1, "normal text still reaches Paseo");
  assert.equal(f.feishu.sent.filter(card => card.uuid.startsWith("g4:")).length, 0);
  assert.equal((await f.state()).gCardInstances?.length ?? 0, 0);
});

test("M5b-R1-01 real pin list app_id confirms only its originating app", async t => {
  const f = await setup(t);
  f.feishu.pinOperatorId = appId;
  f.feishu.pinOperatorType = "app_id";
  assert.equal(await f.runtime.gCards.deliver(roadmapEvent(1)), "accepted");
  await f.feishu.invokeMessage(messageEvent("r1-pin", "roadmap", binding.chatId, ownerOpenId, f.clock.now()));
  await f.waitFor(async () => (await f.state()).gCardInstances?.[0]?.pin === "pinned", "app pin confirmed");
  const state = await f.state();
  assert.equal(state.gCardPins?.[0]?.operatorId, appId);
  assert.equal(state.gCardPins?.[0]?.operatorIdType, "app_id");
  assert.equal(state.gCardPins?.[0]?.messageId, "om_1");
});

test("M5b-R1-01b another app's pin is never adopted", async t => {
  const f = await setup(t);
  f.feishu.pinOperatorId = "cli_other_application";
  f.feishu.pinOperatorType = "app_id";
  assert.equal(await f.runtime.gCards.deliver(roadmapEvent(1)), "accepted");
  await f.feishu.invokeMessage(messageEvent("r1-other-pin", "roadmap", binding.chatId, ownerOpenId, f.clock.now()));
  await f.waitFor(async () => (await f.state()).gCardInstances?.[0]?.pin === "unconfirmed", "foreign pin is unconfirmed");
  assert.notEqual((await f.state()).gCardPins?.[0]?.state, "confirmed");
});

test("M5b-R1-02 pin permission rejections are separate from unknown results", async t => {
  for (const mode of ["list", "create", "timeout"] as const) {
    await t.test(mode, async child => {
      const f = await setup(child);
      if (mode === "list") f.feishu.pinListCode = 99991672;
      if (mode === "create") f.feishu.pinCreateCode = 99991672;
      if (mode === "timeout") f.feishu.pinListTimeout = true;
      assert.equal(await f.runtime.gCards.deliver(roadmapEvent(1)), "accepted");
      await f.feishu.invokeMessage(messageEvent(`r1-${mode}`, "roadmap", binding.chatId, ownerOpenId, f.clock.now()));
      await f.waitFor(async () => { const pin = (await f.state()).gCardInstances?.[0]?.pin; return pin !== undefined && pin !== "none"; }, "pin settled");
      assert.equal((await f.state()).gCardInstances?.[0]?.pin, "unconfirmed");
      Legacy5b6fe20StateSchema.parse(await f.state());
      assert.equal(await f.pinStatus(0), mode === "timeout" ? "unconfirmed" : "needs_configuration");
    });
  }
});

test("M5b-R2-01 compatibility pin permission denial keeps the original group warning", async t => {
  for (const mode of ["list", "create"] as const) {
    await t.test(mode, async child => {
      const f = await setup(child);
      if (mode === "list") f.feishu.pinListCode = 99991672;
      else f.feishu.pinCreateCode = 99991672;
      const push = f.feishu.sent.push.bind(f.feishu.sent);
      f.feishu.sent.push = (...messages) => {
        const count = push(...messages);
        if (count === 1) f.advance(65000);
        return count;
      };
      assert.equal(await f.runtime.gCards.deliver(roadmapEvent(1)), "accepted");
      const command = messageEvent(`r2-${mode}`, "roadmap", binding.chatId, ownerOpenId, f.clock.now());
      await f.feishu.invokeMessage(command);
      await f.waitFor(async () => {
        const pin = (await f.state()).gCardInstances?.[0]?.pin;
        return pin !== undefined && pin !== "none";
      }, "pin denial settled");
      const instance = (await f.state()).gCardInstances![0];
      assert.deepEqual(instance.notice, { reason: "pinUncertain", version: 1 });
      await f.waitFor(() => f.feishu.sent.length === 2, "original group warning sent");
      assert.equal(f.feishu.sent[0].card.header.title.content, "Synthetic roadmap overview");
      assert.equal(f.feishu.sent[1].chatId, binding.chatId);
      assert.equal(f.feishu.sent[1].card.body.elements[0].text.content, "Could not confirm the pin. Check the group’s pinned messages.");
      await f.feishu.invokeMessage(command);
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.equal(f.feishu.sent.length, 2, "redelivery does not repeat the warning");
    });
  }
});
