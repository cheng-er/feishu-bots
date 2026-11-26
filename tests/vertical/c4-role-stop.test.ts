import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stopRoleTasks } from '../../server/bots/role-stop.ts';

test('C4-06 角色在途任务复用停止命令，确认取消后才标记结束', async t => {
  const root = await mkdtemp(join(tmpdir(), 'c4-stop-')); t.after(() => rm(root, {recursive:true,force:true}));
  const job = { id:'message', requestKey:'role-key', appId:'cli_123', agentId:'agent', ownerOpenId:'owner', chatId:'chat', boundAt:'2026-01-01T00:00:00.000Z', createdAt:'2026-01-02T00:00:00.000Z', dispatch:'sent', after:{epoch:'e',seq:0}, reply:null };
  const state = { jobs: [job], approvals: [] }; let busy = true; const seen:string[] = [];
  const store = { get: () => structuredClone(state), update: async (fn: (s:typeof state)=>void) => { fn(state); return structuredClone(state); } };
  const agent = { stopSnapshot: async () => ({archived:false,busy,activeTurnId:busy?'turn':null}),
    turnOf: async (_id:string, _after:unknown, key:string) => {seen.push(key); return 'turn';},
    cancelAgent: async () => {seen.push('cancel'); busy=false;} };
  await stopRoleTasks({ root, appId:'cli_123', target:{agentId:'agent',ownerOpenId:'owner',boundAt:'2026-01-01T00:00:00.000Z',cwd:'/tmp'}, store, agent, tasks:['message'], stillCurrent:()=>true });
  assert.deepEqual(seen, ['role-key','cancel']);
  assert.equal(state.jobs[0]!.turnEnded, 'canceled');
});

test('C4-07 停止结果未知时保留意图与在途状态', async t => {
  const root = await mkdtemp(join(tmpdir(), 'c4-stop-')); t.after(() => rm(root, {recursive:true,force:true}));
  const job = { id:'message', requestKey:'key', appId:'cli_123', agentId:'agent', ownerOpenId:'owner', chatId:'chat', boundAt:'2026-01-01T00:00:00.000Z', createdAt:'2026-01-02T00:00:00.000Z', dispatch:'sent', after:{epoch:'e',seq:0}, reply:null };
  const state = {jobs:[job], approvals:[]};
  const store = {get:()=>structuredClone(state),update:async fn=>{fn(state);return structuredClone(state);}};
  const agent = {stopSnapshot:async()=>({archived:false,busy:true,activeTurnId:'turn'}),turnOf:async()=> 'turn',cancelAgent:async()=>{throw new Error('unknown');}};
  await assert.rejects(stopRoleTasks({root,appId:'cli_123',target:{agentId:'agent',ownerOpenId:'owner',boundAt:'2026-01-01T00:00:00.000Z',cwd:'/tmp'},store,agent,tasks:['message'],stillCurrent:()=>true}), /stopUncertain/);
  assert.equal(state.jobs[0].stoppedAt, undefined);
  const {loadPendingStops} = await import('../../server/store/pending-stops.ts');
  assert.equal((await loadPendingStops(root)).length,1);
});

test('C4-12 已失效的群会话任务不能取消当前宿主回合', async t => {
  const root = await mkdtemp(join(tmpdir(), 'c4-stop-')); t.after(() => rm(root, {recursive:true,force:true}));
  const state = {jobs:[{id:'message',requestKey:'key',appId:'cli_123',agentId:'agent',ownerOpenId:'owner',chatId:'group',boundAt:'old-generation',createdAt:'2026-01-02T00:00:00.000Z',dispatch:'sent',after:{epoch:'e',seq:0},reply:null}],approvals:[],roleSessions:[{chatId:'group',generation:'new',active:true}]};
  let called = false; const store = {get:()=>structuredClone(state),update:async fn=>{fn(state);return structuredClone(state);}};
  const agent = {stopSnapshot:async()=>{called=true;return {archived:false,busy:true,activeTurnId:'turn'};},turnOf:async()=> 'turn',cancelAgent:async()=>{called=true;}};
  await assert.rejects(stopRoleTasks({root,appId:'cli_123',target:{agentId:'agent',ownerOpenId:'owner',boundAt:'2026-01-01T00:00:00.000Z',cwd:'/tmp'},store,agent,tasks:['message'],stillCurrent:()=>true}), /changed/);
  assert.equal(called,false);
});

test('\u96c6\u6210ABC management stop rejects a null generation for an inactive group', async () => {
  const state = {
    jobs: [{ id: 'message', requestKey: 'key', appId: 'cli_123', agentId: 'agent', ownerOpenId: 'owner',
      chatId: 'group', boundAt: null, createdAt: '2026-01-02T00:00:00.000Z',
      dispatch: 'sent', after: { epoch: 'e', seq: 0 }, reply: null }],
    approvals: [],
    roleSessions: [{ chatId: 'group', generation: 'retired', active: false }],
  };
  let snapshots = 0;
  const store = { get: () => structuredClone(state), update: async fn => { fn(state); return structuredClone(state); } };
  const agent = {
    stopSnapshot: async () => { snapshots++; return null; },
    turnOf: async () => null,
    cancelAgent: async () => {},
  };
  await assert.rejects(stopRoleTasks({
    root: '', appId: 'cli_123', target: { agentId: 'agent', ownerOpenId: 'owner', boundAt: '2026-01-01T00:00:00.000Z', cwd: '/tmp' },
    store, agent, tasks: ['message'], stillCurrent: () => true,
  }), /In-flight task changed/);
  assert.equal(snapshots, 0);
});
