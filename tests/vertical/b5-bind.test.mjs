import test from 'node:test'; import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises'; import { join } from 'node:path'; import { tmpdir } from 'node:os';
import { BotOperationsStore } from '../../server/store/bot-operations.ts'; import { StateStore } from '../../server/store/state-store.ts'; import * as provision from '../../server/bots/provision.ts';
test('B5 creator binding persists and rejects mismatched owner on recovery', async () => {
 assert.equal(typeof provision.bindProvisionOwner,'function'); const bindProvisionOwner=provision.bindProvisionOwner;
 const root=await mkdtemp(join(tmpdir(),'b5-bind-')); const ops=new BotOperationsStore({root}); let state=new StateStore({root:join(root,'role')});
 try { await ops.load(); await state.load(); await ops.update(d=>{d.operations.op={id:'op',appId:'cli_role',phase:'verifying_owner',managerAppId:'cli_manager',managerOwnerOpenId:'manager',managerVerifiedAt:'2026-01-01T00:00:00Z',creatorOpenId:'creator',agentOwnerOpenId:'creator',formMessageId:'form',name:'bot',description:'',profileId:'p',profileFingerprint:'fp',cwd:root};});
 await bindProvisionOwner(ops,state,'op','2026-01-01T00:00:00Z'); assert.equal(state.get().verifiedFeishuIdentity.openId,'creator'); await state.close(); state=new StateStore({root:join(root,'role')}); await state.load(); await bindProvisionOwner(ops,state,'op','2026-01-01T00:00:01Z'); assert.equal(state.get().verifiedFeishuIdentity.verifiedAt,'2026-01-01T00:00:00Z'); await ops.update(d=>{d.operations.op.agentOwnerOpenId='other'}); await assert.rejects(bindProvisionOwner(ops,state,'op','2026-01-01T00:00:02Z')); 
 } finally { await ops.close(); await state.close(); await rm(root,{recursive:true,force:true}); }
});
