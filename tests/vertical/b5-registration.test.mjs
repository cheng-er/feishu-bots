import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BotOperationsStore } from '../../server/store/bot-operations.ts';
import { SecretStore } from '../../server/store/secret-store.ts';
import { acceptProvision } from '../../server/bots/provision.ts';
import { ProvisionRegistration } from '../../server/channel/feishu/register-app.ts';

for (const creator of [{ open_id: 'creator', union_id: 'union' }, undefined]) test(`B5-register ${creator ? 'binds creator and retains union' : 'fails closed without creator'}`, async () => {
 const root = await mkdtemp(join(tmpdir(), 'b5-register-'));
 const store = new BotOperationsStore({root}); await store.load();
 const secret = new SecretStore(join(root, 'cli_new'));
 try {
  await acceptProvision(store, {id:'op1',managerAppId:'cli_manager',managerOwnerOpenId:'owner',formMessageId:'form',name:'Bot',description:'',profileId:'p',profileFingerprint:'fp',cwd:root});
  const svc = new ProvisionRegistration({store, secrets: () => secret, locale:'en', cards:{send:async ()=>'card',update:async()=>{}}, registerApp: async options => { await options.onQRCodeReady({url:'https://example.test',expireIn:120}); return {client_id:'cli_new',client_secret:'secret',user_info:creator}; }});
  const result = await svc.start('op1');
  if (creator) { assert.equal(result.agentOwnerOpenId, 'creator'); assert.equal(result.creatorUnionId, 'union'); assert.equal(result.phase, 'verifying_owner'); }
  else { assert.equal(result.phase,'needs_reconciliation'); assert.equal(result.agentOwnerOpenId, undefined); }
 } finally { await secret.close(); await store.close(); await rm(root,{recursive:true,force:true}); }
});

test('B5 old confirmation card after restart is safely rejected', async () => {
 const root=await mkdtemp(join(tmpdir(),'b5-old-card-')); const store=new BotOperationsStore({root}); await store.load();
 await store.update(d=>{d.operations.old={id:'old',managerAppId:'cli_manager',managerOwnerOpenId:'owner',managerVerifiedAt:'2026-01-01T00:00:00Z',formMessageId:'form',formChatId:'private',confirmationMessageId:'card',phase:'verifying_owner',name:'bot',description:'',profileId:'p',profileFingerprint:'fp',cwd:root,appId:'cli_new',creatorOpenId:'creator'};});
 const {createSetupService}=await import('../../server/bots/manager-menu.ts');
 const ports={root,appId:'cli_manager',locale:'en',store,identity:()=>({appId:'cli_manager',openId:'owner',verifiedAt:'2026-01-01T00:00:00Z'}),config:async()=>({profiles:[],directories:{version:1,directories:[]}}),send:async()=>({messageId:'x',chatId:'private'}),update:async()=>{},secrets:()=>({read:async()=>null,write:async()=>{}}),registerApp:async()=>{throw new Error('must not register');}};
 try { let svc=await createSetupService(ports); await svc.stop(); svc=await createSetupService(ports); const result=await svc.action({operatorOpenId:'owner',chatId:'private',messageId:'card',value:{action:'new_bot_cancel',operationId:'old'}}); assert.equal(result.toast.type,'error'); assert.equal(store.get().operations.old.phase,'verifying_owner'); await svc.stop(); } finally {await store.close(); await rm(root,{recursive:true,force:true});}
});
