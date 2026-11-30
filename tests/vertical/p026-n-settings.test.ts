import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createRoleRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark, wireCardAction, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { waitUntil } from "../helpers/wait.ts";

const appId = "cli_0000000000000264";
const owner = "ou_owner";
const agentId = "agent-n";
const verifiedAt = "2026-01-01T00:00:00.000Z";
const dm = "oc_private";
const catalog = [{
  provider: "codex", label: "GPT", enabled: true, status: "ready",
  modes: [{ id: "auto", label: "Auto" }],
  models: [
    { id: "first", label: "First", isDefault: true, thinkingOptions: [], defaultThinkingOptionId: null },
    { id: "next", label: "Next", thinkingOptions: [], defaultThinkingOptionId: null },
  ],
}];

function saveValue(node: unknown): unknown {
  if (!node || typeof node !== "object") return undefined;
  if (Reflect.get(node, "name") === "save") return Reflect.get(node, "behaviors")[0].value;
  for (const child of Object.values(node)) {
    const hit = saveValue(child);
    if (hit !== undefined) return hit;
  }
}

async function fixture(t: TestContext, applyDelay?: Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "p026-n-settings-"));
  const clock = new FakeClock(verifiedAt);
  const firstStorage = assembleStorage(root, appId);
  await firstStorage.secrets.write({ appId, appSecret: "example" });
  await firstStorage.state.update(draft => {
    draft.f6AppId = appId;
    draft.verifiedFeishuIdentity = { appId, openId: owner, verifiedAt };
  });
  await firstStorage.close();
  let targetAgent = agentId;
  let generation = "generation-one";
  let model = "first";
  const applied: { agent: string; modelId?: string | null; modeId?: string }[] = [];
  const lark = new FakeLark();
  const make = () => {
    const host = new FakePaseo(clock);
    return createRoleRuntime({
      appId, enabled: true, name: "Test", description: "", origin: "import",
      managedBy: { appId: "cli_0000000000000260", openId: owner },
      target: { cwd: root, agentId: targetAgent, ownerOpenId: owner, boundAt: verifiedAt },
    }, assembleStorage(root, appId), {
      home: root, clock, statusCards: false,
      claimApplication: async () => async () => {},
      feishuForApp: async () => lark.deps,
      connectRole: async () => ({ connected: () => true, close: async () => {}, agent: host }),
      botSettings: {
        validateTarget: (_app, agent) => agent === targetAgent,
        roleGeneration: () => generation,
        roleName: () => "Test",
        port: {
          readConfig: async () => ({ provider: "codex", model, thinkingOptionId: null, modeId: "auto", archived: false }),
          readCatalog: async () => catalog,
          supportsAgentConfigApply: () => true,
          applyAgentConfig: async (agent, config) => {
            applied.push({ agent, ...config });
            await applyDelay;
            model = config.modelId ?? model;
          },
          setAgentModel: async () => { assert.fail("unexpected legacy setter"); },
          setAgentThinkingOption: async () => { assert.fail("unexpected legacy setter"); },
          setAgentMode: async () => { assert.fail("unexpected legacy setter"); },
        },
      },
    });
  };
  let runtime = make();
  t.after(async () => { await runtime.dispose(); await rm(root, { recursive: true, force: true }); });
  await runtime.start();
  const open = async () => {
    const event = wireEvent({
      sender: { sender_type: "user", sender_id: { open_id: owner } },
      message: { message_id: "om_settings", chat_id: dm, chat_type: "p2p", message_type: "text",
        create_time: String(Date.parse(verifiedAt)), content: JSON.stringify({ text: "设置" }) },
    });
    await lark.emit({ ...event, header: { ...event.header, app_id: appId } });
    const value = saveValue(lark.sent[0]?.card);
    assert.ok(value);
    return value;
  };
  const save = (value: unknown, openId = owner) => {
    const event = wireCardAction(value, { openId, chatId: dm, messageId: "out-1", eventId: "save-" + openId });
    return lark.invoke({ ...event, header: { ...event.header, app_id: appId },
      event: { ...event.event, action: { ...event.event.action, form_value: { model: "next", modeId: "auto" } } } });
  };
  return {
    lark, applied, open, save,
    move: () => { targetAgent = "another-agent"; generation = "generation-two"; },
    editElsewhere: () => { model = "next"; },
    async restart() { await runtime.dispose(); runtime = make(); await runtime.start(); },
  };
}

test("P026-N-14 私聊设置卡在插件重启后仍能保存，非主人无法保存", async t => {
  const f = await fixture(t);
  const value = await f.open();
  await f.restart();
  await f.save(value, "ou_other");
  assert.deepEqual(f.applied, []);
  assert.match(JSON.stringify(await f.save(value)), /设置已更新/);
  assert.deepEqual(f.applied, [{ agent: agentId, modelId: "next", modeId: "auto" }]);
});

test("P026-N-15 设置卡发出后换绑或配置被改，旧卡不能改任何会话", async t => {
  for (const mutate of ["move", "editElsewhere"] as const) {
    await t.test(mutate, async sub => {
      const f = await fixture(sub);
      const value = await f.open();
      f[mutate]();
      assert.match(JSON.stringify(await f.save(value)), /这张卡已过期，请重新发『设置』/);
      assert.deepEqual(f.applied, []);
    });
  }
});

test("P026-N-16 慢保存更新原消息，换绑后迟到结果不 PATCH", async t => {
  for (const moved of [false, true]) {
    await t.test(moved ? "binding changed" : "same binding", async sub => {
      const gate = Promise.withResolvers<void>();
      const f = await fixture(sub, gate.promise);
      const value = await f.open();
      const ack = f.save(value);
      await waitUntil(() => f.applied.length === 1, "config apply started");
      assert.doesNotMatch(JSON.stringify(await ack), /设置已更新/);
      assert.deepEqual(f.lark.patched, []);
      await new Promise<void>(resolve => setTimeout(resolve, 150));
      if (moved) f.move();
      gate.resolve();
      if (moved) {
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.deepEqual(f.lark.patched, []);
      } else {
        await waitUntil(() => f.lark.patched.length === 1, "settings result PATCH", { timeoutMs: 1000 });
        assert.equal(f.lark.patched[0].messageId, "out-1");
        assert.match(JSON.stringify(f.lark.patched[0].card), /设置已更新/);
      }
    });
  }
});