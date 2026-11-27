import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MediaFileStore,MediaRequestStore} from '../../server/store/media-files.ts';
import {savePendingStop} from '../../server/store/pending-stops.ts';

const binding={agentId:'agent',chatId:'chat',ownerOpenId:'owner',boundAt:'2026-01-01T00:00:00Z'};
async function harness(t) {
 const root=await fs.mkdtemp(join(tmpdir(),'polish-fences-')); const entered=Promise.withResolvers(),release=Promise.withResolvers();
 const open=fs.open.bind(fs), rename=fs.rename.bind(fs), renameSync=syncFs.renameSync.bind(syncFs), rm=fs.rm.bind(fs); let publishes=0;
 t.mock.method(fs,'open',async (...args)=>{
   const handle=await open(...args); const close=handle.close.bind(handle);
   handle.close=async()=>{await close(); entered.resolve(); await release.promise;}; return handle;
 });
 t.mock.method(fs,'rename',async (...args)=>{publishes++;return rename(...args);});
 t.mock.method(syncFs,'renameSync',(...args)=>{publishes++;return renameSync(...args);});
 syncBuiltinESMExports();
 t.after(async()=>{release.resolve();t.mock.restoreAll();syncBuiltinESMExports();await rm(root,{recursive:true,force:true});});
 return {root,entered,release,publishes:()=>publishes};
}

test('polish2 request ledger checks aborted writer at the publish boundary',async t=>{
 const h=await harness(t), controller=new AbortController();
 const store=new MediaRequestStore({root:h.root,signal:controller.signal,now:()=>binding.boundAt});
 await store.load();
 const scope={...binding,appId:'cli_1',operation:'send_file',requestId:'req'}; delete scope.ownerOpenId;
 const result=store.admit(scope,'a'.repeat(64)).then(()=>null,e=>e);
 await h.entered.promise; controller.abort(); h.release.resolve(); const error=await result;
 assert.equal(h.publishes(),0,'aborted writer must not publish the ledger');
 assert.ok(error);
});

test('polish2 pending stop checks authorization immediately before every publication',async t=>{
 const h=await harness(t);let current=true;
 const result=savePendingStop(h.root,{jobId:'job',binding},()=>{if(!current)throw new Error('revoked');}).then(()=>null,e=>e);
 await h.entered.promise;current=false;h.release.resolve();const error=await result;
 assert.equal(h.publishes(),0,'no transient journal publication');assert.match(error?.message??'',/revoked/);
});

test('polish2 media file checks authorization immediately before publication',async t=>{
 const h=await harness(t);let current=true;
 const result=new MediaFileStore({root:h.root}).save({binding,jobId:'job',extension:'txt',bytes:Buffer.from('hello'),now:binding.boundAt},()=>{if(!current)throw new Error('revoked');}).then(()=>null,e=>e);
 await h.entered.promise;current=false;h.release.resolve();const error=await result;
 assert.equal(h.publishes(),0,'no transient attachment publication');assert.match(error?.message??'',/revoked/);
});
