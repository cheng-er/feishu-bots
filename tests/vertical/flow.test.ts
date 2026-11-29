import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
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
import { UserFacingError } from "../../server/core/errors.ts";
import { en } from "../../shared/i18n/en.ts";

function event(id = "in", chat = "chat", owner = "owner", text = "@_bot hello", sender = "user") {
  return wireEvent({ sender: { sender_id:{open_id:owner}, sender_type:sender },
    message: { message_id:id, chat_id:chat, chat_type:"group", message_type:"text", create_time:"1700000000000",
      content:JSON.stringify({text}), mentions:[{key:"@_bot",id:{open_id:"bot"},mentioned_type:"bot"}] } });
}
async function fixture(t: TestContext, options: { secret?: boolean; corrupt?: boolean; receipts?: boolean; connectFailures?: number; deferStart?: boolean } = {}) {
  const home = await mkdtemp(join(tmpdir(),"feishu-flow-"));
  const root = join(home,"plugin-data","feishu-bots");
  const store = new StateStore({root});
  const clock = new FakeClock(), lark = new FakeLark(), paseo = new FakePaseo(clock);
  await store.load();
  await store.update(draft => { for (const [chatId,agentId] of [["chat","agent"],["other","agent-b"]]) {
    draft.bindings.push({chatId,agentId,ownerOpenId:"owner",boundAt:clock.now()});
  } });
  const file = join(root,"state.json");
  if (options.corrupt) await writeFile(file,"{!");
  if (options.secret !== false) await writeAppSecret(root,{appId: "cli_0000000000000002",appSecret:"example"});
  paseo.receipts = options.receipts ?? true;
  let connects = 0;
  const make = () => createRuntime({home,root,clock,connect:async () => {
      if (++connects <= (options.connectFailures ?? 0)) throw Error("DAEMON_CONNECTION_LOST");
      return paseo;
    },
    channel: cred => new FeishuChannel(cred,lark.deps) });
  let runtime = make();
  t.after(async () => { await runtime.stop(); await rm(home,{recursive:true,force:true}); });
  if (!options.deferStart) await runtime.start();
  async function until(condition: () => boolean) {
    const end = performance.now() + 3000;
    while (!condition() && performance.now() < end) { clock.advance(0); await tick(); }
    assert.ok(condition(),"condition did not become true");
  }
  return {clock,lark,paseo,file,until,get runtime(){return runtime;},get connects(){return connects;},
    replies: () => lark.sent.filter(c => !c.uuid.startsWith("st:") && !c.uuid.startsWith("fs-")),
    async restart(){ await runtime.stop(); runtime=make(); await runtime.start(); },
    async emit(raw = event()){assert.deepEqual(await lark.emit(raw),{acked:true});},
    async done(){await until(() => runtime.status().pendingJobs === 0);} };
}

test("D5-1-owner-text-to-agent-to-group-card", async t => {
  const f = await fixture(t);
  f.paseo.responseItems = ["Hello, ", "group", "!"].map(text => ({ type: "assistant_message", text }));
  await f.emit(); await f.done();
  assert.deepEqual(f.paseo.calls,[{id:"agent",text:en.inbound + "\nhello",messageId:"in",activeTurnBehavior:"steer"}]);
  assert.equal(f.replies().length,1);
  assert.equal(f.replies()[0].chatId,"chat");
  assert.deepEqual(f.replies()[0].card, {schema:"2.0",config:{update_multi:true,summary:{content:"Hello, group!"}},
    body:{elements:[{tag:"markdown",content:"Hello, group!"}]}});
});
test("D5-2-concurrent-redelivery", async t => {
  const f = await fixture(t);
  await Promise.all([f.emit(),f.emit()]); await f.done();
  await f.emit();
  assert.equal(f.paseo.calls.length,1); assert.equal(f.replies().length,1);
});
test("D5-3-restart-after-dispatch", async t => {
  const f = await fixture(t);
  f.paseo.finish = "timeout";
  await f.emit(); await f.until(() => f.paseo.waits > 0 && f.clock.pending > 0);
  assert.equal(JSON.parse(await readFile(f.file,"utf8")).jobs[0].dispatch,"sent");
  f.paseo.finish = "idle";
  await f.restart(); await f.done();
  assert.equal(f.paseo.calls.length,1); assert.equal(f.replies().length,1);
});
test("D5-4-second-card-rate-limit", async t => {
  const f = await fixture(t);
  f.paseo.response = "x".repeat(21000);
  let secondCardLimited = false;
  f.lark.onSend = req => {
    if (req.uuid === "in:1" && !secondCardLimited) { secondCardLimited = true; return { code: 230020 }; }
    if (req.uuid === "in:0") return { code: 0, data: { message_id: "first" } };
  };
  await f.emit(); await f.until(() => f.replies().length === 2 && f.clock.pending > 0);
  f.clock.advance(999); assert.equal(f.replies().length,2);
  f.clock.advance(1); await f.done();
  assert.deepEqual(f.replies().map(c => c.uuid),["in:0","in:1","in:1"]);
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
  f.clock.advance(1000);
  for (let i = 0; i < 3; i++) {
    await f.until(() => f.paseo.waits > 0 && f.clock.pending > 0);
    f.clock.advance(2000);
  }
  await f.done();
  assert.deepEqual(f.paseo.calls.map(c=>c.messageId),["in","in"]);
  assert.ok(JSON.stringify(f.replies()[0].card).includes(en.unmatched));
  f.paseo.missing = true;
  await f.emit(event("gone")); await f.done();
  assert.ok(JSON.stringify(f.replies()[1].card).includes(en.gone));
  f.paseo.missing = false; f.paseo.omitId = false; f.paseo.response = " ";
  await f.emit(event("empty")); await f.done();
  assert.ok(JSON.stringify(f.replies()[2].card).includes(en.empty));
  f.paseo.finish = "permission";
  await f.emit(event("perm")); await f.done();
  assert.ok(JSON.stringify(f.replies()[3].card).includes(en.attention));
});

test("D2-independent-agents-progress-in-parallel", async t => {
  const f = await fixture(t);
  const gate = Promise.withResolvers<void>();
  f.paseo.sendGate = gate.promise;
  try {
    await f.emit(); await f.until(() => f.paseo.calls.length === 1);
    f.paseo.sendGate = undefined;
    await f.emit(event("other-in","other"));
    await f.until(() => f.replies().length === 1);
    assert.equal(f.replies()[0].chatId,"other");
  } finally { gate.resolve(); }
  await f.done();
  assert.deepEqual(f.replies().map(card => card.chatId),["other","chat"]);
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
  assert.equal(f.replies().length,1);
});

for (const field of ["archived","missing"] as const) {
  test("D2-G1-reply-agent-" + field, async t => {
    const f = await fixture(t);
    f.paseo.finish = "timeout";
    await f.emit();
    await f.until(() => f.paseo.waits === 1 && f.clock.pending > 0);
    f.paseo[field] = true;
    f.paseo.waitErrors.push(Error("agent unavailable"));
    f.clock.advance(2000);
    await f.done();
    assert.equal(f.paseo.calls.length,1);
    assert.ok(JSON.stringify(f.replies()[0].card).includes(en.unavailable));
  });
}
test("D2-G1-ten-consecutive-reply-failures-release-agent", async t => {
  const f = await fixture(t);
  const update = StateStore.prototype.update;
  t.mock.method(StateStore.prototype, "update", function (this: StateStore, mutate: Parameters<StateStore["update"]>[0]) {
    return update.call(this, draft => {
      mutate(draft);
      if (draft.jobs.some(job => job.id === "second" && job.interruptOf === "in")) throw Error("fixture intent write failed");
    });
  });
  f.paseo.finish = "timeout";
  f.paseo.waitErrors.push(Error("first isolated failure"));
  await f.emit(); await f.emit(event("second"));
  await f.until(() => f.paseo.waits === 1 && f.clock.pending > 0);
  f.clock.advance(1000);
  await f.until(() => f.paseo.waits === 2 && f.clock.pending > 0);
  f.paseo.finish = "idle";
  f.paseo.waitErrors = Array.from({length:10}, () => Error("timeline unavailable"));
  f.clock.advance(2000);
  for (const [i,delay] of [1000,3000,5000,10000,30000,30000,30000,30000,30000].entries()) {
    await f.until(() => f.paseo.waits === 3+i && f.clock.pending > 0);
    f.clock.advance(delay-1);
    assert.equal(f.paseo.waits,3+i);
    f.clock.advance(1);
  }
  await f.done();
  assert.deepEqual(f.paseo.calls.map(c => c.messageId),["in","second"]);
  assert.ok(JSON.stringify(f.replies()[0].card).includes(en.replyFailed));
  assert.match(JSON.stringify(f.replies()[1].card),/reply/);
});
test("D2-G2-stop-persists-inflight-send-before-close", async t => {
  const f = await fixture(t);
  const gate = Promise.withResolvers<void>();
  f.paseo.sendGate = gate.promise;
  await f.emit(); await f.until(() => f.paseo.calls.length === 1);
  let atClose;
  const close = f.paseo.close.bind(f.paseo);
  t.mock.method(f.paseo,"close",async () => {
    atClose = JSON.parse(await readFile(f.file,"utf8")).jobs[0].dispatch;
    await close();
  });
  const stop = f.runtime.stop();
  await tick(); assert.equal(f.paseo.closes,0);
  gate.resolve();
  await stop;
  assert.equal(atClose,"sent");
  assert.equal(f.paseo.waits,0);
});
test("D2-G3-stop-deadline-includes-slow-atomic-write", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  t.signal.addEventListener("abort", () => gate.resolve(), {once:true});
  const rename = fs.rename.bind(fs);
  const spy = t.mock.method(fs,"rename",async (...args: Parameters<typeof fs.rename>) => {
    entered.resolve(); await gate.promise; return rename(...args);
  });
  syncBuiltinESMExports();
  const warnings = t.mock.method(console,"warn",() => {});
  const delayedEvent = f.lark.emit(event());
  try {
    await entered.promise;
    const start = performance.now();
    await f.runtime.stop();
    assert.ok(performance.now()-start <= 1800);
    assert.ok(warnings.mock.calls.some(c => c.arguments[2]?.operation === "store.drain"));
    assert.equal(JSON.parse(await readFile(f.file,"utf8")).jobs.length,0);
  } finally {
    gate.resolve();
    await delayedEvent;
    spy.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(await delayedEvent,{acked:false});
  assert.deepEqual(JSON.parse(await readFile(f.file,"utf8")).jobs,[]);
});
test("D2-G4-stop-cancels-deadlines-and-silences-late-errors", async t => {
  const f = await fixture(t);
  await tick();
  const before = process.getActiveResourcesInfo().sort();
  const warnings = t.mock.method(console,"warn",() => {});
  const gate = Promise.withResolvers<void>();
  f.paseo.refreshGate = gate.promise;
  t.mock.method(f.paseo,"close",async () => {}); // A broken transport leaves the underlying operation pending.
  const snapshot = t.mock.method(f.paseo,"snapshot");
  await f.emit(); await f.until(() => snapshot.mock.callCount() === 1);
  await f.runtime.stop();
  const count = warnings.mock.callCount();
  await tick();
  assert.deepEqual(process.getActiveResourcesInfo().sort(),before);
  gate.reject(Error("late failure"));
  await tick();
  assert.deepEqual(process.getActiveResourcesInfo().sort(),before);
  assert.equal(warnings.mock.callCount(),count);
});
test("D2-G5-interrupted-turn-card", async t => {
  const f = await fixture(t);
  f.paseo.finish = "timeout"; f.paseo.responseItems = [];
  await f.emit();
  await f.until(() => f.paseo.waits === 1 && f.clock.pending > 0);
  await f.paseo.send("agent","interrupt","external");
  f.paseo.finish = "idle"; f.clock.advance(2000);
  await f.done();
  assert.ok(JSON.stringify(f.replies()[0].card).includes(en.interrupted));
});
test("F2-C-C3-D2-G6-startup-backoff-and-five-minute-diagnostics", async t => {
  const f = await fixture(t,{connectFailures:10,deferStart:true});
  const warnings = t.mock.method(console,"warn",() => {});
  const start = f.runtime.start();
  let elapsed = 0;
  for (const [i,delay] of [5000,10000,20000,40000,60000,60000,60000,60000,60000,60000].entries()) {
    await f.until(() => f.connects === i+1 && f.clock.pending > 0);
    assert.equal(f.runtime.status().state,"starting");
    assert.equal(f.runtime.status().code,"PASEO_UNAVAILABLE");
    await assert.rejects(f.runtime.pairing.create("agent"), {code:"PASEO_UNAVAILABLE"});
    assert.equal(warnings.mock.callCount(),elapsed < 300000 ? 1 : 2);
    f.clock.advance(delay-1); assert.equal(f.connects,i+1);
    f.clock.advance(1); elapsed += delay;
  }
  await start;
  assert.equal(f.lark.started,1); assert.equal(f.runtime.status().state,"running");
  assert.equal(f.runtime.status().code,null);
});
test("F2-C-G1-Paseo-recovers-before-Feishu-ready", async t => {
  const f = await fixture(t, {connectFailures:1, deferStart:true});
  f.lark.autoReady = false;
  const receipts = Promise.withResolvers<boolean>();
  const check = t.mock.method(f.paseo, "receiptsSupported", () => receipts.promise);
  const start = f.runtime.start();
  try {
    await f.until(() => f.connects === 1 && f.clock.pending > 0);
    assert.equal(f.runtime.status().code, "PASEO_UNAVAILABLE");
    f.clock.advance(5000);
    await f.until(() => check.mock.callCount() === 1);
    assert.equal(f.runtime.status().code, null);
  } finally {
    receipts.resolve(true);
  }
  await start;
  f.clock.advance(14999);
  assert.equal(f.runtime.status().state, "starting");
  assert.equal(f.runtime.status().code, null);
  f.clock.advance(1);
  assert.equal(f.runtime.status().code, "FEISHU_UNAVAILABLE");
});
test("D2-G6-stop-during-retry-and-restart-from-error", async t => {
  const f = await fixture(t,{connectFailures:1,deferStart:true,receipts:false});
  const start = f.runtime.start();
  await f.until(() => f.clock.pending > 0);
  await f.runtime.stop(); await start;
  assert.equal(f.clock.pending,0);
  await f.runtime.start();
  assert.equal(f.runtime.status().state,"error");
  f.paseo.receipts = true;
  await f.runtime.start();
  assert.equal(f.runtime.status().state,"running"); assert.equal(f.connects,3);
});
test("D2-F7-status-tracks-running-daemon-availability", async t => {
  const f = await fixture(t);
  f.paseo.online = false;
  assert.equal(f.runtime.status().state,"running");
  assert.equal(f.runtime.status().code,"PASEO_UNAVAILABLE");
  const refresh = t.mock.method(f.paseo,"snapshot");
  await f.emit(); await f.until(() => refresh.mock.callCount() > 0 && f.clock.pending > 0);
  assert.equal(f.paseo.received.size,0);
  f.paseo.online = true;
  f.clock.advance(2000);
  await f.done();
  assert.equal(f.runtime.status().state,"running"); assert.equal(f.runtime.status().code,null);
});

test("D2-N1-late-markSent-cannot-overwrite-restarted-runtime", {timeout:5000}, async t => {
  const f = await fixture(t);
  const release = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<void>();
  t.signal.addEventListener("abort", () => release.resolve(), {once:true});
  let blocked = false;
  let deleting = false;
  const remove = fs.rm.bind(fs);
  const slowRemoval = t.mock.method(fs, "rm", async (...args: Parameters<typeof fs.rm>) => {
    if (blocked && !deleting && String(args[0]).endsWith(".tmp")) {
      deleting = true;
      await release.promise;
    }
    return remove(...args);
  });
  const rename = fs.rename.bind(fs);
  const spy = t.mock.method(fs,"rename",async (src: string,dst: string) => {
    if (dst === f.file && !blocked) {
      const job = JSON.parse(await readFile(src,"utf8")).jobs[0];
      if (job?.dispatch === "sent" && job.reply === null) {
        blocked = true;
        await release.promise;
        try { return await rename(src,dst); } finally { settled.resolve(); }
      }
    }
    return rename(src,dst);
  });
  syncBuiltinESMExports();
  try {
    await f.emit();
    await f.until(() => blocked);
    await f.restart();
    assert.equal(deleting,true);
    assert.equal(JSON.parse(await readFile(f.file,"utf8")).jobs[0].dispatch,"sending");
    await f.done();
    const newer = await readFile(f.file,"utf8");
    assert.equal(JSON.parse(newer).jobs[0].reply.state,"sent");
    release.resolve();
    await settled.promise;
    await tick();
    assert.equal(await readFile(f.file,"utf8"),newer);
    await f.restart();
    await f.done();
    assert.equal(f.paseo.received.size,1);
    assert.deepEqual(f.replies().map(card => card.uuid),["in:0"]);
  } finally {
    release.resolve();
    slowRemoval.mock.restore();
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const mode of ["offline","transport-errors"] as const) {
  test("D2-N2-three-minutes-" + mode, async t => {
    const f = await fixture(t);
    const errors = [
      Object.assign(Error("lost"),{code:"DAEMON_CONNECTION_LOST"}),
      Object.assign(Error("timed out"),{code:"DAEMON_REQUEST_TIMEOUT"}),
      Error("Timeout waiting for message (timeline)"),
      new UserFacingError("PASEO_UNAVAILABLE"),
    ];
    let unavailable = true, attempts = 0;
    const reply = f.paseo.finalReply;
    t.mock.method(f.paseo,"finalReply", (...args: Parameters<typeof reply>) => {
      if (unavailable) throw errors[attempts++ % errors.length];
      return reply(...args);
    });
    t.mock.method(f.paseo,"connected", () => mode !== "offline" || !unavailable || f.paseo.received.size === 0);
    await f.emit();
    await f.until(() => f.paseo.received.size === 1 && f.clock.pending > 0);
    for (let seconds = 0; seconds < 180; seconds++) {
      f.clock.advance(1000);
      await f.until(() => f.clock.pending > 0 || f.runtime.status().pendingJobs === 0);
      assert.equal(f.runtime.status().pendingJobs,1);
      assert.equal(f.replies().length,0);
    }
    if (mode === "transport-errors") assert.ok(attempts >= 10);
    else assert.equal(attempts,0);
    unavailable = false; f.paseo.online = true; f.paseo.finish = "idle";
    f.clock.advance(30000); await f.done();
    assert.equal(f.paseo.calls.length,1);
    assert.equal(f.replies().length,1);
    assert.match(JSON.stringify(f.replies()[0].card),/reply/);
  });
}

test("D2-N3-test-runner-uses-sixty-second-deadline", async () => {
  const pkg = JSON.parse(await readFile(new URL("../../package.json",import.meta.url),"utf8"));
  assert.ok(pkg.scripts.test.split(" ").includes("--test-timeout=60000"));
});
