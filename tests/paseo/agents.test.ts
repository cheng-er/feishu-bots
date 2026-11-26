import test from "node:test";
import assert from "node:assert/strict";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { within } from "../../server/paseo/deadline.ts";
import { createAgentPort } from "../../server/paseo/agents.ts";

test("D1-D4-receipts-snapshot-steer-send-classification", async () => {
  const p = new FakePaseo();
  p.receipts = false;
  assert.equal(await p.receiptsSupported(), false);
  p.missing = true;
  assert.equal(await p.snapshot("a"), null);
  p.missing = false; p.archived = true; p.finish = "timeout";
  assert.deepEqual(await p.snapshot("a"), { archived: true, busy: true });
  assert.equal(await p.send("a","in","k"), "accepted");
  assert.equal(await p.send("a","in","k"), "accepted");
  assert.equal(p.received.size, 1);
  assert.equal(await p.send("a","different","k"), "duplicate");
  assert.deepEqual(p.calls[0], { id:"a", text:"in", messageId:"k", activeTurnBehavior:"steer" });
  for (const message of ["agent_turn_changed","agent_request_outcome_unknown","Timeout waiting for message","other"]) {
    p.errors.push(Error(message));
    assert.equal(await p.send("a","in","k"), "uncertain");
  }
  p.sendGate = new Promise(() => {});
  const timed = createAgentPort({ api: p.api, receiptsSupported: () => true }, { callTimeoutMs: 2 });
  assert.equal(await timed.send("a","in","k"), "uncertain");
});
test("M2b-返工1 host send omits activeTurnBehavior only for queue", async () => {
  const host = new FakePaseo();
  const agent = createAgentPort({ api: host.api, receiptsSupported: () => true });
  assert.equal(await agent.send("a", "queued prompt", "queued", undefined, undefined, "queue"), "accepted");
  assert.equal(await agent.send("a", "normal prompt", "normal"), "accepted");
  assert.equal(await agent.send("a", "interrupt prompt", "interrupt", undefined, undefined, "interrupt"), "accepted");
  assert.deepEqual(host.calls, [
    { id: "a", text: "queued prompt", messageId: "queued" },
    { id: "a", text: "normal prompt", messageId: "normal", activeTurnBehavior: "steer" },
    { id: "a", text: "interrupt prompt", messageId: "interrupt", activeTurnBehavior: "interrupt" },
  ]);
});

test("D1-canonical-paged-interleaved", async () => {
  const p = new FakePaseo();
  p.pageSize = 1;
  p.append("a","old",{ type:"assistant_message",text:"before" });
  const boundary = await p.tail("a");
  assert.deepEqual(boundary, {epoch:"e",seq:1});
  await p.send("a","user","key");
  p.append("a","key",{ type:"assistant_message",text:"final" });
  await p.send("a","external client","external");
  assert.deepEqual(await p.finalReply("a",boundary,"key",5), { kind:"reply",text:"replyfinal" });
});
test("D1-canonical-no-message-id", async () => {
  const p = new FakePaseo();
  p.omitId = true;
  const after = await p.tail("a");
  await p.send("a","user","key");
  assert.deepEqual(await p.finalReply("a",after,"key",1),{kind:"attention",reason:"unmatched"});
  for (const reason of ["error","permission"] as const) {
    p.finish = reason;
    assert.deepEqual(await p.finalReply("a",after,"key",1),{kind:"attention",reason});
  }
  p.finish = "timeout";
  assert.deepEqual(await p.finalReply("a",after,"key",1),{kind:"pending"});
});
test("D4-clock-advance-cancel", () => {
  const c = new FakeClock();
  const seen: string[] = [];
  const timer = c.setTimeout(() => seen.push("cancel"), 2);
  c.clearTimeout(timer);
  c.setTimeout(() => seen.push(c.now()), 5);
  c.advance(4);
  assert.deepEqual(seen, []);
  c.advance(1);
  assert.deepEqual(seen,[c.now()]);
  assert.equal(c.pending,0);
});

const chunk = (text: string) => ({type:"assistant_message" as const, text});
const toolCall = {type:"tool_call" as const, callId:"tool", name:"search", status:"completed" as const,
  detail:{type:"search" as const, query:"test"}, error:null};
for (const [name, items, expected] of [
  ["D1-S1-chunked-reply", [chunk("Hello, "),chunk("this is "),chunk("the answer.")], "Hello, this is the answer."],
  ["D1-N4-repeated-ha", [chunk("ha"),chunk("ha"),chunk("!")], "haha!"],
  ["D1-N4-repeated-digit", [chunk("1"),chunk("1"),chunk("0")], "110"],
  ["D1-S1-tool-call-between", [chunk("draft"), toolCall, chunk("final "),chunk("answer")], "final answer"],
  ["D1-S1-cumulative-chunks", [chunk("H"),chunk("Hello"),chunk("Hello, group!")], "Hello, group!"],
  ["D1-S1-cumulative-per-message", [
    {...chunk("A"),messageId:"one"}, {...chunk("A"),messageId:"two"}, {...chunk("AB"),messageId:"two"},
  ], "AAB"],
] as const) {
  test(name, async () => {
    const p = new FakePaseo();
    p.pageSize = 1;
    p.responseItems = [...items];
    const after = await p.tail("a");
    await p.send("a","user","key");
    assert.deepEqual(await p.finalReply("a",after,"key",100), {kind:"reply",text:expected});
  });
}
test("D1-G7-paged-interleaved-before", async () => {
  const p = new FakePaseo();
  p.pageSize = 1;
  const after = await p.tail("a");
  await p.send("a","external","other");
  p.response = "mine";
  await p.send("a","user","key");
  assert.deepEqual(await p.finalReply("a",after,"key",100), {kind:"reply",text:"mine"});
});
test("D1-G5-interrupted-without-assistant-text", async () => {
  const p = new FakePaseo();
  const after = await p.tail("a");
  p.responseItems = [];
  await p.send("a","user","key");
  // An idle turn without a successor can legitimately be empty.
  assert.deepEqual(await p.finalReply("a",after,"key",100),{kind:"reply",text:""});
  await p.send("a","interrupt","other");
  assert.deepEqual(await p.finalReply("a",after,"key",100), {kind:"attention",reason:"interrupted"});
});
test("D1-U4-rescan-late-timeline-every-two-seconds", async () => {
  const c = new FakeClock();
  const p = new FakePaseo(c);
  const after = await p.tail("a");
  const result = p.finalReply("a",after,"late",100);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(c.pending,1);
  c.advance(1999);
  assert.equal(c.pending,1);
  p.append("a","turn",{type:"user_message",text:"late",messageId:"late"});
  p.append("a","turn",chunk("arrived"));
  c.advance(1);
  assert.deepEqual(await result,{kind:"reply",text:"arrived"});
  assert.equal(c.pending,0);
});
test("D4-G9-delayed-wait-close-empty-page-and-missing-turn", async () => {
  const clock = new FakeClock();
  const p = new FakePaseo(clock);
  const ref = p.api.agents.ref("a");
  const empty = await ref.timeline.refetch({direction:"tail",projection:"canonical",limit:1});
  assert.equal(empty.endCursor,null); assert.equal(empty.hasNewer,false);
  const after = await p.tail("a");
  p.append("a",undefined,{type:"user_message",clientMessageId:"key",text:"hi"});
  const result = p.finalReply("a",after,"key",100);
  for (let i=0; i<3; i++) {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(clock.pending,1);
    clock.advance(2000);
  }
  assert.deepEqual(await result,{kind:"attention",reason:"unmatched"});
  assert.equal(clock.pending,0);
  const gate = Promise.withResolvers<void>();
  p.waitGate = gate.promise;
  const timeout = ref.waitForFinish(80);
  clock.advance(80);
  assert.equal((await timeout).status,"timeout");
  const idle = ref.waitForFinish(80);
  gate.resolve(); assert.equal((await idle).status,"idle");
  p.waitGate = new Promise(() => {});
  const closed = {message:"Daemon client closed"};
  const pending = assert.rejects(ref.waitForFinish(2000),closed);
  p.sendGate = p.refreshGate = new Promise(() => {});
  const send = assert.rejects(ref.send("in",{messageId:"another"}),closed);
  const refresh = assert.rejects(ref.refresh(),closed);
  p.closeError = Error("synthetic close failure");
  await assert.rejects(p.close(),/synthetic close failure/);
  await Promise.all([pending, send, refresh]); assert.equal(clock.pending,0);
});

test("D1-G4-within-aborts-before-and-during-call", async () => {
  const controller = new AbortController();
  const gate = Promise.withResolvers<string>();
  const pending = within(gate.promise,8000,controller.signal);
  controller.abort();
  await assert.rejects(pending,{message:"STOPPED"});
  await assert.rejects(within(Promise.resolve("late"),8000,controller.signal),{message:"STOPPED"});
  gate.reject(Error("late underlying error"));
});
