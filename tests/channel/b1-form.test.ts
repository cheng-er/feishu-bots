import { test } from "node:test";
import assert from "node:assert/strict";
import {createWizardSnapshot,validateWizardSelection} from "../../shared/provision.ts";
const providers=[{provider:"codex",label:"Codex",enabled:true,status:"ready",modes:[{id:"auto",label:"Auto"}],models:[{id:"m",label:"Model",thinkingOptions:[{id:"high",label:"High"}]}]}];
const dirs={version:1,directories:[{key:"work",name:"Work",path:"C:\\Work"}],autoCreateRoot:"C:\\Bots"};
const input={role:"  Translator  ",directoryKey:"work",provider:"codex",model:"m",thinkingOptionId:"high",modeId:"auto"};
test("B1-02 valid form normalizes role and resolves only trusted directory keys",()=>{
 const snapshot=createWizardSnapshot(providers,dirs),result=validateWizardSelection(input,snapshot);assert.equal(result.ok,true);if(!result.ok)return;
 assert.equal(result.value.role,"Translator");assert.deepEqual(result.value.directory,{kind:"preset",key:"work",path:"C:\\Work"});
 const auto=validateWizardSelection({...input,directoryKey:"__auto__"},snapshot);assert.equal(auto.ok,true);if(auto.ok)assert.deepEqual(auto.value.directory,{kind:"auto",root:"C:\\Bots"});
});
test("B1-03 missing and tampered choices are rejected",()=>{
 const snapshot=createWizardSnapshot(providers,dirs);for(const value of [null,{}, {...input,role:" "},{...input,provider:["codex"]},{...input,provider:"unknown"},{...input,directoryKey:"C:\\Work"},{...input,role:"a".repeat(201)},{...input,modeId:"forged"}]) assert.equal(validateWizardSelection(value,snapshot).ok,false);
});
test("B1-04 unavailable provider or model requires a new selection",()=>{
 const changed=structuredClone(providers);changed[0].enabled=false;assert.equal(validateWizardSelection(input,createWizardSnapshot(changed,dirs)).ok,false);
 const noModel=structuredClone(providers);noModel[0].models=[];assert.equal(validateWizardSelection(input,createWizardSnapshot(noModel,dirs)).ok,false);
});
