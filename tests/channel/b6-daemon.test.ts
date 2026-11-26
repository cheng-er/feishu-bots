import { test } from "node:test";
import assert from "node:assert/strict";
import * as daemon from "../../server/paseo/daemon.ts";

test("B6-03 host catalog queries only enabled available providers and fetches live models", async () => {
  const read=(daemon as Record<string,any>).readWizardCatalog; assert.equal(typeof read,"function");
  const calls:string[]=[]; let closed=0;
  const connect=async()=>({api:{providers:{waitForReady:async()=>({entries:[{provider:"codex",label:"Codex",enabled:true,status:"ready",modes:[{id:"auto",label:"Default"}]},{provider:"off",label:"Off",enabled:false,status:"ready",modes:[]},{provider:"bad",label:"Bad",enabled:true,status:"unavailable",modes:[]}]}),listModels:async(provider:string)=>{calls.push(provider);return {models:[{id:"m",label:"Model",thinkingOptions:[]}],error:null};}}},close:async()=>{closed++;}});
  const rows=await read("/isolated", {connect});
  assert.deepEqual(calls,["codex"]);assert.equal(rows.length,1);assert.equal(rows[0].models[0].id,"m");assert.equal(closed,1);
  await assert.rejects(read("/isolated",{connect:async()=>({api:{providers:{waitForReady:async()=>{throw Error("offline");}}},close:async()=>{closed++;}})}));
  assert.equal(closed,2);
});
