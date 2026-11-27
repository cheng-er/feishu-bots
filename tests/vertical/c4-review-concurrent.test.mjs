import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout } from "node:timers/promises";
import test from "node:test";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { createRuntime } from "../../server/runtime.ts";
import { FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { legacyAgents } from "../../server/store/bot-catalog.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeClock } from "../fakes/fake-clock.ts";

const tId = "cli_0000000000000e01";
const t2Id = "cli_0000000000000e02";
const apps = [tId, t2Id];

async function coordinatorModule() {
  const filename = "../../server/bots/coordinator.ts";
  const mod = await import(filename).catch(error => {
    if (error.code !== "ERR_MODULE_NOT_FOUND" || !error.message.includes("coordinator.ts")) throw error;
    return {};
  });
  assert.equal(typeof mod.createBotCoordinator, "function", "production bot coordinator is available");
  return mod;
}

async function fixture(t, verify = async () => {}) {
  const { createBotCoordinator } = await coordinatorModule();
  const root = await mkdtemp(join(tmpdir(), "m2a-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const rows = {};
  for (const [i, appId] of apps.entries()) {
    const store = assembleStorage(root, appId);
    await store.secrets.write({ appId, appSecret: "fixture-secret" });
    await store.close();
    rows[appId] = { appId, name: "Fixture " + i, description: "", origin: "import",
      managedBy: { appId: "cli_0000000000000003", openId: "manager" }, target: null, enabled: true };
  }
  await writeFile(join(root, "bots.v2.json"), JSON.stringify({ version: 2, legacy: null, apps: rows }));
  const feishu = new Map(apps.map(id => [id, new FakeLark()]));
  const host = new Map();
  const coordinator = createBotCoordinator({
    root, home: root,
    feishuForApp: async id => feishu.get(id).deps,
    connectRole: async (_home, { clientId }) => {
      const client = { clientId, connected: () => host.get(clientId) === client,
        async close() { host.delete(clientId); } };
      host.set(clientId, client);
      return client;
    },
    onVerification: verify,
  }, createRuntime);

  await coordinator.start();
  return { coordinator, feishu, host, root };
}


test('C4-返工1-RV-C4-03 concurrent retiring branch stays exclusive until it settles', async t => {
  const {coordinator,feishu,host,root}=await fixture(t);
  const {claimBotLease}=await coordinatorModule();
  const canonical=await realpath(root);
  const key='root:'+(process.platform==='win32'?canonical.toLowerCase():canonical);
  const pending=Promise.withResolvers(), failed=Promise.withResolvers();
  feishu.get(tId).closeResult=failed.promise;
  feishu.get(t2Id).closeResult=pending.promise;
  const blocked=async name=>{
    const release=await claimBotLease(name).catch(()=>null);
    await release?.();
    return !release;
  };
  try {
    const first=coordinator.dispose().then(()=>null,e=>e.message);
    for(let i=0;i<100&&feishu.get(tId).closed===0;i++) await setTimeout(10);
    failed.reject(new Error('first close failure'));
    const firstResult=await first;
    const firstAttempts=feishu.get(tId).closed;
    const beforeRetry={root:await blocked(key),failedApp:await blocked('app:'+tId),pendingApp:await blocked('app:'+t2Id)};
    feishu.get(tId).closeResult=undefined;
    const retry=coordinator.dispose();
    await setTimeout(50);
    const whilePending=await blocked(key);
    assert.equal(feishu.get(tId).closed,firstAttempts,'retry must wait for the other retirement branch to settle');
    pending.resolve();
    await retry;
    const afterRetry={root:await blocked(key),failedApp:await blocked('app:'+tId),pendingApp:await blocked('app:'+t2Id)};
    console.log({firstResult,beforeRetry,whilePending,afterRetry,liveHosts:host.size});
    assert.deepEqual(beforeRetry,{root:true,failedApp:true,pendingApp:true});
    assert.equal(whilePending,true);
    assert.deepEqual(afterRetry,{root:false,failedApp:false,pendingApp:false});
    assert.equal(host.size,0);
  } finally { pending.resolve(); failed.resolve(); feishu.get(tId).closeResult=undefined; await coordinator.dispose().catch(()=>{}); }
});


test('polish3 second disposal waits for pending background retirement after timeout', {timeout:8000}, async t => {
  const {coordinator,feishu}=await fixture(t);
  const gate=Promise.withResolvers(); feishu.get(tId).closeResult=gate.promise;
  try {
    await coordinator.dispose();
    let completed=false; const retry=coordinator.dispose().then(()=>{completed=true;});
    await setTimeout(100);
    assert.equal(completed,false,'retry must not reuse the resolved timeout promise');
    gate.resolve(); await retry;
    assert.equal(completed,true);
  } finally { gate.resolve(); await coordinator.dispose().catch(()=>{}); }
});
