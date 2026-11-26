import assert from "node:assert/strict";
import test from "node:test";
import { f6Get, f6CreateChat } from "../../shared/contracts.ts";
import { registerF6 } from "../../server/rpc/register.ts";

test("M5b-F6-04 RPC selects the requested app and preserves the legacy default",async()=>{
  const appId="cli_0000000000000222", handlers=new Map(), calls=[];
  const api=label=>({get:()=>({identity:null,challenge:null,operations:[],label}),
    create:async(input)=>{calls.push([label,input]);return {operation:{id:label}};}});
  const legacy=api("legacy"), role=api("role");
  const cleanup=registerF6({handle:(contract,handler)=>handlers.set(contract.name,handler)},legacy,id=>id===appId?role:undefined);
  assert.deepEqual(f6Get.input.parse({appId}),{appId});
  const selected=await handlers.get("f6.get")({appId},{});
  assert.equal(selected.label,"role");
  assert.equal((await handlers.get("f6.get")({},{})).label,"legacy");
  const input=f6CreateChat.input.parse({appId,agentId:"agent",previousOperationId:null});
  await handlers.get("f6.create")(input,{paseo:{}});
  assert.deepEqual(calls,[["role",{agentId:"agent",previousOperationId:null}]]);
  cleanup();
});
