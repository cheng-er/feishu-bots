import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBotCoordinator } from "../../server/bots/coordinator.ts";

test("M5c coordinator injects live read-only target ownership into compatibility runtime", async t => {
  const root = await mkdtemp(join(tmpdir(), "m5c-catalog-"));
  const app = "cli_0000000000000002";
  await writeFile(join(root, "bots.v2.json"), JSON.stringify({ version: 2, legacy: null, apps: {
    [app]: { appId: app, name: "fixture", description: "", origin: "register", enabled: false,
      managedBy: { appId: "cli_0000000000000001", openId: "owner" },
      target: { agentId: "reserved-agent", cwd: root, ownerOpenId: "owner", boundAt: "2026-01-01T00:00:00.000Z" } },
  } }));
  let injected;
  const legacy = { start: async () => {}, dispose: async () => {}, status: () => ({ state: "running" }), connectionStatus: () => undefined };
  const coordinator = createBotCoordinator({ root, home: root, claimApplication: async () => async () => {} }, deps => { injected = deps.roleOwned; return legacy; });
  t.after(async () => { await coordinator.dispose(); await rm(root, { recursive: true, force: true }); });
  assert.equal(injected("reserved-agent"), true);
  await coordinator.start();
  assert.equal(coordinator.roleOwned("reserved-agent"), true);
  assert.equal(injected("reserved-agent"), true);
  assert.equal(injected("free-agent"), false);
});


test("M5c-R1 coordinator counts reserved planned agent and fails closed after disposal", async t => {
  const root=await mkdtemp(join(tmpdir(),"m5c-reservation-"));
  const op={id:"op",managerAppId:"cli_manager",managerOwnerOpenId:"owner",formMessageId:"form",phase:"creating_agent",name:"n",description:"",provider:"codex",model:"model",cwd:root,appId:"cli_role",plannedAgentId:"planned-role-agent"};
  await writeFile(join(root,"bot-operations.v1.json"),JSON.stringify({version:1,operations:{op}}));
  const legacy={start:async()=>{},dispose:async()=>{},status:()=>({state:"running"}),connectionStatus:()=>undefined};
  const c=createBotCoordinator({root,home:root,claimApplication:async()=>async()=>{}},()=>legacy);
  t.after(async()=>{await c.dispose();await rm(root,{recursive:true,force:true});});
  await c.start();assert.equal(c.roleOwned("planned-role-agent"),true);assert.equal(c.roleOwned("other"),false);
  await c.dispose();assert.equal(c.roleOwned("other"),true);
});

test("M5c-R1 loading window returns occupied unknown without throwing", async t => {
  const {BotCatalogStore}=await import("../../server/store/bot-catalog.ts");
  const root=await mkdtemp(join(tmpdir(),"m5c-load-"));let release,entered;
  const gate=new Promise(r=>release=r), ready=new Promise(r=>entered=r);
  const original=BotCatalogStore.prototype.load;
  BotCatalogStore.prototype.load=async function(){entered();await gate;return original.call(this)};
  const legacy={start:async()=>{},dispose:async()=>{},status:()=>({state:"running"}),connectionStatus:()=>undefined};
  const c=createBotCoordinator({root,home:root,claimApplication:async()=>async()=>{}},()=>legacy);
  t.after(async()=>{release();BotCatalogStore.prototype.load=original;await c.dispose();await rm(root,{recursive:true,force:true});});
  const start=c.start();await ready;let answer;assert.doesNotThrow(()=>answer=c.roleOwned("free-agent"));assert.equal(answer,true);release();await start;assert.equal(c.roleOwned("free-agent"),false);
});
