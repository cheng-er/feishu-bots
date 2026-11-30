import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { registerHooks } from "node:module";

import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { FakeLark, wireEvent, wireCardAction } from "../fakes/fake-lark.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
const fakeCatalog = [{provider:"codex",label:"Codex",enabled:true,status:"ready",modes:[{id:"auto",label:"Auto"}],models:[{id:"model",label:"Model",thinkingOptions:[]}]} , {provider:"claude",label:"Claude",enabled:true,status:"available",modes:[],models:[{id:"claude-only",label:"Claude model"}]}];
globalThis[Symbol.for("b6.runtime.catalog")] = async () => fakeCatalog;
const loader=registerHooks({resolve(specifier,context,next){if(specifier==="../paseo/daemon.ts"&&context.parentURL?.includes("/server/bots/manager-menu.ts"))return {url:"data:text/javascript,export const readWizardCatalog=(...args)=>globalThis[Symbol.for('b6.runtime.catalog')](...args)",shortCircuit:true};return next(specifier,context);}});
const {createBotCoordinator}=await import("../../server/bots/coordinator.ts");
const {createRuntime}=await import("../../server/runtime.ts");

test("AUD-01 real dispatcher rejects a cross-provider model, then accepts a valid restart", async t => {
  const root = await mkdtemp(join(tmpdir(), "b4-runtime-")); const appId = "cli_0000000000000001";
  const legacy = assembleStorage(root); await legacy.secrets.write({ appId, appSecret: "fixture" });
  await legacy.state.update(s => { s.f6AppId = appId; s.verifiedFeishuIdentity = { appId, openId: "owner", verifiedAt: "2026-01-01T00:00:00.000Z" }; }); await legacy.close();
  await writeFile(join(root, "bot-dirs.v1.json"), JSON.stringify({ version: 1, directories: [{ key: "w", name: "Work", path: root }], autoCreateRoot: root }));
  const fake = new FakeLark(), sent = []; let calls = 0;
  const deps = { ...fake.deps, createClient: (cred, signal, purpose) => {
    const c = fake.deps.createClient(cred, signal, purpose); const old = c.im.v1.message.create;
    c.im.v1.message.create = async req => {
      if (req.params.receive_id_type !== "open_id") return old(req);
      sent.push(JSON.parse(req.data.content)); return { code: 0, data: { message_id: `msg${sent.length}`, chat_id: "private" } };
    }; return c;
  } };
  const host = new FakePaseo(new FakeClock()); let coordinator;
  t.after(async () => { await coordinator?.dispose(); loader.deregister(); delete globalThis[Symbol.for("b6.runtime.catalog")]; await rm(root, { force: true, recursive: true }); });
  coordinator = createBotCoordinator({ root, home: root, feishu: deps, connect: async () => host, claimApplication: async () => async () => {},
    managementAvailable: () => coordinator.managementAvailable(),
    setupProfiles: async () => { throw new Error("obsolete profiles unavailable"); },
    setupRegisterApp: async options => { calls++; await options.onQRCodeReady({ url: "https://example.test/confirm", expireIn: 60 }); throw new Error("fixture uncertain"); },
  }, createRuntime);

  await coordinator.start();
  const menu = wireEvent({ event_key: "new_bot", operator: { operator_id: { open_id: "owner" } } }, "application.bot.menu_v6");
  await fake.invoke({ ...menu, header: { ...menu.header, app_id: appId } });
  assert.equal(sent.length, 1);
  const form = sent[0].body.elements.find(e => e.tag === "form");
  const formId = form.elements.find(e => e.tag === "column_set").columns[0].elements[0].behaviors[0].value.formId;
  const invoke = async (revision, formValue, direction = "next") => {
    const action = wireCardAction({action:"new_bot_submit",formId,revision,direction},{chatId:"private",messageId:"msg1"});
    action.header.app_id=appId;
    action.event.action.form_value=formValue;
    return fake.invoke(action);
  };
  assert.match(JSON.stringify(sent[0]), /Claude/);
  const rejected = await invoke(0,{role:"B6 review",directoryKey:"w",providerModel:JSON.stringify(["codex","claude-only"])});
  assert.equal(rejected.card.type,"raw");
  assert.match(JSON.stringify(rejected.card.data), /"direction":"restart"/);
  assert.equal(calls,0);
  assert.equal(sent.length,1);
  const auditStore = new BotOperationsStore({root});
  await auditStore.load();
  assert.equal(Object.keys(auditStore.get().operations).length,0);
  await auditStore.close();
  assert.equal((await invoke(1,{},"restart")).card.type,"raw");
  const step2 = await invoke(2,{role:"B6 review",directoryKey:"w",providerModel:JSON.stringify(["codex","model"])});
  assert.equal(step2.card.type,"raw");
  assert.equal((await invoke(3,{provider:"claude",model:"claude-only",modeId:"auto"})).toast.type,"info");
  for (let i=0; i<200 && calls===0; i++) await delay(10);
  assert.equal(calls,1);
  const verified = new BotOperationsStore({root});
  await verified.load();
  assert.deepEqual(Object.values(verified.get().operations).map(({provider,model,modeId})=>[provider,model,modeId]),[["codex","model","auto"]]);
  await verified.close();
});
