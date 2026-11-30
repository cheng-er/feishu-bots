import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createManagementHandler } from '../../server/bots/management-handler.ts';

test('C4-02 菜单发列表，确认卡绑定来源与主人，回调执行服务', async () => {
  const calls: string[] = [];
  const deliveries: object[] = [];
  const context = { managerAppId: 'manager', ownerOpenId: 'owner', chatId: 'chat', messageId: 'list', privateChat: true };
  const service = {
    list: async (ctx: typeof context) => { calls.push('list:' + ctx.messageId); return { rows: [{ appId:'role', name:'Bot', status:'online' as const, model:'Pro', cwd:'/a', generation:'gen' }] }; },
    prepare: async (_ctx: typeof context, action: string, app: string, gen: string) => { calls.push(`prepare:${action}:${app}:${gen}`); return { token:'tok', inFlightCount: 3 }; },
    bindConfirmation: async (_ctx: typeof context, token: string, id: string) => { calls.push(`bind:${token}:${id}`); },
    confirm: async (ctx: typeof context, token: string) => { calls.push(`confirm:${ctx.messageId}:${token}`); },
    cancel: async () => {}, enable: async () => {},
  };
  const handler = createManagementHandler({ appId:'manager', locale:'zh-CN', identity: () => ({appId:'manager',openId:'owner',verifiedAt:'v1'}), service,
    send: async (_owner, card) => { deliveries.push(card); return {chatId:'chat', messageId: deliveries.length === 1 ? 'list' : 'confirmation'}; },
    update: async (_id, card) => { deliveries.push(card); },
  });
  await handler.menu({eventKey:'list_bots', operatorOpenId:'owner'});
  assert.deepEqual(calls, ['list:list']);
  await handler.action({ operatorOpenId:'intruder', chatId:'chat', messageId:'list', value:{action:'disable',appId:'role',generation:'gen'} });
  assert.equal(calls.length, 1);
  const entered = await handler.action({ operatorOpenId:'owner', chatId:'chat', messageId:'list', value:{action:'disable',appId:'role',generation:'gen'} });
  assert.deepEqual(calls.slice(1), ['list:list','prepare:disable:role:gen','bind:tok:list']);
  assert.match(JSON.stringify(entered.card?.data), /还有 3 个任务在进行/);
  await handler.action({ operatorOpenId:'owner', chatId:'chat', messageId:'list', value:{action:'confirm', op:'disable', appId:'role', generation:'gen', token:'tok'} });
  assert.ok(calls.includes('confirm:list:tok'));
  assert.equal(calls.at(-1), 'list:list');
});

test('C4-17 身份在准备确认时变化，不发送角色确认卡', async () => {
  let identity = {appId:'manager',openId:'owner',verifiedAt:'v1'}; const sent: object[]=[];
  const service = {list:async()=>({rows:[{appId:'role',name:'Bot',status:'online' as const,model:'P',cwd:'/a',generation:'g'}]}),
    prepare:async()=>{identity={...identity,verifiedAt:'v2'};return {token:'t',inFlight:false,inFlightCount:0};},
    bindConfirmation:async()=>{throw new Error('must not bind');},confirm:async()=>{},cancel:async()=>{},enable:async()=>{}};
  const handler=createManagementHandler({appId:'manager',locale:'zh-CN',identity:()=>identity,service,
    send:async(_owner,card)=>{sent.push(card);return {chatId:'chat',messageId:'list'};},update:async()=>{}});
  await handler.menu({eventKey:'list_bots',operatorOpenId:'owner'});
  const result=await handler.action({operatorOpenId:'owner',chatId:'chat',messageId:'list',value:{action:'disable',appId:'role',generation:'g'}});
  assert.equal(result.toast?.type,'error'); assert.equal(sent.length,1);
});
