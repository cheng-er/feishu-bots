import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { readToolInjection } from "../../server/paseo/tool-injection.ts";

test("工具补完-返工1-R1 启动读取 MCP 并隔离停机后的结果", async t => {
  const key = Symbol.for("tool-injection-startup-fixture");
  let fixture;
  const modules = {
    "./server/paseo/daemon.ts": 'export const connectLocalDaemon=(...args)=>globalThis[Symbol.for("tool-injection-startup-fixture")].connect(...args)',
    "./server/paseo/tool-injection.ts": 'export const readToolInjection=(...args)=>globalThis[Symbol.for("tool-injection-startup-fixture")].read(...args)',
    "./server/diag/log.ts": 'export const logDiagnostic=(...args)=>globalThis[Symbol.for("tool-injection-startup-fixture")].logs.push(args)',
    "./server/bots/coordinator.ts": 'export const createBotCoordinator=()=>({legacy:{status(){},pairing:{},credentials:{},f6:{},locale:()=>"en",transfer:{},notices:{},readF7Session(){},readMediaSession(){}},start:async()=>{},dispose:async()=>{}})',
    "./server/rpc/register.ts": 'export const registerAgents=()=>()=>{},registerBotStatus=()=>()=>{},registerCredentials=()=>()=>{},registerF6=()=>()=>{},registerPairing=()=>()=>{},registerStatus=()=>()=>{}',
    "./server/f7/agent-tool.ts": 'export const createF7AgentTool=()=>({approved:()=>false,stop(){}})',
    "./server/notices/tool.ts": 'export const createNoticeAgentTool=()=>({approved:()=>false})',
    "./server/transfer/tool.ts": 'export const createTransferTool=()=>({stop(){}})',
    "./server/media/agent-tool.ts": 'export const createMediaAgentTool=()=>({approved:()=>false,stop:async()=>{}})',
    "./server/media/capabilities.ts": 'export const createMediaCapabilities=()=>({load:async()=>{}})',
  };
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.includes("/index.server.ts?startup-test") && modules[specifier])
      return { url: "data:text/javascript," + encodeURIComponent(modules[specifier]), shortCircuit: true };
    return next(specifier, context);
  }});
  t.after(() => { hook.deregister(); Reflect.deleteProperty(globalThis, key); });
  const { default: contribute } = await import("../../index.server.ts?startup-test");
  async function scenario(config, expected, stopped = false) {
    const pending = Promise.withResolvers();
    const closed = Promise.withResolvers();
    fixture = { logs: [], reads: 0, result: undefined,
      async connect() { return { api: { config: { get() { fixture.reads++; return pending.promise; } } },
        async close() { closed.resolve(); } }; },
      async read(reader) { const value = await readToolInjection(reader); fixture.result = value; return value; },
    };
    Reflect.set(globalThis, key, fixture);
    const cleanup = contribute({ registerSettings: () => ({}), handle() {}, addHook: () => () => {} });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fixture.reads, 1, "startup must read host config");
    if (stopped) await cleanup();
    if (config instanceof Error) pending.reject(config); else pending.resolve({ config });
    let timer;
    try { await Promise.race([closed.promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error("startup did not close")), 3000); })]); }
    finally { clearTimeout(timer); }
    assert.equal(fixture.result, expected);
    assert.deepEqual(fixture.logs, !stopped && expected === "disabled" ? [["INTERNAL", { operation: "mcp.injectionDisabled" }]] : []);
    if (!stopped) await cleanup();
  }
  await scenario({mcp:{enabled:false,injectIntoAgents:true}}, "disabled");
  await scenario({mcp:{enabled:true,injectIntoAgents:false}}, "disabled");
  await scenario({mcp:{enabled:true,injectIntoAgents:true}}, "enabled");
  await scenario(new Error("unavailable"), "unknown");
  await scenario({mcp:{enabled:false,injectIntoAgents:false}}, "unknown", true);
  await scenario(new Error("late failure"), "unknown", true);
});
