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

function findButton(card, name) {
  const queue = [card];
  while (queue.length) {
    const value = queue.shift();
    if (!value || typeof value !== 'object') continue;
    if (value.action === name) return value;
    queue.push(...Object.values(value));
  }
  throw new Error('missing button ' + name);
}

function findOverflow(card, optionValue) {
  const queue = [card];
  while (queue.length) {
    const node = queue.shift();
    if (!node || typeof node !== 'object') continue;
    if (node.tag === 'overflow' && Array.isArray(node.options) && node.options.some(o => o.value === optionValue)) {
      return { value: node.value, option: optionValue };
    }
    queue.push(...Object.values(node));
  }
  throw new Error('missing overflow option ' + optionValue);
}

test('C4-09 管家菜单到管理卡停用、启用、删除隔离记录', async t => {
  const root = await mkdtemp(join(tmpdir(), 'c4-vertical-'));
  const managerId = 'cli_0000000000000101', roleId = 'cli_0000000000000102', now = '2026-01-01T00:00:00.000Z';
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
  coordinator=createBotCoordinator(options,createRuntime);
  await coordinator.start();
  const menu=wireEvent({event_key:'list_bots',operator:{operator_id:{open_id:'owner'}}},'application.bot.menu_v6'); menu.header.app_id=managerId;
  await managerLark.invoke(menu);
  assert.equal(sent.length,1); assert.equal(managerLark.patched.length,1);
  const click=async (value,id,option)=>{const action=wireCardAction(value,{chatId:'private',messageId:id}); if(option!==undefined){action.event.action.tag='overflow';action.event.action.option=option;} action.header.app_id=managerId; return managerLark.invoke(action);};
  const disOverflow=findOverflow(managerLark.patched.at(-1).card,'disable');
  const disConfirm=await click(disOverflow.value,'msg1',disOverflow.option);
  assert.equal(disConfirm.card.type,'raw'); assert.equal(sent.length,1);
  const disabled=await click(findButton(disConfirm.card.data,'confirm'),'msg1');
  assert.equal(disabled.toast.type,'info');
  assert.equal(coordinator.status(roleId).connection,'stopped');
  roleLark.autoReady=false;
  const enabling=click(findButton(disabled.card.data,'enable'),'msg1');
  for (let i=0;i<100 && roleLark.sockets.length<2;i++) await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(coordinator.status(roleId).connection,'connecting');
  roleLark.sockets.at(-1).onReady();
  const enabled=await enabling;
  assert.equal(enabled.toast.type,'info'); assert.equal(coordinator.status(roleId).connection,'ready');
  const delOverflow=findOverflow(enabled.card.data,'delete');
  const delConfirm=await click(delOverflow.value,'msg1',delOverflow.option);
  assert.equal(delConfirm.card.type,'raw'); assert.equal(sent.length,1);
  assert.equal((await click(findButton(delConfirm.card.data,'confirm'),'msg1')).toast.type,'info');
  assert.equal((await (await coordinator.management()).listLocal()).length,0);
  assert.equal(roleLark.closed,2);
  // Simulate a crash after catalog removal but before the terminal journal write.
  await coordinator.dispose();
  const path=join(root,'management.v1.json'); const journal=JSON.parse(await readFile(path,'utf8'));
  const deletion=journal.operations.find(op=>op.action==='delete'); deletion.state='cleaned';
  await writeFile(path,JSON.stringify(journal));
  coordinator=createBotCoordinator(options,createRuntime); await coordinator.start();
  assert.equal((await (await coordinator.management()).listLocal()).length,0);
  assert.equal(JSON.parse(await readFile(path,'utf8')).operations.find(op=>op.action==='delete').state,'done');
});
