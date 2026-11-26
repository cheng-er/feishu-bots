import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBotCoordinator } from '../../server/bots/coordinator.ts';
import { createRuntime } from '../../server/runtime.ts';
import { assembleStorage } from '../../server/store/paths.ts';
import { FakeLark, wireEvent, wireCardAction } from '../fakes/fake-lark.ts';
import { FakeClock } from '../fakes/fake-clock.ts';
import { FakePaseo } from '../fakes/fake-paseo.ts';

test('C4-返工1 stopped startup does not query target after late receipt check', async t => {
  const root=await mkdtemp(join(tmpdir(),'c4-receipts-'));
  const appId='cli_0000000000000e91', now='2026-01-01T00:00:00.000Z';
  const storage=assembleStorage(root,appId);
  await storage.secrets.write({appId,appSecret:'fixture'});
  await storage.state.update(s=>{s.f6AppId=appId;s.verifiedFeishuIdentity={appId,openId:'owner',verifiedAt:now};});
  await storage.close();
  const live=assembleStorage(root,appId), lark=new FakeLark(), entered=Promise.withResolvers(), gate=Promise.withResolvers();
  let snapshots=0;
  const {createRoleRuntime}=await import('../../server/runtime.ts');
  const runtime=createRoleRuntime({appId,name:'role',description:'',origin:'import',enabled:true,managedBy:{appId:'manager',openId:'owner'},target:{agentId:'agent',cwd:root,ownerOpenId:'owner',boundAt:now}},live,{
    home:root,claimApplication:async()=>async()=>{},feishuForApp:async()=>lark.deps,
    connectRole:async()=>({connected:()=>true,close:async()=>{},agent:{receiptsSupported:async()=>{entered.resolve();return gate.promise;},snapshot:async()=>{snapshots++;return {archived:false};}}})
  });
  t.after(async()=>{gate.resolve(true);await runtime.dispose();await rm(root,{recursive:true,force:true});});
  const starting=runtime.start();await entered.promise;const stopping=runtime.stop();gate.resolve(true);
  await Promise.all([starting,stopping]);
  assert.equal(snapshots,0);assert.equal(lark.started,0);
});


test('C4-返工1-RV-C4-01 corrupt management journal does not stop readable v1 manager', async t => {
  const root = await mkdtemp(join(tmpdir(), 'c4-vertical-'));
  const managerId = 'cli_0000000000000e11', roleId = 'cli_0000000000000e12', now = '2026-01-01T00:00:00.000Z';
  const manager = assembleStorage(root); await manager.secrets.write({appId:managerId,appSecret:'dummy'});
  await manager.state.update(s => { s.f6AppId=managerId; s.verifiedFeishuIdentity={appId:managerId,openId:'owner',verifiedAt:now}; s.bindings.push({chatId:'chat',agentId:'legacy-agent',ownerOpenId:'owner',boundAt:now}); }); await manager.close();
  const role = assembleStorage(root,roleId); await role.secrets.write({appId:roleId,appSecret:'dummy'});
  await role.state.update(s => { s.f6AppId=roleId; s.verifiedFeishuIdentity={appId:roleId,openId:'owner',verifiedAt:now}; }); await role.close();
  await writeFile(join(root,'bots.v2.json'),JSON.stringify({version:2,legacy:{layout:'root'},apps:{[roleId]:{appId:roleId,name:'Role',description:'',origin:'import',enabled:true,managedBy:{appId:managerId,openId:'owner'},target:{agentId:'agent',cwd:root,ownerOpenId:'owner',boundAt:now}}}}));
  const managerLark = new FakeLark(), roleLark = new FakeLark(), sent = [];
  const feishu = {...managerLark.deps,createClient:(cred,signal,purpose)=>{
    const client=managerLark.deps.createClient(cred,signal,purpose), old=client.im.v1.message.create;
    client.im.v1.message.create=async req=>{if(req.params.receive_id_type!=='open_id')return old(req); sent.push(JSON.parse(req.data.content)); return {code:0,data:{message_id:`msg${sent.length}`,chat_id:'private'}};}; return client;
  }};
  const host = new FakePaseo(new FakeClock());
  let coordinator;
  t.after(async()=>{await coordinator?.dispose();await rm(root,{recursive:true,force:true});});
  const options={root,home:root,feishu,connect:async()=>host,managementAvailable:()=>coordinator.managementAvailable(),
    feishuForApp:async()=>roleLark.deps,connectRole:async()=>({connected:()=>true,close:async()=>{},agent:{receiptsSupported:async()=>true,snapshot:async()=>({archived:false,busy:false})}}),
    setupRegisterApp:async()=>{throw new Error('unexpected');}};

  await writeFile(join(root,'management.v1.json'),'{');
  coordinator=createBotCoordinator(options,createRuntime);
  const startup = await coordinator.start().catch(error => error.message);
  await new Promise(resolve => setTimeout(resolve,100));
  console.log({startup,manager:coordinator.legacy.status().code,managerSockets:managerLark.started,roleSockets:roleLark.started});
  assert.equal(managerLark.started,1,'readable compatibility manager must start with a corrupt management journal');
  assert.equal(roleLark.started,1,'healthy role must still start');
  assert.equal(await readFile(join(root,'management.v1.json'),'utf8'),'{');
  assert.equal(coordinator.managementAvailable(),false);
  await assert.rejects(coordinator.management());
  const message=wireEvent({sender:{sender_id:{open_id:'owner'},sender_type:'user'},message:{message_id:'corrupt-journal-message',chat_id:'chat',chat_type:'group',message_type:'text',create_time:'1700000000000',content:JSON.stringify({text:'@_bot hello'}),mentions:[{key:'@_bot',id:{open_id:'bot'},mentioned_type:'bot'}]}});
  message.header.app_id=managerId;await managerLark.invoke(message);
  for(let i=0;i<300 && (!host.calls.length||!managerLark.sent.length);i++)await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(host.calls[0]?.id,'legacy-agent');
  assert.equal(managerLark.sent[0]?.chatId,'chat');

});

test('C4-返工1-RV-C4-02 late enable failure must permit close retry and lease handoff', async t => {
  const root = await mkdtemp(join(tmpdir(), 'c4-vertical-'));
  const managerId = 'cli_0000000000000e11', roleId = 'cli_0000000000000e12', now = '2026-01-01T00:00:00.000Z';
  const manager = assembleStorage(root); await manager.secrets.write({appId:managerId,appSecret:'dummy'});
  await manager.state.update(s => { s.f6AppId=managerId; s.verifiedFeishuIdentity={appId:managerId,openId:'owner',verifiedAt:now}; }); await manager.close();
  const role = assembleStorage(root,roleId); await role.secrets.write({appId:roleId,appSecret:'dummy'});
  await role.state.update(s => { s.f6AppId=roleId; s.verifiedFeishuIdentity={appId:roleId,openId:'owner',verifiedAt:now}; }); await role.close();
  await writeFile(join(root,'bots.v2.json'),JSON.stringify({version:2,legacy:{layout:'root'},apps:{[roleId]:{appId:roleId,name:'Role',description:'',origin:'import',enabled:true,managedBy:{appId:managerId,openId:'owner'},target:{agentId:'agent',cwd:root,ownerOpenId:'owner',boundAt:now}}}}));
  const managerLark = new FakeLark(), roleLark = new FakeLark(), sent = [];
  const feishu = {...managerLark.deps,createClient:(cred,signal,purpose)=>{
    const client=managerLark.deps.createClient(cred,signal,purpose), old=client.im.v1.message.create;
    client.im.v1.message.create=async req=>{if(req.params.receive_id_type!=='open_id')return old(req); sent.push(JSON.parse(req.data.content)); return {code:0,data:{message_id:`msg${sent.length}`,chat_id:'private'}};}; return client;
  }};
  const host = new FakePaseo(new FakeClock());
  let coordinator;
  t.after(async()=>{await coordinator?.dispose();await rm(root,{recursive:true,force:true});});
  const options={root,home:root,feishu,connect:async()=>host,managementAvailable:()=>coordinator.managementAvailable(),
    feishuForApp:async()=>roleLark.deps,connectRole:async()=>({connected:()=>true,close:async()=>{},agent:{receiptsSupported:async()=>true,snapshot:async()=>({archived:false,busy:false})}}),
    setupRegisterApp:async()=>{throw new Error('unexpected');}};

  const catalogFile=join(root,'bots.v2.json');
  const catalog=JSON.parse(await readFile(catalogFile,'utf8'));
  catalog.apps[roleId].enabled=false;
  await writeFile(catalogFile,JSON.stringify(catalog));
  const entered=Promise.withResolvers(), closing=Promise.withResolvers();
  let closeAttempts=0;
  options.connectRole=async()=>({connected:()=>true,close:async()=>{
    closeAttempts++;
    if (closeAttempts===1) { entered.resolve(); return closing.promise; }
  }, agent:{receiptsSupported:async()=>{throw new Error('enable receipts failure');}}});
  coordinator=createBotCoordinator(options,createRuntime);
  await coordinator.start();
  const service=await coordinator.management();
  const generation=(await service.listLocal())[0].generation;
  const enabling=service.enable({managerAppId:managerId,ownerOpenId:'owner',chatId:'private',messageId:'list',privateChat:true},roleId,generation).catch(e=>e.message);
  await entered.promise;
  await coordinator.dispose();
  closing.reject(new Error('first host close failed'));
  const enableError=await enabling;
  const retry=await coordinator.dispose().then(()=>null,e=>e.message);
  const final=JSON.parse(await readFile(catalogFile,'utf8'));
  const {claimBotLease}=await import('../../server/bots/coordinator.ts');
  const canonical=await (await import('node:fs/promises')).realpath(root);
  const rootLease=await claimBotLease('root:'+(process.platform==='win32'?canonical.toLowerCase():canonical)).catch(()=>null);
  await rootLease?.();
  console.log({rootLeaseReleased:!!rootLease});
  const appLease=await claimBotLease('app:'+roleId).catch(()=>null);
  await appLease?.();
  console.log({enableError,retry,closeAttempts,enabledAfterLateRollback:final.apps[roleId].enabled,appLeaseReleased:!!appLease});
  coordinator=undefined;
  assert.deepEqual({retry,closeAttempts,appLeaseReleased:!!appLease},{retry:null,closeAttempts:2,appLeaseReleased:true});

});

test("C4-返工1-RV-C4-07 late connect success during enable can be retired", async t=>{
  const root = await mkdtemp(join(tmpdir(), 'c4-vertical-'));
  const managerId = 'cli_0000000000000e11', roleId = 'cli_0000000000000ec1', now = '2026-01-01T00:00:00.000Z';
  const manager = assembleStorage(root); await manager.secrets.write({appId:managerId,appSecret:'dummy'});
  await manager.state.update(s => { s.f6AppId=managerId; s.verifiedFeishuIdentity={appId:managerId,openId:'owner',verifiedAt:now}; }); await manager.close();
  const role = assembleStorage(root,roleId); await role.secrets.write({appId:roleId,appSecret:'dummy'});
  await role.state.update(s => { s.f6AppId=roleId; s.verifiedFeishuIdentity={appId:roleId,openId:'owner',verifiedAt:now}; }); await role.close();
  await writeFile(join(root,'bots.v2.json'),JSON.stringify({version:2,legacy:{layout:'root'},apps:{[roleId]:{appId:roleId,name:'Role',description:'',origin:'import',enabled:true,managedBy:{appId:managerId,openId:'owner'},target:{agentId:'agent',cwd:root,ownerOpenId:'owner',boundAt:now}}}}));
  const managerLark = new FakeLark(), roleLark = new FakeLark(), sent = [];
  const feishu = {...managerLark.deps,createClient:(cred,signal,purpose)=>{
    const client=managerLark.deps.createClient(cred,signal,purpose), old=client.im.v1.message.create;
    client.im.v1.message.create=async req=>{if(req.params.receive_id_type!=='open_id')return old(req); sent.push(JSON.parse(req.data.content)); return {code:0,data:{message_id:`msg${sent.length}`,chat_id:'private'}};}; return client;
  }};
  const host = new FakePaseo(new FakeClock());
  let coordinator;
  t.after(async()=>{await coordinator?.dispose();await rm(root,{recursive:true,force:true});});
  const options={root,home:root,feishu,connect:async()=>host,managementAvailable:()=>coordinator.managementAvailable(),
    feishuForApp:async()=>roleLark.deps,connectRole:async()=>({connected:()=>true,close:async()=>{},agent:{receiptsSupported:async()=>true,snapshot:async()=>({archived:false,busy:false})}}),
    setupRegisterApp:async()=>{throw new Error('unexpected');}};


  const catalogFile=join(root,'bots.v2.json');
  const catalog=JSON.parse(await readFile(catalogFile,'utf8')); catalog.apps[roleId].enabled=false;
  await writeFile(catalogFile,JSON.stringify(catalog));
  const entered=Promise.withResolvers(), connecting=Promise.withResolvers();
  let closeAttempts=0;
  options.connectRole=async()=>{entered.resolve(); return connecting.promise;};
  coordinator=createBotCoordinator(options,createRuntime);
  await coordinator.start();
  const service=await coordinator.management();
  const generation=(await service.listLocal())[0].generation;
  const enabling=service.enable({managerAppId:managerId,ownerOpenId:'owner',chatId:'private',messageId:'list',privateChat:true},roleId,generation).catch(e=>e.message);
  await entered.promise;
  const disposing=coordinator.dispose();
  if ("success"==='success') connecting.resolve({connected:()=>true,close:async()=>{closeAttempts++;}});
  else connecting.reject(new Error('late connect rejected'));
  await enabling; await disposing;
  const {claimBotLease}=await import('../../server/bots/coordinator.ts');
  const lease=await claimBotLease('app:'+roleId);
  await lease();
  assert.equal(closeAttempts,"success"==='success'?1:0);
  assert.equal(roleLark.started,0);
  assert.equal(JSON.parse(await readFile(catalogFile,'utf8')).apps[roleId].enabled,false);
});

test("C4-返工1-RV-C4-07 late connect rejection during enable can be retired", async t=>{
  const root = await mkdtemp(join(tmpdir(), 'c4-vertical-'));
  const managerId = 'cli_0000000000000e11', roleId = 'cli_0000000000000ec2', now = '2026-01-01T00:00:00.000Z';
  const manager = assembleStorage(root); await manager.secrets.write({appId:managerId,appSecret:'dummy'});
  await manager.state.update(s => { s.f6AppId=managerId; s.verifiedFeishuIdentity={appId:managerId,openId:'owner',verifiedAt:now}; }); await manager.close();
  const role = assembleStorage(root,roleId); await role.secrets.write({appId:roleId,appSecret:'dummy'});
  await role.state.update(s => { s.f6AppId=roleId; s.verifiedFeishuIdentity={appId:roleId,openId:'owner',verifiedAt:now}; }); await role.close();
  await writeFile(join(root,'bots.v2.json'),JSON.stringify({version:2,legacy:{layout:'root'},apps:{[roleId]:{appId:roleId,name:'Role',description:'',origin:'import',enabled:true,managedBy:{appId:managerId,openId:'owner'},target:{agentId:'agent',cwd:root,ownerOpenId:'owner',boundAt:now}}}}));
  const managerLark = new FakeLark(), roleLark = new FakeLark(), sent = [];
  const feishu = {...managerLark.deps,createClient:(cred,signal,purpose)=>{
    const client=managerLark.deps.createClient(cred,signal,purpose), old=client.im.v1.message.create;
    client.im.v1.message.create=async req=>{if(req.params.receive_id_type!=='open_id')return old(req); sent.push(JSON.parse(req.data.content)); return {code:0,data:{message_id:`msg${sent.length}`,chat_id:'private'}};}; return client;
  }};
  const host = new FakePaseo(new FakeClock());
  let coordinator;
  t.after(async()=>{await coordinator?.dispose();await rm(root,{recursive:true,force:true});});
  const options={root,home:root,feishu,connect:async()=>host,managementAvailable:()=>coordinator.managementAvailable(),
    feishuForApp:async()=>roleLark.deps,connectRole:async()=>({connected:()=>true,close:async()=>{},agent:{receiptsSupported:async()=>true,snapshot:async()=>({archived:false,busy:false})}}),
    setupRegisterApp:async()=>{throw new Error('unexpected');}};


  const catalogFile=join(root,'bots.v2.json');
  const catalog=JSON.parse(await readFile(catalogFile,'utf8')); catalog.apps[roleId].enabled=false;
  await writeFile(catalogFile,JSON.stringify(catalog));
  const entered=Promise.withResolvers(), connecting=Promise.withResolvers();
  let closeAttempts=0;
  options.connectRole=async()=>{entered.resolve(); return connecting.promise;};
  coordinator=createBotCoordinator(options,createRuntime);
  await coordinator.start();
  const service=await coordinator.management();
  const generation=(await service.listLocal())[0].generation;
  const enabling=service.enable({managerAppId:managerId,ownerOpenId:'owner',chatId:'private',messageId:'list',privateChat:true},roleId,generation).catch(e=>e.message);
  await entered.promise;
  const disposing=coordinator.dispose();
  if ("rejection"==='success') connecting.resolve({connected:()=>true,close:async()=>{closeAttempts++;}});
  else connecting.reject(new Error('late connect rejected'));
  await enabling; await disposing;
  const {claimBotLease}=await import('../../server/bots/coordinator.ts');
  const lease=await claimBotLease('app:'+roleId);
  await lease();
  assert.equal(closeAttempts,"rejection"==='success'?1:0);
  assert.equal(roleLark.started,0);
  assert.equal(JSON.parse(await readFile(catalogFile,'utf8')).apps[roleId].enabled,false);
});
test("BC-合并 迟到启用在建连窗口撤权时零 WS 且目录仍停用", { timeout: 8000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "bc-enable-"));
  const managerId = "cli_0000000000000bc1", roleId = "cli_0000000000000bc2";
  const verifiedAt = "2026-01-01T00:00:00.000Z";
  const manager = assembleStorage(root);
  await manager.state.update(state => {
    state.f6AppId = managerId;
    state.verifiedFeishuIdentity = { appId: managerId, openId: "manager", verifiedAt };
  });
  await manager.close();
  const role = assembleStorage(root, roleId);
  await role.secrets.write({ appId: roleId, appSecret: "fixture" });
  await role.state.update(state => {
    state.f6AppId = roleId;
    state.verifiedFeishuIdentity = { appId: roleId, openId: "owner", verifiedAt };
  });
  await role.close();
  const catalogFile = join(root, "bots.v2.json");
  await writeFile(catalogFile, JSON.stringify({ version: 2, legacy: null, apps: {
    [roleId]: { appId: roleId, name: "Role", description: "", origin: "import", enabled: false,
      managedBy: { appId: managerId, openId: "manager" },
      target: { agentId: "agent", cwd: root, ownerOpenId: "owner", boundAt: verifiedAt } },
  } }));
  const socket = new FakeLark();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let managerState;
  const lookups = [];
  const coordinator = createBotCoordinator({
    root, home: root,
    claimApplication: async () => async () => {},
    feishuForApp: async () => { entered.resolve(); await release.promise; return socket.deps; },
    connectRole: async () => ({ connected: () => true, close: async () => {},
      agent: { receiptsSupported: async () => true, snapshot: async () => ({ archived: false, busy: false }) } }),
  }, deps => ({
    start: async () => { managerState = (await deps.prepareStorage()).state; },
    dispose: async () => {},
    status: () => ({ state: "running" }),
    connectionStatus: () => ({ appId: managerId, connection: "ready" }),
    modelName: async agentId => { lookups.push(agentId); return "fixture-model"; },
  }));
  t.after(async () => {
    release.resolve();
    await coordinator.dispose();
    await rm(root, { recursive: true, force: true });
  });
  await coordinator.start();
  const service = await coordinator.management();
  const [row] = await service.listLocal();
  assert.equal(row.profile, "fixture-model");
  assert.deepEqual(lookups, ["agent"]);
  const context = { managerAppId: managerId, ownerOpenId: "manager", chatId: "private", messageId: "list",
    privateChat: true, verifiedAt };
  const enabling = assert.rejects(service.enable(context, roleId, row.generation));
  await entered.promise;
  const during = JSON.parse(await readFile(catalogFile, "utf8")).apps[roleId].enabled;
  await managerState.update(state => {
    state.verifiedFeishuIdentity.verifiedAt = "2026-01-02T00:00:00.000Z";
  });
  release.resolve();
  await enabling;
  const after = JSON.parse(await readFile(catalogFile, "utf8")).apps[roleId].enabled;
  assert.deepEqual({ sockets: socket.started, during, after }, { sockets: 0, during: false, after: false });
});
