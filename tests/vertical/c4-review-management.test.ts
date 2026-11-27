import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotCatalogStore, AgentOwnership } from "../../server/store/bot-catalog.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { assembleStorage } from "../../server/store/paths.ts";

const ctx = { managerAppId: "cli_manager", ownerOpenId: "owner", chatId: "chat", messageId: "card", privateChat: true };
async function fixture(t: TestContext, count = 1) {
  const root = await mkdtemp(join(tmpdir(), "c1-"));
  const catalog = new BotCatalogStore({ root }); const legacy = new StateStore({ root }); const operations = new BotOperationsStore({ root });
  await catalog.load(); await legacy.load(); await operations.load();
  await catalog.update(d => { for (let i = 0; i < count; i++) { const appId = `cli_${i}`; d.apps[appId] = { appId, name: `bot${i}`, description: "", origin: "import", enabled: true, managedBy: { appId: "cli_manager", openId: "owner" }, target: { agentId: `agent${i}`, cwd: `/work/${i}`, ownerOpenId: "owner", boundAt: `gen${i}` } }; } });
  const ownership = new AgentOwnership({ catalog, legacy, operations });
  const runtime = { authorize: async (c: typeof ctx) => c.ownerOpenId === "owner" && c.managerAppId === "cli_manager" && c.privateChat,
    isActive: () => true,
    status: async () => "online" as const, modelName: async () => "Pro", hasInFlight: async () => false,
    validateEnable: async () => {}, start: async () => {}, stop: async () => {}, retire: async () => {}, forget: async () => {},
    withQuiesced: async <T>(_appId: string, fn: () => Promise<T>) => fn(),
    inFlightTasks: async (_appId: string): Promise<string[]> => [], stopInFlight: async (_appId: string, _tasks: string[]) => {} };
  runtime.inFlightTasks = async appId => await runtime.hasInFlight(appId) ? ['legacy-fixture'] : [];
  t.after(async () => { await catalog.close(); await legacy.close(); await operations.close(); await rm(root, { recursive: true, force: true }); });
  const module = await import("../../server/bots/management.ts");
  const service = new module.ManagementService({ root, catalog, ownership, runtime });
  await service.load();
  return { root, catalog, legacy, operations, ownership, runtime, service };
}


test('C4-返工1-RV-C4-04 no stop side effect after shutdown during task snapshot', async t => {
  const f=await fixture(t);
  const current=(await f.service.list(ctx)).rows[0]!;
  f.runtime.inFlightTasks=async()=>['j'];
  const op=await f.service.prepare(ctx,'disable','cli_0',current.generation);
  await f.service.bindConfirmation(ctx,op.token,'confirm');
  const entered=Promise.withResolvers<void>(), snapshot=Promise.withResolvers<string[]>();
  f.runtime.inFlightTasks=async()=>{entered.resolve(); return snapshot.promise;};
  let stops=0;
  f.runtime.stopInFlight=async()=>{stops++;};
  const confirmation=f.service.confirm({...ctx,messageId:'confirm'},op.token).catch(e=>e.message);
  await entered.promise;
  const closing=f.service.close();
  snapshot.resolve(['j']);
  const error=await confirmation;
  await closing;
  console.log({stops,error});
  assert.equal(stops,0);
});
test('C4-返工1-RV-C4-05 authorize and scope each management write before effects', async t=>{
  const f=await fixture(t,2);
  const current=(await f.service.list(ctx)).rows;
  await f.catalog.update(d=>{d.apps.cli_1!.managedBy.openId='other'; d.apps.cli_1!.enabled=false;});
  const {roleGeneration}=await import('../../server/bots/management.ts');
  const wrong=f.catalog.get().apps.cli_1!;
  const effects:string[]=[];
  f.runtime.inFlightTasks=async()=>{effects.push('task-read');return [];};
  f.runtime.validateEnable=async()=>{effects.push('probe');};
  f.runtime.start=async()=>{effects.push('start');};
  const unauthorized={...ctx,ownerOpenId:'other'};
  const calls=[
    f.service.prepare(unauthorized,'disable','cli_0',current[0]!.generation),
    f.service.prepare(ctx,'disable','cli_1',roleGeneration(wrong)),
    f.service.prepare(ctx,'delete','cli_1',roleGeneration(wrong)),
    f.service.enable(ctx,'cli_1',roleGeneration(wrong)),
    f.service.rename(ctx,'cli_1',roleGeneration(wrong),'wrong'),
    f.service.rename(unauthorized,'cli_0',current[0]!.generation,'wrong'),
  ];
  const results=await Promise.allSettled(calls);
  assert.deepEqual(results.map(x=>x.status),Array(6).fill('rejected'));
  assert.deepEqual(effects,[]);
  assert.equal(f.catalog.get().apps.cli_1!.name,wrong.name);
});

test('C4-返工1-RV-C4-08 recheck owner after enable identity validation before effects', async t=>{
  const f=await fixture(t);
  await f.catalog.update(d=>{d.apps.cli_0!.enabled=false;});
  const row=(await f.service.list(ctx)).rows[0]!;
  const entered=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  let authorized=true, starts=0, catalogWrites=0;
  const update=f.catalog.update.bind(f.catalog);
  f.catalog.update=(...args) => { catalogWrites++; return update(...args); };
  f.runtime.authorize=async()=>authorized;
  f.runtime.validateEnable=async()=>{entered.resolve(); await release.promise;};
  f.runtime.start=async()=>{starts++;};
  const enabling=f.service.enable(ctx,'cli_0',row.generation).then(()=>null,e=>e.message);
  await entered.promise;
  authorized=false; release.resolve();
  const error=await enabling;
  console.log({error,starts,enabled:f.catalog.get().apps.cli_0!.enabled});
  assert.deepEqual({starts,enabled:f.catalog.get().apps.cli_0!.enabled,catalogWrites},{starts:0,enabled:false,catalogWrites:0});
});

test('C4-返工1 owner reverified during enable cannot start the old request', async t=>{
  const f=await fixture(t);
  await f.catalog.update(d=>{d.apps.cli_0!.enabled=false;});
  const original={...ctx,verifiedAt:'v1'};
  const row=(await f.service.list(original)).rows[0]!;
  const entered=Promise.withResolvers<void>(), gate=Promise.withResolvers<void>();
  let generation='v1', starts=0;
  f.runtime.authorize=async c=>'verifiedAt' in c && c.verifiedAt===generation;
  f.runtime.validateEnable=async()=>{entered.resolve();await gate.promise;};
  f.runtime.start=async()=>{starts++;};
  const result=f.service.enable(original,'cli_0',row.generation);
  await entered.promise;generation='v2';gate.resolve();
  await assert.rejects(result,/Unauthorized/);
  assert.equal(starts,0);assert.equal(f.catalog.get().apps.cli_0!.enabled,false);
});

test('C4-返工1 revoked owner cannot delete credentials after retirement returns', async t=>{
  const f=await fixture(t), storage=assembleStorage(f.root,'cli_0');
  await storage.secrets.write({appId:'cli_0',appSecret:'fixture'});await storage.close();
  const current=(await f.service.list(ctx)).rows[0]!;
  const op=await f.service.prepare(ctx,'delete','cli_0',current.generation);
  await f.service.bindConfirmation(ctx,op.token,'confirm');
  const entered=Promise.withResolvers<void>(),gate=Promise.withResolvers<void>();let authorized=true;
  f.runtime.authorize=async()=>authorized;
  f.runtime.retire=async()=>{entered.resolve();await gate.promise;};
  const confirm=f.service.confirm({...ctx,messageId:'confirm'},op.token);
  await entered.promise;authorized=false;gate.resolve();
  await assert.rejects(confirm,/Unauthorized/);
  await access(join(f.root,'apps','cli_0','secrets','app.json'));
  assert.ok(f.catalog.get().apps.cli_0);
});

test('C4-返工1 local disable does not persist stale intent after task snapshot', async t=>{
  const f=await fixture(t), current=(await f.service.listLocal())[0]!;
  const entered=Promise.withResolvers<void>(),gate=Promise.withResolvers<void>();
  f.runtime.inFlightTasks=async()=>{entered.resolve();await gate.promise;return [];};
  const disabling=f.service.disableLocal('cli_0',current.generation,current.inFlightGeneration);
  await entered.promise;await f.catalog.update(d=>{d.apps.cli_0!.name='changed';});gate.resolve();
  await assert.rejects(disabling,/Stale/);
  const journal=JSON.parse(await readFile(join(f.root,'management.v1.json'),'utf8').catch((error: NodeJS.ErrnoException)=>{if(error.code==='ENOENT')return '{"operations":[]}';throw error;}));
  assert.equal(journal.operations.length,0);
  assert.equal(f.catalog.get().apps.cli_0!.enabled,true);
});

test('C4-返工1 coordinator shutdown fences a late local task snapshot', async t=>{
  const f=await fixture(t),current=(await f.service.listLocal())[0]!;
  const entered=Promise.withResolvers<void>(),gate=Promise.withResolvers<void>();let active=true,stops=0;
  f.runtime.isActive=()=>active;
  f.runtime.inFlightTasks=async()=>{entered.resolve();await gate.promise;return [];};
  f.runtime.stopInFlight=async()=>{stops++;};
  const disabling=f.service.disableLocal('cli_0',current.generation,current.inFlightGeneration);
  await entered.promise;active=false;gate.resolve();
  await assert.rejects(disabling,/stopped/i);
  assert.equal(stops,0);assert.equal(f.catalog.get().apps.cli_0!.enabled,true);
});


test('polish3 revoke during cleaned journal publication prevents catalog deletion', async t=>{
  const f=await fixture(t), storage=assembleStorage(f.root,'cli_0');
  await storage.secrets.write({appId:'cli_0',appSecret:'fixture'}); await storage.close();
  const current=(await f.service.list(ctx)).rows[0]!;
  const op=await f.service.prepare(ctx,'delete','cli_0',current.generation);
  await f.service.bindConfirmation(ctx,op.token,'confirm');
  const entered=Promise.withResolvers<void>(), gate=Promise.withResolvers<void>();
  const rename=fs.rename.bind(fs); let authorized=true, writes=0;
  const update=f.catalog.update.bind(f.catalog);
  f.catalog.update=(...args)=>{writes++;return update(...args);};
  f.runtime.authorize=async()=>authorized;
  t.mock.method(fs,'rename',async (from,to)=>{
    await rename(from,to);
    if(String(to).endsWith('management.v1.json')) {
      const journal=JSON.parse(await readFile(to,'utf8'));
      if(journal.operations.some((x: {state:string})=>x.state==='cleaned')) { entered.resolve(); await gate.promise; }
    }
  }); syncBuiltinESMExports();
  t.after(()=>{gate.resolve();t.mock.restoreAll();syncBuiltinESMExports();});
  const result=f.service.confirm({...ctx,messageId:'confirm'},op.token);
  await entered.promise; const before=writes; authorized=false; gate.resolve();
  await assert.rejects(result,/Unauthorized/);
  assert.equal(writes,before,'catalog deletion must not be attempted');
  assert.ok(f.catalog.get().apps.cli_0);
});
