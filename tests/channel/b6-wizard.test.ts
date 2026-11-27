import { test } from "node:test";
import assert from "node:assert/strict";
import * as provision from "../../shared/provision.ts";
import * as cards from "../../server/bots/setup-cards.ts";

const api = provision as Record<string, any>, ui = cards as Record<string, any>;
const providers = [
  { provider: "codex", label: "Codex", enabled: true, status: "ready", modes: [{id:"auto",label:"Default Permissions"},{id:"full-access",label:"Full Access"}], models: [{id:"m1",label:"Model One",isDefault:true,thinkingOptions:[{id:"low",label:"Low"},{id:"high",label:"High"}],defaultThinkingOptionId:"high"}] },
  { provider: "claude", label: "Claude", enabled: true, status: "available", modes: [{id:"default",label:"Always Ask"},{id:"bypassPermissions",label:"Bypass"}], models: [{id:"m2",label:"Model Two",isDefault:true,thinkingOptions:[],defaultThinkingOptionId:null}] },
  { provider: "disabled", label: "Disabled", enabled: false, status: "ready", modes: [], models: [] },
  { provider: "offline", label: "Offline", enabled: true, status: "unavailable", modes: [], models: [] },
];
const dirs = { version: 1, directories: [{ key: "work", name: "Work", path: "C:\\Work" }] };

test("B6-01 wizard shows available providers and provider-dependent defaults", () => {
  assert.equal(typeof api.createWizardSnapshot, "function");
  assert.equal(typeof ui.setupWizardCard, "function");
  const snapshot = api.createWizardSnapshot(providers, dirs);
  assert.deepEqual(snapshot.providers.map((p:any)=>p.id), ["codex","claude"]);
  const first = ui.setupWizardCard({locale:"en",formId:"form",revision:0,step:1,snapshot,draft:{}});
  const firstJson=JSON.stringify(first); assert.match(firstJson,/Codex/); assert.match(firstJson,/Claude/); assert.match(firstJson,/Model One/); assert.doesNotMatch(firstJson,/Offline|Disabled|C:\\\\Work/);
  const pm=first.body.elements[0].elements.find((e:any)=>e.name==="providerModel");
  assert.equal(pm.initial_option,JSON.stringify(["codex","m1"]));
  const second = ui.setupWizardCard({locale:"en",formId:"form",revision:1,step:2,snapshot,draft:{role:"Bot",directoryKey:"work",provider:"codex",model:"m1"}});
  const elements=second.body.elements[0].elements;
  assert.equal(elements.find((e:any)=>e.name==="thinkingOptionId").initial_option,"high");
  assert.equal(elements.find((e:any)=>e.name==="modeId").initial_option,"full-access");
});

test("B6-02 live validation rejects unavailable and cross-provider choices", () => {
  assert.equal(typeof api.validateWizardSelection,"function");
  const snapshot=api.createWizardSnapshot(providers,dirs);
  const selection={role:"Bot",directoryKey:"work",provider:"codex",model:"m1",thinkingOptionId:"high",modeId:"auto"};
  assert.equal(api.validateWizardSelection(selection,snapshot).ok,true);
  for(const bad of [{...selection,provider:"offline"},{...selection,model:"m2"},{...selection,thinkingOptionId:"bogus"},{...selection,modeId:"bypassPermissions"},{...selection,directoryKey:"C:\\Work"}]) assert.equal(api.validateWizardSelection(bad,snapshot).ok,false);
  const changed=structuredClone(snapshot); changed.providers=changed.providers.filter((p:any)=>p.id!=="codex");
  assert.equal(api.validateWizardSelection(selection,changed).ok,false);
});
