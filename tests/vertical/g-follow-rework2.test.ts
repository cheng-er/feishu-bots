import axios from "axios";
import { registerHooks } from "node:module";
import type { AgentToolContext, AgentToolDefinition, PluginHookPayload, PluginServerContext } from "@getpaseo/plugin/server";
import { createFeishuDeps } from "../../server/channel/feishu/feishu-channel.ts";
import type { LarkModule } from "../../server/channel/feishu/runtime-loader.ts";
import { createMediaCapabilities } from "../../server/media/capabilities.ts";
import { MediaFileStore } from "../../server/store/media-files.ts";
import { FakeMediaLarkHttp, MediaPaseo, PNG, imageKey } from "../g/media/media-support.ts";
import { TransferPaseo } from "../g/transfer/fake-transfer-paseo.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createRuntime } from "../../server/runtime.ts";
import { createNoticeManager } from "../../server/notices/manager.ts";
import { loadLark } from "../../server/channel/feishu/runtime-loader.ts";
import { createFollowController } from "../../server/follow/controller.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import type { GCapabilitiesV1 } from "../../shared/g-common.ts";
import { G_FOLLOW_EVENT_TYPE, type FollowEvent } from "../../shared/g-follow.ts";
import { en } from "../../shared/i18n/en.ts";
import { emptyState, PluginStateSchema, type Approval, type PluginState } from "../../shared/state.ts";
import { preferences } from "../../shared/settings.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { wireCardAction, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";

const appId = "cli_00000000000000a1";
const owner = "ou_example_owner";
const T1 = "2026-01-01T00:00:00.000Z";
const T2 = "2026-01-01T00:01:00.000Z";

const declaration: GCapabilitiesV1 = {
  version: 1, appId,
  bindings: [
    { bindingId: "assistant", agentId: "agent-a", chatId: "oc_assistant", boundAt: T1, followSlotId: "assistant" },
  ],
  roleSlots: [{ slotId: "assistant", agentId: "agent-a", displayName: "Assistant", allowFollow: true }],
  capabilities: [], routes: [],
  producers: [{
    producerId: "local",
    destinations: [{ destinationAlias: "assistant", type: "role-follow", target: { slotId: "assistant" } }],
  }],
};

function event(payload: Partial<FollowEvent["payload"]> = {}, patch: Partial<FollowEvent> = {}): FollowEvent {
  return {
    appId, producerId: "local", eventId: "evt-1", type: G_FOLLOW_EVENT_TYPE, version: 1,
    expiresAt: "2026-01-01T00:10:00.000Z", receivedAt: T2, destinationAlias: "assistant",
    payload: { slotId: "assistant", previousAgentId: "agent-a", newAgentId: "agent-b", revision: 1, ...payload },
    ...patch,
  };
}

function approval(agentId = "agent-a", boundAt = T1, ownerOpenId = owner): Approval {
  return {
    id: "ap_0123456789abcdef01234567", jobId: "job-started", chatId: "oc_assistant", agentId,
    requestId: "req-1", kind: "tool", title: "Approval", body: "",
    choices: [{ id: "allow", label: "Allow", reply: { behavior: "allow" } }],
    nonce: "a".repeat(32), state: "open", chosen: null, note: null, messageId: "om_approval",
    attempts: 0, nextAt: T1, createdAt: T1, boundAt, appId, ownerOpenId,
  };
}

async function until(condition: () => boolean | Promise<boolean>, label: string) {
  for (let index = 0; index < 400; index++) {
    if (await condition()) return;
    await delay(10);
  }
  assert.fail(label);
}

async function interceptCard(t: TestContext, match: string) {
  const { defaultHttpInstance: http } = await loadLark();
  const paused = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  const id = http.interceptors.request.use(async config => {
    if (JSON.stringify(config.data).includes(match)) {
      paused.resolve();
      await unblock.promise;
    }
    return config;
  });
  t.after(() => { unblock.resolve(); http.interceptors.request.eject(id); });
  return { paused, unblock };
}

type Runtime = ReturnType<typeof createRuntime>;

async function setup(t: TestContext, options: {
  approvals?: boolean;
  seed?: (state: PluginState) => void;
  adapt?: (feishu: Awaited<ReturnType<FakeLarkHttp["install"]>>) => Awaited<ReturnType<FakeLarkHttp["install"]>>;
  manifest?: GCapabilitiesV1;
  media?: boolean;
  transfer?: boolean;
} = {}) {
  const home = await mkdtemp(join(tmpdir(), "feishu-g5-r2-"));
  const root = join(home, "plugin-data", "feishu-bots");
  const clock = new FakeClock();
  const paseo = options.media ? new MediaPaseo(clock, home) : options.transfer ? new TransferPaseo(clock) : new FakePaseo(clock);
  const lark = options.media ? new FakeMediaLarkHttp() : new FakeLarkHttp();
  const feishu = lark instanceof FakeMediaLarkHttp ? await lark.installMedia(t) : await lark.install(t);
  const settings = new FakeSettings();
  await writeAppSecret(root, { appId, appSecret: "fixture" });
  await mkdir(join(root, "extensions"), { recursive: true });
  await writeFile(join(root, "extensions", "capabilities.v1.json"), JSON.stringify(options.manifest ?? (options.media ? {
    ...declaration, capabilities: [{ bindingId: "assistant", capability: "receive_media" }],
  } : declaration)), "utf8");
  const initial: PluginState = {
    ...emptyState(),
    bindings: [{ chatId: "oc_assistant", ownerOpenId: owner, agentId: "agent-a", boundAt: T1 }],
    jobs: [{
      id: "job-started", chatId: "oc_assistant", agentId: "agent-a", text: "synthetic", createdAt: T1,
      dispatch: "sent", after: { epoch: "e", seq: 1 }, reply: null, card: null, boundAt: T1, appId,
    }],
    approvals: options.approvals === false ? [] : [approval()],
  };
  options.seed?.(initial);
  const seed = new StateStore({ root });
  await seed.load();
  await seed.update(state => { Object.assign(state, initial); });
  await seed.close();
  const runtimes: Runtime[] = [];
  function runtime() {
    const created = createRuntime({
      root, home, connect: async () => paseo, feishu: options.adapt?.(feishu) ?? feishu, clock,
      ...(options.media ? { mediaCapabilities: createMediaCapabilities(root) } : {}),
      preferences: settings.registerSettings(preferences), statusCards: false, approvals: true, streaming: false,
    });
    runtimes.push(created);
    return created;
  }
  t.after(async () => {
    for (const created of runtimes) {
      try { await created.stop(); } catch { /* already stopped */ }
    }
    await rm(home, { recursive: true, force: true });
  });
  return { runtime, lark, paseo, clock, root, home, settings };
}

async function state(root: string): Promise<PluginState> {
  const store = new StateStore({ root });
  await store.load();
  const value = store.get();
  await store.close();
  return value;
}

async function started(runtime: Runtime) {
  await runtime.start();
  await until(() => runtime.follow.status() === "loaded" && runtime.status().state === "running", "runtime ready");
}

test("RR01 an ordinary reply is cancelled at the wire after follow and unbind", async t => {
  const f = await setup(t, { approvals: false });
  const text = "synthetic old reply held in SDK";
  f.paseo.finalReply = async () => ({ kind: "reply", text });
  const barrier = await interceptCard(t, text);
  const runtime = f.runtime();
  await started(runtime);
  await until(async () => {
    f.clock.advance(50);
    return await Promise.race([barrier.paused.promise.then(() => true), delay(5).then(() => false)]);
  }, "reply never reached SDK");
  assert.equal((await runtime.follow.apply(event())).status, "applied");
  assert.deepEqual(await runtime.pairing.remove("oc_assistant"), { removed: true });
  barrier.unblock.resolve();
  await delay(100);
  assert.equal(f.lark.requests.filter(request => request.data?.content?.includes(text)).length, 0);
});

test("RR02 an approval card is cancelled at the wire after follow and unbind", async t => {
  const f = await setup(t, {
    seed(s) { s.approvals[0] = { ...approval(), state: "sending", messageId: null }; },
  });
  const key = "ap:ap_0123456789abcdef01234567";
  const barrier = await interceptCard(t, key);
  const runtime = f.runtime();
  await started(runtime);
  await until(async () => {
    f.clock.advance(50);
    return await Promise.race([barrier.paused.promise.then(() => true), delay(5).then(() => false)]);
  }, "approval never reached SDK");
  assert.equal((await runtime.follow.apply(event())).status, "applied");
  await runtime.pairing.remove("oc_assistant");
  barrier.unblock.resolve();
  await delay(100);
  assert.equal(f.lark.requests.filter(request => request.data?.uuid === key).length, 0);
});

test("RR02b same-millisecond owner rebind advances generation and closes the old approval", async t => {
  const f = await setup(t, { approvals: false, seed(s) {
    s.approvals = [approval("agent-b", T2, "ou_old_owner")];
  } });
  const received: string[] = [];
  f.paseo.respondPermission = async (agentId, requestId) => {
    received.push(agentId + ":" + requestId);
    return { kind: "resolved" } as never;
  };
  const runtime = f.runtime();
  await started(runtime);
  assert.equal((await runtime.follow.apply(event())).status, "applied");
  const code = (await runtime.pairing.create("agent-b")).pairCode;
  await f.lark.invoke(wireEvent({
    sender: { sender_id: { open_id: "ou_new_owner" }, sender_type: "user" },
    message: {
      message_id: "m_same_generation", chat_id: "oc_assistant", chat_type: "group", message_type: "text",
      create_time: String(Date.parse(f.clock.now())), content: JSON.stringify({ text: code }),
    },
  }));
  const live = (await state(f.root)).bindings.find(binding => binding.chatId === "oc_assistant");
  assert.equal(live?.ownerOpenId, "ou_new_owner");
  assert.notEqual(live?.boundAt, T2);
  await f.lark.invoke(wireCardAction(
    { fb: 1, a: "ap_0123456789abcdef01234567", n: "a".repeat(32), c: "allow" },
    { openId: "ou_new_owner", chatId: "oc_assistant", messageId: "om_approval" },
  ));
  await delay(50);
  assert.deepEqual(received, []);
});

test("RR05 a real G6 manager consumes the event and the new binding summary is sent", async t => {
  const root = await mkdtemp(join(tmpdir(), "feishu-g5-g6-"));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  let persisted: PluginState = {
    ...emptyState(),
    bindings: [{ chatId: "oc_assistant", ownerOpenId: owner, agentId: "agent-a", boundAt: T1 }],
  };
  const store = {
    get: () => structuredClone(persisted),
    update: async (mutator: (draft: PluginState) => void) => {
      const draft = structuredClone(persisted);
      mutator(draft);
      persisted = PluginStateSchema.parse(draft);
      return structuredClone(persisted);
    },
  };
  const clock = new FakeClock();
  let posts = 0;
  const ctrl = createFollowController({
    store, clock, texts: () => en, declaration: () => declaration,
    session: () => ({ appId, generation: 1, check: () => null }),
    inspect: async () => ({ archived: false }), isActive: () => true, notify: () => {},
    deliver: async () => { posts++; return "sent"; },
  });
  const checks: Array<string | null> = [];
  const manager = createNoticeManager({
    root, clock, declaration: () => declaration, resolveSlot: ctrl.resolveBinding,
    consumers: [{
      ...ctrl.consumer,
      consume: delivery => ctrl.consumer.consume({
        ...delivery,
        session: { ...delivery.session, check: () => {
          const value = delivery.session.check();
          checks.push(value);
          return value;
        } },
      }),
    }],
    readSession: () => ({
      kind: "ready", appId, generation: 1, bindings: store.get().bindings,
      source: { sendCard: async () => ({ kind: "sent", messageId: "om_synthetic" }) },
    }),
  });
  t.after(async () => { await manager.close(); });
  await manager.resume();
  const { appId: _app, receivedAt: _received, ...wire } = event();
  await mkdir(join(root, "events"), { recursive: true });
  await writeFile(join(root, "events", "test.json"), JSON.stringify(wire));
  await manager.scan();
  assert.equal(store.get().bindings[0].agentId, "agent-b");
  assert.ok(checks.length > 0);
  assert.equal(posts, 1);
  assert.deepEqual(store.get().roleFollow?.summaries, []);
  assert.deepEqual(await readdir(join(root, "events")), []);
  assert.equal(manager.counts().events, 1);
});
function guardedFixture(mode: "absent"|"earlier", marker: string) {
  const entered=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  const logged:string[]=[];
  const message="/open-apis/im/v1/messages";
  const token={code:0,tenant_access_token:"fake-token",expire:7200};
  function parse(data: unknown) { return typeof data==="string" ? JSON.parse(data) : (data ?? {}); }
  function matches(config: any) {
    return config.url?.includes(message) && JSON.stringify(parse(config.data)).includes(marker);
  }
  function body(config:any) {
    const url=config.url ?? "";
    if (url.includes("/tenant_access_token/internal")) return token;
    if (url.includes("/bot/v3/info")) return {code:0,bot:{open_id:"bot",app_name:"Synthetic bot"}};
    if (matches(config)) logged.push(marker);
    return {code:0,data:{message_id:"om_fixture"}};
  }
  if (mode==="absent") {
    return { entered, release, logged, http: {
      async get(url:string, opts:any) { return body({...opts,url}); },
      async post(url:string, data:any, opts:any) {
        const value=body({...opts,url,data});
        return opts?.$return_headers ? {data:value,headers:{}} : value;
      },
      async request(config:any) {
        if(matches(config)) { entered.resolve(); await release.promise; }
        const value=body(config);
        return config.$return_headers ? {data:value,headers:{}} : value;
      },
    }};
  }
  const http=axios.create({adapter:async config=>({
    status:200,statusText:"OK",headers:{},config,data:body(config),
  })});
  http.interceptors.request.use(async config=>{
    if(matches(config)){entered.resolve();await release.promise;}
    return config;
  });
  http.interceptors.response.use(response=>(response.config as any).$return_headers
    ? {data:response.data,headers:response.headers} : response.data);
  return {entered,release,logged,http};
}
for (const mode of ["absent","earlier"] as const) {
  for (const kind of ["reply","continuation","approval"] as const) {
    test("G5-R3 wire " + mode + " " + kind + " requires current authority at the adapter",async t=>{
      const marker=kind!=="approval"?"synthetic round two reply":"ap:ap_0123456789abcdef01234567";
      const transport=guardedFixture(mode,marker);
      t.after(()=>transport.release.resolve());
      const sdk=await loadLark();
      const adapted=createFeishuDeps({...sdk,defaultHttpInstance:transport.http} as unknown as LarkModule);
      const f=await setup(t,{approvals:kind==="approval",adapt:feishu=>({...feishu,
        createClient:adapted.createClient,createStatusClient:adapted.createStatusClient}),
        seed(s) {
          if (kind === "approval") Object.assign(s.approvals[0], { state: "sending", messageId: null });
          if (kind === "continuation") s.jobs[0].reply = {
            state: "pending", text: "x".repeat(30_000) + marker, outcome: "reply",
            cardsSent: 1, attempts: 0, nextAt: T1, code: null, messageId: "om_first_card",
          };
        },
      });
      if(kind==="reply") f.paseo.finalReply=async()=>({kind:"reply",text:marker});
      const runtime=f.runtime();
      await started(runtime);
      if (mode === "earlier") {
        await until(async () => {
          f.clock.advance(50);
          return await Promise.race([transport.entered.promise.then(() => true), delay(5).then(() => false)]);
        }, "SDK did not reach the asynchronous interceptor");
        assert.deepEqual(transport.logged, []);
        assert.equal((await runtime.follow.apply(event())).status, "applied");
        await runtime.pairing.remove("oc_assistant");
      } else {
        // Without the last-boundary hook the legacy code hands the request to
        // the stub anyway. Release it so any unauthorized POST is observable.
        f.clock.advance(50);
      }
      transport.release.resolve();
      await delay(80);
      await until(async () => {
        const saved = await state(f.root);
        return transport.logged.length > 0 || (kind !== "approval"
          ? saved.jobs[0].legacyResult !== undefined
          : saved.approvals[0].state === "dropped");
      }, "guarded request did not settle");
      assert.deepEqual(transport.logged, []);
    });
  }
}

function commandWire(f: Awaited<ReturnType<typeof setup>>, id:string, text:string, who=owner) {
  return f.lark.invoke(wireEvent({
    sender:{sender_id:{open_id:who},sender_type:"user"},
    message:{message_id:id,chat_id:"oc_assistant",chat_type:"group",message_type:"text",
      create_time:String(Date.parse(f.clock.now())),content:JSON.stringify({text})},
  }));
}
test("G5-R3-02 pairing advances the previous generation across owner changes and unbind",async t=>{
  const f=await setup(t,{approvals:false});
  const runtime=f.runtime(); await started(runtime);
  assert.equal((await runtime.follow.apply(event())).status,"applied");
  f.clock.advance(60000);
  const history=[];
  for(const [index,newOwner] of ["ou_new_owner","ou_third_owner","ou_fourth_owner"].entries()) {
    if (index === 2) {
      await runtime.pairing.remove("oc_assistant");
      await runtime.stop();
      await started(runtime);
    }
    const {pairCode}=await runtime.pairing.create("agent-b");
    await commandWire(f,"same-ms-"+index,pairCode,newOwner);
    history.push((await state(f.root)).bindings[0]);
  }
  let generation = Date.parse(T2);
  for (const binding of history) assert.equal(Date.parse(binding.boundAt), ++generation);
});
test("G5-R3-G7 an in-flight status query expires across an A to B to A follow cycle",async t=>{
  const f=await setup(t,{approvals:false,seed:s=>{s.jobs=[];}});
  f.paseo.connected=()=>true;
  const old=f.paseo.snapshot;
  const entered=Promise.withResolvers<void>(), response=Promise.withResolvers<{archived:boolean;busy:boolean}>();
  t.after(()=>response.resolve({archived:false,busy:false}));
  let hold=true;
  f.paseo.snapshot=async (id,signal)=>{
    if(hold&&id==="agent-a"){hold=false;entered.resolve();return await response.promise;}
    return old(id,signal);
  };
  const runtime=f.runtime(); await started(runtime);
  const original=(await state(f.root)).bindings[0];
  await commandWire(f,"held-status","\u72b6\u6001");
  await Promise.race([entered.promise,delay(1200).then(()=>assert.fail("status refresh did not enter"))]);
  assert.equal((await runtime.follow.apply(event())).status,"applied");
  assert.equal((await runtime.follow.apply(event({previousAgentId:"agent-b",newAgentId:"agent-a",revision:2},{eventId:"evt-2"}))).status,"applied");
  const current=(await state(f.root)).bindings[0];
  assert.notEqual(current.boundAt,original.boundAt);
  assert.equal(current.groupStatusAuthorization!.generation, original.groupStatusAuthorization!.generation + 2);
  response.resolve({archived:false,busy:false});
  await delay(80);
  assert.ok(!f.lark.requests.some(r => r.data?.msg_type === "text" && r.data?.content?.includes("Group status")));
});
test("G5-R3-04 restart preserves unsettled send intent and cursor without claiming acceptance",async t=>{
  const f=await setup(t,{approvals:false,seed:s=>{
    Object.assign(s.jobs[0],{dispatch:"sending",sendStartedAt:T1,after:{epoch:"e",seq:22}});
  }});
  const runtime=f.runtime(); await started(runtime);
  assert.equal((await runtime.follow.apply(event())).status,"applied");
  assert.equal(f.paseo.calls.length,0);
  await runtime.stop(); await started(runtime);
  f.clock.advance(100);
  await until(async()=>(await state(f.root)).jobs[0].legacyResult!==undefined,"intent not reconciled");
  const job=(await state(f.root)).jobs[0];
  assert.equal(job.legacyResult, "uncertain");
  assert.deepEqual(job.after, { epoch: "e", seq: 22 });
  assert.equal(job.id, "job-started");
  assert.equal(f.paseo.calls.length,0);
});

test("G5-R3-08 a permanent rate limit consumes at most ten summary POSTs", async t => {
  const f = await setup(t, { approvals: false, seed: s => { s.jobs = []; } });
  let posts = 0;
  f.lark.send = () => { posts++; return { status: 429, headers: { "retry-after": "1" }, body: { code: 99991400 } }; };
  const runtime = f.runtime();
  await started(runtime);
  assert.equal((await runtime.follow.apply(event())).status, "applied");
  for (let attempt = 1; attempt <= 10; attempt++) {
    await until(async () => {
      const summary = (await state(f.root)).roleFollow?.summaries?.[0];
      return summary?.attempts === attempt && summary.status !== "sending";
    }, "summary attempt did not settle");
    f.clock.advance(61_000);
  }
  await delay(80);
  assert.equal(posts, 10);
  const row = (await state(f.root)).roleFollow!.summaries![0];
  assert.equal(row.status, "exhausted");
  assert.equal(row.attempts, 10);
});
test("G5-R3-01 unbind blocks a reply even before the first follow",async t=>{
  const f=await setup(t,{approvals:false});
  const text="synthetic pre-first-follow secret";
  f.paseo.finalReply=async()=>({kind:"reply",text});
  const runtime=f.runtime(); await started(runtime);
  const barrier=await interceptCard(t,text);
  await until(async()=>{
    f.clock.advance(50);
    return await Promise.race([barrier.paused.promise.then(()=>true),delay(5).then(()=>false)]);
  },"SDK never reached late interceptor");
  assert.deepEqual(await runtime.pairing.remove("oc_assistant"),{removed:true});
  barrier.unblock.resolve();
  await delay(80);
  assert.ok(!f.lark.requests.some(r => r.data?.content?.includes(text)));
});


test("G5-R3-G1 an attachment read crossing follow cannot upload or submit", async t => {
  const reading = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  t.after(() => resume.resolve());
  const read = MediaFileStore.prototype.read;
  t.mock.method(MediaFileStore.prototype, "read", async function (this: MediaFileStore, ...args: Parameters<typeof read>) {
    const result = await read.apply(this, args);
    assert.equal(result.kind, "ok");
    reading.resolve();
    await resume.promise;
    return result;
  });

  const f = await setup(t, { approvals: false, media: true, seed: s => { s.jobs = []; } });
  const messageId = "g5-r3-attachment";
  assert.ok(f.lark instanceof FakeMediaLarkHttp);
  assert.ok(f.paseo instanceof MediaPaseo);
  f.lark.resource(messageId, imageKey, "image", { kind: "bytes", chunks: [PNG] });
  const runtime = f.runtime();
  await started(runtime);
  await f.lark.invoke(wireEvent({
    sender: { sender_id: { open_id: owner }, sender_type: "user" },
    message: {
      message_id: messageId, chat_id: "oc_assistant", chat_type: "group", message_type: "image",
      create_time: String(Date.parse(f.clock.now())), content: JSON.stringify({ image_key: imageKey }),
    },
  }));
  f.clock.advance(50);
  await until(() => Promise.race([reading.promise.then(() => true), delay(10).then(() => false)]), "inbound media reached disk read");
  assert.equal((await runtime.follow.apply(event())).status, "applied");
  resume.resolve();
  await delay(100);
  assert.equal(f.paseo.uploads.length, 0);
  assert.equal(f.paseo.mediaSends.length, 0);
});


test("G5-R3-G3 production transfer follows the effective slot and replays the frozen acceptance", async t => {
  const question = { chatId: "oc_question", ownerOpenId: owner, agentId: "agent-question", boundAt: T1 };
  const manifest: GCapabilitiesV1 = {
    ...declaration,
    bindings: [...declaration.bindings, { bindingId: "question", chatId: question.chatId, agentId: question.agentId, boundAt: T1 }],
    capabilities: [{ bindingId: "question", capability: "transfer" }],
    routes: [{ routeId: "to-assistant", sourceBindingId: "question", targetSlotId: "assistant" }],
  };
  const f = await setup(t, {
    manifest, transfer: true, approvals: false,
    seed(s) { s.bindings.push(question); s.jobs = []; },
  });
  const runtime = f.runtime();
  const factoryKey = Symbol.for("feishu.test.g5.transfer");
  Reflect.set(globalThis, factoryKey, () => runtime);
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = f.home;
  const resolver = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "./server/runtime.ts" && context.parentURL?.includes("/index.server.ts")) {
        const body = 'export const createRuntime = globalThis[Symbol.for("feishu.test.g5.transfer")];';
        return { url: "data:text/javascript," + encodeURIComponent(body), shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  t.after(() => {
    resolver.deregister();
    Reflect.deleteProperty(globalThis, factoryKey);
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
  });
  const { default: contribute } = await import("../../index.server.ts?g5-transfer");
  let hook: ((payload: PluginHookPayload<"agent.open.before">, context: Omit<AgentToolContext, "agent">) => Promise<any>) | undefined;
  const unload = contribute({
    registerSettings: f.settings.registerSettings,
    handle: () => {},
    addHook: (_name: string, handler: typeof hook) => { hook = handler; return () => {}; },
  } as unknown as PluginServerContext);
  t.after(unload);
  await started(runtime);
  const context = { paseo: f.paseo.api as unknown as AgentToolContext["paseo"], signal: new AbortController().signal };
  let tool: AgentToolDefinition | undefined;
  await until(async () => {
    const request = { agentId: question.agentId, purpose: "interactive", background: false, tools: [] };
    const output = await hook!({ request } as PluginHookPayload<"agent.open.before">, context);
    tool = output?.tools.find((entry: AgentToolDefinition) => entry.name === "feishu_bots_transfer");
    return tool !== undefined;
  }, "transfer contribution did not expose the source tool");
  const input = (n: string) => ({ requestId: "40000000-0000-4000-8000-00000000000" + n,
    routeId: "to-assistant", text: "Synthetic transfer " + n });
  const invoke = (value: ReturnType<typeof input>) => tool!.execute(tool!.input.parse(value), {
    ...context, agent: { id: question.agentId, workspaceId: null, parentAgentId: null,
      provider: "example-provider", cwd: f.home, title: null, background: false, metadata: {} },
  });

  assert.deepEqual((await invoke(input("1"))).structuredContent, { status: "confirmed" });
  assert.equal((await runtime.follow.apply(event())).status, "applied");
  assert.deepEqual((await invoke(input("1"))).structuredContent, { status: "confirmed" });
  assert.deepEqual((await invoke(input("2"))).structuredContent, { status: "confirmed" });
  assert.deepEqual(f.paseo.calls.map(call => call.id), ["agent-a", "agent-b"]);
});
