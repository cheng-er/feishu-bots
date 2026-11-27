import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AgentOwnership,BotCatalogStore} from '../../server/store/bot-catalog.ts';
import {StateStore} from '../../server/store/state-store.ts';
import {BotOperationsStore} from '../../server/store/bot-operations.ts';

test('M5c-R1 role assignment remains occupied in the disk-to-memory publication window', async t=>{
 const root=await mkdtemp(join(tmpdir(),'m5c-publish-'));const catalog=new BotCatalogStore({root}),legacy=new StateStore({root}),operations=new BotOperationsStore({root});
 await catalog.load();await legacy.load();await operations.load();await catalog.update(d=>{d.apps.cli_a={appId:'cli_a',name:'a',description:'',origin:'import',managedBy:{appId:'cli_manager',openId:'owner'},enabled:false,target:null};});
 const owner=new AgentOwnership({catalog,legacy,operations});const original=fs.rename;let observed;
 fs.rename=async(...args)=>{await original(...args);if(String(args[1]).endsWith('bots.v2.json'))observed=owner.isRoleOwned?.('target') ?? Object.values(catalog.get().apps).some(r=>r.target?.agentId==='target');};syncBuiltinESMExports();
 t.after(async()=>{fs.rename=original;syncBuiltinESMExports();await Promise.all([catalog.close(),legacy.close(),operations.close()]);await rm(root,{recursive:true,force:true});});
 await owner.assignRole('cli_a',{agentId:'target',cwd:root,ownerOpenId:'owner',boundAt:'generation'});
 assert.equal(observed,true,'the target is occupied immediately after the directory is published');
});

test('M5c-R1 pending reservation clears on failure and shares state between ownership instances', async t=>{
 const root=await mkdtemp(join(tmpdir(),'m5c-pending-'));const catalog=new BotCatalogStore({root}),legacy=new StateStore({root}),operations=new BotOperationsStore({root});
 await catalog.load();await legacy.load();await operations.load();
 t.after(async()=>{await Promise.all([catalog.close(),legacy.close(),operations.close()]);await rm(root,{recursive:true,force:true});});
 const first=new AgentOwnership({catalog,legacy,operations}),second=new AgentOwnership({catalog,legacy,operations});
 const pending=first.assignRole('cli_missing',{agentId:'target',cwd:root,ownerOpenId:'owner',boundAt:'generation'});
 assert.equal(second.isRoleOwned('target'),true);await assert.rejects(pending,/Unknown application/);assert.equal(second.isRoleOwned('target'),false);
});

test('M5c-R1 planned reservation remains occupied immediately after operations file publication', async t=>{
 const root=await mkdtemp(join(tmpdir(),'m5c-op-publish-'));const catalog=new BotCatalogStore({root}),legacy=new StateStore({root}),operations=new BotOperationsStore({root});
 await catalog.load();await legacy.load();await operations.load();const owner=new AgentOwnership({catalog,legacy,operations});const original=fs.rename;let observed;
 fs.rename=async(...args)=>{await original(...args);if(String(args[1]).endsWith('bot-operations.v1.json'))observed=owner.isRoleOwned('planned');};syncBuiltinESMExports();
 t.after(async()=>{fs.rename=original;syncBuiltinESMExports();await Promise.all([catalog.close(),legacy.close(),operations.close()]);await rm(root,{recursive:true,force:true});});
 await owner.updateOperations(d=>{d.operations.op={id:'op',managerAppId:'cli_manager',managerOwnerOpenId:'owner',formMessageId:'form',phase:'creating_agent',name:'n',description:'',provider:'codex',model:'m',cwd:root,plannedAgentId:'planned'};});
 assert.equal(observed,true);assert.equal(owner.isRoleOwned('planned'),true);
});

test('顺手项5 concurrent failed assignment retains the successful reservation until publication', async t=>{
 const root=await mkdtemp(join(tmpdir(),'polish-ownership-')); const catalog=new BotCatalogStore({root}),legacy=new StateStore({root}),operations=new BotOperationsStore({root});
 await catalog.load(); await legacy.load(); await operations.load();
 await catalog.update(d=>{d.apps.cli_a={appId:'cli_a',name:'a',description:'',origin:'import',managedBy:{appId:'cli_manager',openId:'owner'},enabled:false,target:null};});
 const owner=new AgentOwnership({catalog,legacy,operations}); const entered=Promise.withResolvers(), release=Promise.withResolvers(); const original=fs.rename;
 fs.rename=async(...args)=>{if(String(args[1]).endsWith('bots.v2.json')){entered.resolve();await release.promise;}return original(...args);}; syncBuiltinESMExports();
 t.after(async()=>{release.resolve();fs.rename=original;syncBuiltinESMExports();await Promise.all([catalog.close(),legacy.close(),operations.close()]);await rm(root,{recursive:true,force:true});});
 const target={agentId:'shared',cwd:root,ownerOpenId:'owner',boundAt:'generation'};
 const failed=owner.assignRole('cli_missing',target); const succeeded=owner.assignRole('cli_a',target);
 await assert.rejects(failed,/Unknown application/); await entered.promise;
 assert.equal(owner.isRoleOwned('shared'),true,'pending successful assignment must remain reserved');
 release.resolve(); await succeeded;
 assert.equal(catalog.get().apps.cli_a.target.agentId,'shared'); assert.equal(owner.isRoleOwned('shared'),true);
});
