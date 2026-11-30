import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createManagementHandler } from '../../server/bots/management-handler.ts';


test('C4-返工1-RV-C4-06 enable refresh cannot publish rows after verifiedAt changes', async () => {
  let identity={appId:'manager',openId:'owner',verifiedAt:'v1'};
  let reads=0, updates=0;
  const service={list:async()=>{
    if (++reads===2) identity={...identity,verifiedAt:'v2'};
    return {rows:[{appId:'role',name:'Bot',status:'online' as const,model:'P',cwd:'/a',generation:'g'}]};
  },prepare:async()=>{throw new Error('unexpected prepare');},bindConfirmation:async()=>{},confirm:async()=>{},cancel:async()=>{},enable:async()=>{}};
  const handler=createManagementHandler({appId:'manager',locale:'zh-CN',identity:()=>identity,service,
    send:async()=>({chatId:'chat',messageId:'list'}),update:async()=>{updates++;}});
  await handler.menu({eventKey:'list_bots',operatorOpenId:'owner'});
  const result=await handler.action({operatorOpenId:'owner',chatId:'chat',messageId:'list',value:{action:'enable',appId:'role',generation:'g'}});
  console.log({updates,updatedCardReturned:!!result.card});
  assert.deepEqual({updates,updatedCardReturned:!!result.card},{updates:1,updatedCardReturned:false});
});

test('C4-返工1 confirm refresh does not publish after owner generation changes', async () => {
  let identity={appId:'manager',openId:'owner',verifiedAt:'v1'}, reads=0, updates=0, sends=0;
  const service={list:async()=>{
    if (++reads===4) identity={...identity,verifiedAt:'v2'};
    return {rows:[{appId:'role',name:'Bot',status:'online' as const,model:'P',cwd:'/a',generation:'g'}]};
  },prepare:async()=>({token:'token',inFlight:false,inFlightCount:0}),bindConfirmation:async()=>{},confirm:async()=>{},cancel:async()=>{},enable:async()=>{}};
  const handler=createManagementHandler({appId:'manager',locale:'zh-CN',identity:()=>identity,service,
    send:async()=>({chatId:'chat',messageId:++sends===1?'list':'confirm'}),update:async()=>{updates++;}});
  await handler.menu({eventKey:'list_bots',operatorOpenId:'owner'});
  await handler.action({operatorOpenId:'owner',chatId:'chat',messageId:'list',value:{action:'disable',appId:'role',generation:'g'}});
  const result=await handler.action({operatorOpenId:'owner',chatId:'chat',messageId:'list',value:{action:'confirm',op:'disable',appId:'role',generation:'g',token:'token'}});
  assert.equal(updates,1);
  assert.equal(result.card,undefined);
});
