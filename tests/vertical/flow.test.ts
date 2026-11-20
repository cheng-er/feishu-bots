import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createRuntime } from "../../server/runtime.ts";
import { FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";

function event(id = "in", chat = "chat", owner = "owner", text = "@_bot hello", sender = "user") {
  return wireEvent({ sender: { sender_id:{open_id:owner}, sender_type:sender },
    message: { message_id:id, chat_id:chat, chat_type:"group", message_type:"text", create_time:"1700000000000",
      content:JSON.stringify({text}), mentions:[{key:"@_bot",id:{open_id:"bot"},mentioned_type:"bot"}] } });
}
async function fixture(t: TestContext, options: { secret?: boolean; corrupt?: boolean; receipts?: boolean } = {}) {
  const home = await mkdtemp(join(tmpdir(),"feishu-flow-"));
  const root = join(home,"plugin-data","feishu-bots");
  const store = new StateStore({root});
  const lark = new FakeLark(), paseo = new FakePaseo(), clock = new FakeClock();
  await store.load();
  await store.update(draft => { for (const [chatId,agentId] of [["chat","agent"],["other","agent-b"]]) {
    draft.bindings.push({chatId,agentId,ownerOpenId:"owner",boundAt:clock.now()});
  } });
  const file = join(root,"state.json");
  if (options.corrupt) await writeFile(file,"{!");
  if (options.secret !== false) await writeAppSecret(root,{appId:"synthetic",appSecret:"example"});
  paseo.receipts = options.receipts ?? true;
  let connects = 0;
  const make = () => createRuntime({home,root,clock,connect:async () => { connects++; return paseo; },
    channel: cred => new FeishuChannel(cred,lark.deps) });
  let runtime = make();
  t.after(async () => { await runtime.stop(); await rm(home,{recursive:true,force:true}); });
  await runtime.start();
  async function until(condition: () => boolean) {
    const end = performance.now() + 3000;
    while (!condition() && performance.now() < end) { clock.advance(0); await tick(); }
    assert.ok(condition(),"condition did not become true");
  }
  return {clock,lark,paseo,file,until,get runtime(){return runtime;},get connects(){return connects;},
    async restart(){ await runtime.stop(); runtime=make(); await runtime.start(); },
    async emit(raw = event()){assert.deepEqual(await lark.emit(raw),{acked:true});},
    async done(){await until(() => runtime.status().pendingJobs === 0);} };
}

test("D5-1-owner-text-to-agent-to-group-card", async t => {
  const f = await fixture(t);
  await f.emit(); await f.done();
  assert.deepEqual(f.paseo.calls,[{id:"agent",text:zhCN.inbound + "\nhello",messageId:"in",activeTurnBehavior:"steer"}]);
  assert.equal(f.lark.sent.length,1);
  assert.equal(f.lark.sent[0].chatId,"chat");
  assert.match(JSON.stringify(f.lark.sent[0].card),/reply/);
});
test("D5-2-concurrent-redelivery", async t => {
  const f = await fixture(t);
  await Promise.all([f.emit(),f.emit()]); await f.done();
  await f.emit();
  assert.equal(f.paseo.calls.length,1); assert.equal(f.lark.sent.length,1);
});
test("D5-3-restart-after-dispatch", async t => {
  const f = await fixture(t);
  f.paseo.finish = "timeout";
  await f.emit(); await f.until(() => f.paseo.waits > 0 && f.clock.pending > 0);
  assert.equal(JSON.parse(await readFile(f.file,"utf8")).jobs[0].dispatch,"sent");
  f.paseo.finish = "idle";
  await f.restart(); await f.done();
  assert.equal(f.paseo.calls.length,1); assert.equal(f.lark.sent.length,1);
});
test("D5-4-second-card-rate-limit", async t => {
  const f = await fixture(t);
  f.paseo.response = "x".repeat(21000);
  f.lark.sendResults.push({code:0,data:{message_id:"first"}},{code:230020});
  await f.emit(); await f.until(() => f.lark.sent.length === 2 && f.clock.pending > 0);
  f.clock.advance(999); assert.equal(f.lark.sent.length,2);
  f.clock.advance(1); await f.done();
  assert.deepEqual(f.lark.sent.map(c => c.uuid),["in:0","in:1","in:1"]);
});
test("D5-5-ignore-unbound-nonowner-self-mention-only", async t => {
  const f = await fixture(t);
  for (const e of [event("1","else"),event("2","chat","else"),event("3","chat","bot","hi","app"),event("4","chat","owner","@_bot")]) await f.emit(e);
  await f.done(); assert.equal(f.paseo.calls.length,0);
  // The channel can discard bot messages before runtime sees them.
  const saved = JSON.parse(await readFile(f.file,"utf8"));
  for (const id of ["1","2","4"]) assert.ok(saved.seen.includes(id));
});
test("D5-6-corrupt-state-preserved", async t => {
  const f = await fixture(t,{corrupt:true});
  assert.equal(f.runtime.status().state,"error"); assert.equal(f.runtime.status().code,"STORE_CORRUPT");
  assert.equal(f.lark.started,0); assert.equal(f.connects,0);
  assert.equal(await readFile(f.file,"utf8"),"{!");
});
test("D5-7-not-configured", async t => {
  const f = await fixture(t,{secret:false});
  assert.equal(f.runtime.status().state,"not_configured"); assert.equal(f.connects,0); assert.equal(f.lark.started,0);
});
test("D5-8-receipts-required", async t => {
  const f = await fixture(t,{receipts:false});
  assert.equal(f.runtime.status().code,"PASEO_UNAVAILABLE"); assert.equal(f.runtime.status().state,"error");
  assert.equal(f.lark.started,0); assert.equal(f.paseo.closes,1);
});
test("D5-9-stop-mid-turn-releases-resources", async t => {
  const resources = () => process.getActiveResourcesInfo().sort();
  const f = await fixture(t);
  await tick();
  const before = resources();
  f.paseo.finish = "timeout";
  await f.emit(); await f.until(() => f.paseo.waits > 0 && f.clock.pending > 0);
  const start = performance.now();
  await f.runtime.stop();
  assert.ok(performance.now()-start <= 1500);
  assert.equal(f.clock.pending,0); assert.equal(f.lark.closed,1); assert.equal(f.paseo.closes,1);
  await tick();
  assert.deepEqual(resources(),before);
});
test("D5-10-ack-while-send-is-blocked", async t => {
  const f = await fixture(t);
  const gate = Promise.withResolvers<void>();
  f.paseo.sendGate=gate.promise;
  try {
    await f.emit(); await f.until(() => f.paseo.calls.length === 1);
    const start = performance.now();
    await f.emit(event("second"));
    assert.ok(performance.now()-start < 3000);
    assert.equal(f.paseo.received.size,0); assert.equal(f.paseo.calls.length,1);
  } finally {gate.resolve();}
  await f.done();
  assert.deepEqual(f.paseo.calls.map(c => c.messageId),["in","second"]);
});
test("D2-uncertain-same-key-backoff-and-attention-cards", async t => {
  const f = await fixture(t);
  f.paseo.errors.push(Error("agent_request_outcome_unknown"));
  f.paseo.omitId = true;
  await f.emit(); await f.until(() => f.paseo.calls.length === 1 && f.clock.pending > 0);
  f.clock.advance(1000); await f.done();
  assert.deepEqual(f.paseo.calls.map(c=>c.messageId),["in","in"]);
  assert.ok(JSON.stringify(f.lark.sent[0].card).includes(zhCN.unmatched));
  f.paseo.missing = true;
  await f.emit(event("gone")); await f.done();
  assert.ok(JSON.stringify(f.lark.sent[1].card).includes(zhCN.gone));
  f.paseo.missing = false; f.paseo.omitId = false; f.paseo.response = " ";
  await f.emit(event("empty")); await f.done();
  assert.ok(JSON.stringify(f.lark.sent[2].card).includes(zhCN.empty));
  f.paseo.finish = "permission";
  await f.emit(event("perm")); await f.done();
  assert.ok(JSON.stringify(f.lark.sent[3].card).includes(zhCN.attention));
});

test("D2-independent-agents-progress-in-parallel", async t => {
  const f = await fixture(t);
  const gate = Promise.withResolvers<void>();
  f.paseo.sendGate = gate.promise;
  try {
    await f.emit(); await f.until(() => f.paseo.calls.length === 1);
    f.paseo.sendGate = undefined;
    await f.emit(event("other-in","other"));
    await f.until(() => f.lark.sent.length === 1);
    assert.equal(f.lark.sent[0].chatId,"other");
  } finally { gate.resolve(); }
  await f.done();
  assert.deepEqual(f.lark.sent.map(card => card.chatId),["other","chat"]);
});

test("D2-stop-bounds-hung-step-and-fences-late-result", async t => {
  const f = await fixture(t);
  const gate = Promise.withResolvers<void>();
  f.paseo.sendGate = gate.promise;
  try {
    await f.emit();
    await f.until(() => f.paseo.calls.length === 1);
    const start = performance.now();
    await f.runtime.stop();
    assert.ok(performance.now() - start <= 1500);
    assert.equal(f.clock.pending, 0);
    assert.equal(JSON.parse(await readFile(f.file,"utf8")).jobs[0].dispatch,"sending");
  } finally { gate.resolve(); }
  await tick();
  assert.equal(JSON.parse(await readFile(f.file,"utf8")).jobs[0].dispatch,"sending");
  await f.restart(); await f.done();
  assert.equal(f.paseo.received.size,1);
  assert.equal(f.lark.sent.length,1);
});
