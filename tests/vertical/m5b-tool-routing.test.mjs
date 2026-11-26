import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";

test("M5b-02a tool routing keeps each application's approved card tool separate", async t => {
  const key = Symbol.for("m5b.route.fixture");
  const legacyCard = {name:"legacy-card"}, legacyNotice = {name:"legacy-notice"};
  const roleCard = {name:"role-card"}, otherCard = {name:"other-card"};
  const fixture = { legacyCard, legacyNotice, roleCard, collision: false,
    bots: { legacy: { status() {}, pairing: {}, credentials: {}, f6: {}, locale: () => "en", transfer: {}, notices: {}, readF7Session() {}, readMediaSession() {} },
      f7ToolsFor: id => id === "other-role" ? [otherCard] : id === "role" || (id === "legacy" && fixture.collision) ? [roleCard] : [],
      mediaToolsFor: () => [], noticeToolsFor: () => [], start: async () => {}, dispose: async () => {} } };
  Reflect.set(globalThis, key, fixture);
  const modules = {
    "./server/bots/coordinator.ts": 'export const createBotCoordinator=()=>globalThis[Symbol.for("m5b.route.fixture")].bots',
    "./server/rpc/register.ts": 'export const registerAgents=()=>()=>{}, registerBotStatus=()=>()=>{}, registerCredentials=()=>()=>{}, registerF6=()=>()=>{}, registerPairing=()=>()=>{}, registerStatus=()=>()=>{}',
    "./server/f7/agent-tool.ts": 'export const createF7AgentTool=()=>({tool:globalThis[Symbol.for("m5b.route.fixture")].legacyCard,approved:id=>id==="legacy",stop(){}})',
    "./server/notices/tool.ts": 'export const createNoticeAgentTool=()=>({tool:globalThis[Symbol.for("m5b.route.fixture")].legacyNotice,approved:id=>id==="legacy"})',
    "./server/transfer/tool.ts": 'export const createTransferTool=()=>({current:()=>undefined,stop(){}})',
    "./server/media/agent-tool.ts": 'export const createMediaAgentTool=()=>({approved:()=>false,stop:async()=>{}})',
    "./server/media/capabilities.ts": 'export const createMediaCapabilities=()=>({load:async()=>{}})',
    "./server/extensions/budget.ts": 'export const createSharedCardBudget=()=>({})',
    "./server/extensions/index.ts": 'export const createGCardsEventConsumer=()=>({})',
  };
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.includes("/index.server.ts?m5b-route") && modules[specifier])
      return {url:"data:text/javascript," + encodeURIComponent(modules[specifier]),shortCircuit:true};
    return next(specifier,context);
  }});
  t.after(() => { hook.deregister(); Reflect.deleteProperty(globalThis,key); });
  const {default: contribute} = await import("../../index.server.ts?m5b-route");
  let callback;
  const cleanup=contribute({registerSettings:()=>({}),addHook:(_name,fn)=>{callback=fn;return ()=>{};}});
  t.after(cleanup);
  const signal=new AbortController().signal;
  async function tools(agentId,background=false) { return (await callback({request:{purpose:"interactive",background,agentId,tools:[]}}, {signal}))?.tools ?? []; }
  assert.deepEqual(await tools("legacy"), [legacyCard,legacyNotice]);
  assert.deepEqual(await tools("role"), [roleCard]);
  assert.deepEqual(await tools("unapproved"), []);
  assert.deepEqual(await tools("role",true), [roleCard]);
  assert.deepEqual(await tools("other-role",true), [otherCard]);
  assert.deepEqual(await tools("unapproved",true), []);
  assert.deepEqual(await tools("legacy",true), []);
  fixture.collision=true;
  assert.deepEqual(await tools("legacy"), [legacyNotice]);
});
