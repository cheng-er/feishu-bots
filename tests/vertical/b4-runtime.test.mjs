import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createBotCoordinator } from "../../server/bots/coordinator.ts";
import { createRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { FakeLark, wireEvent, wireCardAction } from "../fakes/fake-lark.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";

test("B4-09 runtime routes owner menu and form into the registration service", async t => {
  const root = await mkdtemp(join(tmpdir(), "b4-runtime-")); const appId = "cli_0000000000000001";
  const legacy = assembleStorage(root); await legacy.secrets.write({ appId, appSecret: "fixture" });
  await legacy.state.update(s => { s.f6AppId = appId; s.verifiedFeishuIdentity = { appId, openId: "owner", verifiedAt: "2026-01-01T00:00:00.000Z" }; }); await legacy.close();
  await writeFile(join(root, "bot-dirs.v1.json"), JSON.stringify({ version: 1, directories: [{ key: "w", name: "Work", path: root }] }));
  const fake = new FakeLark(), sent = []; let calls = 0;
  const deps = { ...fake.deps, createClient: (cred, signal, purpose) => {
    const c = fake.deps.createClient(cred, signal, purpose); const old = c.im.v1.message.create;
    c.im.v1.message.create = async req => {
      if (req.params.receive_id_type !== "open_id") return old(req);
      sent.push(JSON.parse(req.data.content)); return { code: 0, data: { message_id: `msg${sent.length}`, chat_id: "private" } };
    }; return c;
  } };
  const host = new FakePaseo(new FakeClock()); let coordinator;
  t.after(async () => { await coordinator?.dispose(); await rm(root, { force: true, recursive: true }); });
  coordinator = createBotCoordinator({ root, home: root, feishu: deps, connect: async () => host,
    managementAvailable: () => coordinator.managementAvailable(),
    setupProfiles: async () => [{ id: "p", name: "Profile", config: { provider: "codex" } }],
    setupRegisterApp: async options => { calls++; await options.onQRCodeReady({ url: "https://example.test/confirm", expireIn: 60 }); throw new Error("fixture uncertain"); },
  }, createRuntime);
  await coordinator.start();
  const menu = wireEvent({ event_key: "new_bot", operator: { operator_id: { open_id: "owner" } } }, "application.bot.menu_v6");
  await fake.invoke({ ...menu, header: { ...menu.header, app_id: appId } });
  assert.equal(sent.length, 1);
  const formId = sent[0].body.elements[0].elements[3].behaviors[0].value.formId;
  const action = wireCardAction({ action: "new_bot_submit", formId }, { chatId: "private", messageId: "msg1" });
  action.header.app_id = appId; action.event.action.form_value = { role: "B4", profile: "p", cwd: "w" };
  assert.equal((await fake.invoke(action)).toast.type, "info");
  for (let i = 0; i < 200 && sent.length < 2; i++) await delay(10);
  assert.equal(calls, 1); assert.equal(sent.length, 2);
});
