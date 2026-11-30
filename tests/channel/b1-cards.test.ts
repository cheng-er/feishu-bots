import { test } from "node:test";
import assert from "node:assert/strict";
import * as cards from "../../server/bots/setup-cards.ts";
import { createWizardSnapshot } from "../../shared/provision.ts";
const api = cards as Record<string, any>;
const snapshot = createWizardSnapshot([{provider:"codex",label:"Codex",enabled:true,status:"ready",modes:[],models:[{id:"m",label:"Model",thinkingOptions:[]}]}], {version:1,directories:[{key:"work",name:"Work",path:"C:\\secret-path"}],autoCreateRoot:"C:\\root"});
test("B1-05 form card uses JSON 2.0, required fields and server-issued form identity",()=>{
 const card=api.setupWizardCard({locale:"zh-CN",formId:"form-1",revision:0,step:1,snapshot,draft:{}});assert.equal(card.schema,"2.0");const form=card.body.elements.find((e:any)=>e.tag==="form");assert.equal(form?.tag,"form");
 const pm=card.body.elements.find((e:any)=>e.tag==="select_static"&&e.name==="providerModel");
 const inputs=form.elements.filter((e:any)=>e.tag==="input"||e.tag==="select_static");
 // P026-G6：厂商·模型下拉在表单外带 callback，表单内是必填的名字输入框，没有目录。
 assert.deepEqual(inputs.map((e:any)=>[e.name,e.required]),[["role",true]]);
 assert.ok(pm);
 assert.deepEqual(pm.options.map((o:any)=>o.value),[JSON.stringify(["codex","m"])]);
 const submitBtn=form.elements.find((e:any)=>e.tag==="column_set").columns[0].elements[0];
 assert.equal(submitBtn.form_action_type,"submit");assert.equal(submitBtn.behaviors[0].type,"callback");assert.deepEqual(submitBtn.behaviors[0].value,{action:"new_bot_submit",formId:"form-1",revision:0,direction:"create",draft:{provider:"codex",model:"m"}});
 assert.ok(!JSON.stringify(card).includes("secret-path"));assert.ok(!JSON.stringify(card).includes("C:\\\\root"));assert.notEqual(JSON.stringify(card),JSON.stringify(api.setupWizardCard({locale:"en",formId:"form-1",revision:0,step:1,snapshot,draft:{}})));
});
test("B1-06 confirmation card opens only its HTTPS URL and supports cancellation", () => {
  assert.equal(typeof api.setupConfirmationCard, "function");
  const card = api.setupConfirmationCard({ locale: "en", operationId: "op-1", url: "https://example.test/confirm", expiresInSeconds: 60 });
  // P022：正文、有效期（灰字，按分钟）分开；两个按钮放进同一行。
  const [body, expiry, row] = card.body.elements;
  const [open, cancel] = row.columns.map((column: { elements: object[] }) => column.elements[0]);
  assert.equal(body.tag, "div");
  assert.equal(expiry.text.content, "Link expires in 1 min");
  const chinese = api.setupConfirmationCard({ locale: "zh-CN", operationId: "op-1", url: "https://example.test/confirm", expiresInSeconds: 3600 });
  assert.equal(chinese.body.elements[1].text.content, "链接 60 分钟内有效");
  assert.equal(open.behaviors[0].type, "open_url");
  for (const k of ["default_url", "pc_url", "android_url", "ios_url"]) assert.equal(open.behaviors[0][k], "https://example.test/confirm");
  assert.deepEqual(cancel.behaviors[0].value, { action: "new_bot_cancel", operationId: "op-1" });
  assert.throws(() => api.setupConfirmationCard({ locale: "en", operationId: "op", url: "javascript:alert(1)", expiresInSeconds: 60 }));
});

test("B1-07 final cards have no active buttons or confirmation URL", () => {
  assert.equal(typeof api.setupResultCard, "function");
  for (const state of ["created", "failed"]) {
    const card = api.setupResultCard({ locale: "zh-CN", state });
    assert.equal(card.schema, "2.0");
    assert.equal(JSON.stringify(card).includes('"behaviors"'), false);
    assert.equal(JSON.stringify(card).includes('open_url'), false);
  }
});
