import assert from "node:assert/strict";
import test from "node:test";
import * as plugin from "../../server/media/select-tool.ts";

test("M5a-21 background roles receive only their uniquely approved media tool", () => {
  assert.equal(typeof plugin.selectMediaTool, "function");
  const legacy = { id: "legacy" }, role = { id: "role" }, other = { id: "other" };
  assert.equal(plugin.selectMediaTool({ purpose: "interactive", background: true, legacy: undefined, roles: [role] }), role);
  assert.equal(plugin.selectMediaTool({ purpose: "interactive", background: true, legacy, roles: [role] }), undefined);
  assert.equal(plugin.selectMediaTool({ purpose: "interactive", background: true, legacy, roles: [] }), undefined);
  assert.equal(plugin.selectMediaTool({ purpose: "interactive", background: true, legacy, roles: [role, other] }), undefined);
  assert.equal(plugin.selectMediaTool({ purpose: "interactive", background: false, legacy, roles: [] }), legacy);
  assert.equal(plugin.selectMediaTool({ purpose: "interactive", background: false, legacy, roles: [role] }), undefined);
  assert.equal(plugin.selectMediaTool({ purpose: "noninteractive", background: true, legacy, roles: [role] }), undefined);
});

test("M5a-21b plugin hook exposes approved media for a background role", async t => {
  const { registerHooks } = await import("node:module");
  const key = Symbol.for("m5a.test.hook");
  const roleTool = { name: "fixture-role-file" };
  const fake = {
    bots: { legacy: { status() {}, pairing: {}, credentials: {}, f6: { api: {} }, locale: () => "en",
      transfer: {}, notices: {}, readF7Session() {}, readMediaSession() {} },
      mediaToolsFor: id => id === "role-agent" ? [roleTool] : [], f7ToolsFor: () => [], noticeToolsFor: () => [], start: async () => {}, dispose: async () => {} },
  };
  Reflect.set(globalThis, key, fake);
  const modules = {
    "./server/bots/coordinator.ts": 'export const createBotCoordinator=()=>globalThis[Symbol.for("m5a.test.hook")].bots',
    "./server/rpc/register.ts": 'export const registerAgents=()=>()=>{}, registerBotStatus=()=>()=>{}, registerCredentials=()=>()=>{}, registerF6=()=>()=>{}, registerPairing=()=>()=>{}, registerStatus=()=>()=>{}',
    "./server/f7/agent-tool.ts": 'export const createF7AgentTool=()=>({approved:()=>false,stop(){}})',
    "./server/transfer/tool.ts": 'export const createTransferTool=()=>({current:()=>undefined,stop(){}})',
    "./server/notices/tool.ts": 'export const createNoticeAgentTool=()=>({approved:()=>false})',
    "./server/media/agent-tool.ts": 'export const createMediaAgentTool=()=>({approved:()=>false,stop:async()=>{}})',
    "./server/media/capabilities.ts": 'export const createMediaCapabilities=()=>({load:async()=>{}})',
    "./server/extensions/budget.ts": 'export const createSharedCardBudget=()=>({})',
    "./server/extensions/index.ts": 'export const createGCardsEventConsumer=()=>({})',
  };
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.includes("/index.server.ts?m5a-hook") && modules[specifier])
      return { url: "data:text/javascript," + encodeURIComponent(modules[specifier]), shortCircuit: true };
    return next(specifier, context);
  } });
  t.after(() => { hook.deregister(); Reflect.deleteProperty(globalThis, key); });
  const { default: contribute } = await import("../../index.server.ts?m5a-hook");
  let callback;
  const cleanup = contribute({ registerSettings: () => ({}), addHook: (_name, fn) => { callback = fn; return () => {}; } });
  const signal = new AbortController().signal;
  const request = { purpose: "interactive", background: true, agentId: "role-agent", tools: [] };
  const updated = await callback({ request }, { signal });
  assert.deepEqual(updated?.tools, [roleTool]);
  const unauthorized = await callback({ request: { ...request, agentId: "other-agent" } }, { signal });
  assert.equal(unauthorized, undefined);
  await cleanup();
});
