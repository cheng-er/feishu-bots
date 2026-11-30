import { StateStore } from "../../server/store/state-store.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { createBotCoordinator } from "../../server/bots/coordinator.ts";
import { createRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { FakeLark, wireEvent, wireCardAction } from "../fakes/fake-lark.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { declaration as g4Declaration, taskEvent, roadmapEvent, buttonValue } from "../g/cards/fixtures.ts";

const apps = ["cli_0000000000000111", "cli_0000000000000222"];
const now = "2026-01-01T00:00:00.000Z";
const ids = ["ou_t", "ou_t2"];
const statusCards = lark => lark.sent.filter(card => card.uuid.startsWith("st:"));
const replies = lark => lark.sent.filter(card => !["st:", "ap:", "stop:", "media:"].some(prefix => card.uuid.startsWith(prefix)));
const stopNotices = lark => lark.sent.filter(card => card.uuid.startsWith("stop:"));
const sentKeys = cards => cards.map(card => [card.uuid, card.chatId]);
const mention = (openId, key) => ({ key, id: { open_id: openId } });
const event = (i, id, options = {}) => {
  const { type = "group", chatId = "group", sender = "owner" + i, senderType = "user",
    mentions = [], text = mentions.map(m => m.key).join(" ") + " prompt" } = options;
  const raw = wireEvent({
    sender: { sender_type: senderType, sender_id: { open_id: sender } },
    message: { message_type: "text", message_id: id, chat_id: chatId, chat_type: type,
      content: JSON.stringify({ text }), mentions, create_time: "1767225600000" },
  });
  return { ...raw, header: { ...raw.header, app_id: apps[i] } };
};

async function until(condition, timeout = 3500) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    if (await condition()) return;
    await delay(10);
  }
  assert.fail("expected observable effect");
}

async function fixture(t, { compatibility = false, missingBot = false, hold = false, media = false, privateMedia = false, noCards = false, ignoreAbort = false, onClose = () => {}, f7 = false, g6 = false, g4 = false, f6 = false, oldNotice = false, pinFailure = false, importPolicy, importVerificationEvent } = {}) {
  const root = await mkdtemp(join(tmpdir(), "m2b-"));
  const larks = apps.map((_, n) => {
    const fake = new FakeLark();
    fake.botInfo = { code: 0, bot: missingBot && n === 0 ? {} : { open_id: ids[n] } };
    return fake;
  });
  const clientApps = apps.map(() => []);
  const resourceReads = apps.map(() => []);
  const outboundUploads = apps.map(() => []);
  const outboundPosts = apps.map(() => []);
  const pins = apps.map(() => new Set());
  const hosts = apps.map((_, n) => ({
    sends: [], gate: Promise.withResolvers(), dropReceipt: false, reconciled: [], permissionMode: false, responds: [], activeTurn: null, cancels: 0, cancelFailure: false, stopReadFailure: false, uploads: [], unknownReceipt: false, interruptEnabled: false,
    connected: () => true, async close() { onClose(n); },
  }));
  const compat = new FakePaseo(new FakeClock());
  const compatSends = [];
  const send = compat.send;
  compat.send = (...args) => {
    compatSends.push(args[2]);
    return send.apply(compat, args);
  };
  let coordinator;
  t.after(async () => {
    for (const host of hosts) host.gate.resolve();
    await coordinator?.dispose();
    await rm(root, { recursive: true, force: true });
  });

  const rows = {};
  for (const [n, appId] of apps.entries()) {
    const isLegacy = compatibility && n === 0;
    const store = assembleStorage(root, isLegacy ? undefined : appId);
    await store.secrets.write({ appId, appSecret: "fixture-secret" });
    if (isLegacy) {
      await writeFile(join(root, "state.json"), JSON.stringify({ version: 1,
        bindings: [{ chatId: "group", ownerOpenId: "owner0", agentId: "legacy", boundAt: now }], seen: [], jobs: [] }));
    } else {
      await store.state.update(state => {
        state.f6AppId = appId;
        state.verifiedFeishuIdentity = { appId, openId: "owner" + n, verifiedAt: now };
        if ((f6 === "foreign" || f6 === "recover") && n === 1) {
          const id="10000000-0000-4000-8000-000000000099";
          state.groupCreations.push({id,uuid:id,appId,agentId:f6 === "foreign" ? "foreign-agent" : "agent1",openId:"owner1",
            name:"fixture",chatId:f6 === "foreign" ? "old-group" : null,external:false,
            state:f6 === "foreign" ? "checking_member" : "creating",code:null,createdAt:now,updatedAt:now,revision:1,createAttempts:1,retryNotBefore:null});
        }
        if (media) state.bindings.push({ chatId: "group", ownerOpenId: "owner" + n, agentId: "agent" + n, boundAt: now });
      });
      rows[appId] = { appId, name: "Role " + n, description: "", enabled: true, origin: "import",
        managedBy: { appId: "cli_0000000000000333", openId: "manager" },
        target: { agentId: "agent" + n, ownerOpenId: "owner" + n, boundAt: now, cwd: root } };
    }
    await store.close();
    if (f7) {
      const directory = join(root, "apps", appId, "extensions");
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "cards.v1.json"), JSON.stringify({ version: 1, cards: [{
        id: "shared.card", appId: f7 === "wrong-app" && n === 1 ? apps[0] : appId,
        title: "Fixture", binding: { agentId: n === 1 ? (f7 === "wrong-app" ? "agent1" : "different-agent") : "agent0", chatId: "group", boundAt: now },
        sections: [{ key: "summary", label: "Summary", maxItems: 1 }],
      }] }));
    }
    if (g6) {
      const directory = join(root, "apps", appId, "extensions");
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "capabilities.v1.json"), JSON.stringify({ version: 1, appId,
        bindings: [{ bindingId: "shared", agentId: "agent" + n, chatId: "group", boundAt: now }],
        roleSlots: [], capabilities: n === 0 || g6 === "both" ? [{ bindingId: "shared", capability: "notify" }] : [], routes: [], producers: [] }));
    }
    if (oldNotice && n === 1) await writeFile(join(root,"apps",appId,"notices.json"),
      await readFile(new URL("../fixtures/m5b-g6-bc29dea-notices.json",import.meta.url)));
    if (g4) {
      const directory = join(root, "apps", appId, "extensions");
      await mkdir(directory, { recursive: true });
      const template = structuredClone(g4Declaration.cards[g4 === "interactive" || g4 === "both" ? 0 : 2]);
      template.appId = appId;
      template.binding = { agentId: "agent" + n, chatId: "group", boundAt: now };
      await writeFile(join(directory, "interactive-cards.v1.json"), JSON.stringify({version:1,cards:[template]}));
      await writeFile(join(directory, "capabilities.v1.json"), JSON.stringify({version:1,appId,
        bindings:[{bindingId:"shared",agentId:"agent"+n,chatId:"group",boundAt:now}],roleSlots:[],
        capabilities:n===0 || g4 === "both" ? [{bindingId:"shared",capability:"interactive_cards"},
          ...(g6 ? [{bindingId:"shared",capability:"notify"}] : [])]:[],routes:[],
        producers:[{producerId:"scheduler",destinations:[{destinationAlias:"card-sync",type:"card-data",target:{bindingId:"shared"}}]}]}));
    }
  }
  await writeFile(join(root, "bots.v2.json"), JSON.stringify({ version: 2,
    legacy: compatibility ? { layout: "root" } : null, apps: rows }));
  coordinator = createBotCoordinator({
    root, home: root, feishu: larks[0].deps, connect: async () => compat, ...(noCards ? { statusCards: false } : {}),
    importPolicy, importVerificationEvent,
    ...(g4 || f6 || oldNotice ? {claimApplication:async()=>async()=>{}} : {}),
    mediaCapabilitiesForApp: async id => roleMediaCapabilities(id, media, privateMedia),
    feishuForApp: async id => {
      const n = apps.indexOf(id), deps = larks[n].deps;
      return { ...deps, createClient: (credentials, ...args) => {
        clientApps[n].push(credentials.appId);
        const client = deps.createClient(credentials, ...args);
        if (f7 || g4) client.im.v1.chat.get = async () => ({ code: 0, data: { chat_mode: "group" } });
        if (g4) client.im.v1.pin = {
          list: async () => pinFailure && n === 0 ? {code:99991672} : ({code:0,data:{items:[...pins[n]].map(message_id=>({message_id,operator_id:ids[n],operator_id_type:"open_id",create_time:"1767225600000"})),has_more:false}}),
          create: async ({data}) => {pins[n].add(data.message_id);return {code:0};},
          delete: async ({path}) => {pins[n].delete(path.message_id);return {code:0};},
        };
        const originalCreate = client.im.v1.message.create;
        client.im.v1.message.create = async request => {
          if ((f7 || g6 || g4) && args[1] === "f7Card") {
            await originalCreate(request);
            return { code: 0, data: { message_id: "fixture-card" } };
          }
          if (request.data.msg_type === "interactive") return originalCreate(request);
          const guards = Object.getOwnPropertySymbols(request.data).map(symbol => request.data[symbol]).filter(value => typeof value === "function");
          if (guards.some(guard => !guard())) throw new Error("guard rejected");
          outboundPosts[n].push({ chatId: request.data.receive_id, uuid: request.data.uuid, appId: credentials.appId });
          return { code: 0, data: { message_id: "fictional-outbound" } };
        };
        client.im.v1.file = { create: async ({ data }) => { outboundUploads[n].push({ name: data.file_name, appId: credentials.appId }); return { file_key: "fictional-upload-key" }; } };
        client.im.v1.messageResource = { get: async ({ path, params }) => {
          resourceReads[n].push({ path, params });
          return { headers: {}, getReadableStream: async function* () { yield Buffer.from("fictional test file"); } };
        } };
        return client;
      } };
    },
    connectRole: async (_home, { clientId }) => {
      const host = hosts[apps.indexOf(clientId.slice("feishu-bots:".length))];
      return { ...host, uploadFile: async input => { host.uploads.push(input); return { kind: "uploaded", file: { id: "up", fileName: input.fileName, mimeType: input.mimeType, size: input.bytes.length, path: "/fictional/upload" } }; }, agent: {
        receiptsSupported: async () => true,
        snapshot: async () => ({ archived: false, busy: host.interruptEnabled && host.activeTurn !== null }),
        agentInfo: async () => ({ archived: false, cwd: root }),
        tail: async () => ({ epoch: "epoch", seq: host.sends.length }),
        submitted: async (_agent, _cursor, key) => {
          host.reconciled.push(key);
          return host.unknownReceipt ? "unknown" : host.sends.some(send => send.key === key) ? "found" : "absent";
        },
        send: async (agent, text, key, _signal, _attachments, behavior) => {
          host.sends.push({ agent, text, key, behavior, attachments: _attachments });
          host.activeTurn = key;
          return host.dropReceipt ? "uncertain" : "accepted";
        },
        stopSnapshot: async () => {
          if (host.beforeStopSnapshot) await host.beforeStopSnapshot();
          if (host.stopReadFailure) throw new Error("snapshot unavailable");
          return { archived: false, busy: host.activeTurn !== null, activeTurnId: host.activeTurn };
        },
        turnOf: async (_agent, _cursor, key) => host.sends.some(send => send.key === key) ? key : null,
        cancelAgent: async () => {
          host.onCancel?.();
          host.cancelStarted?.resolve();
          if (host.cancelGate) await host.cancelGate.promise;
          host.cancels++;
          host.cancelled = true;
          host.activeTurn = null;
          if (host.cancelFailure) { host.stopReadFailure = true; throw new Error("lost receipt"); }
        },
        permissions: async () => host.permissionMode ? [{ requestId: "permission-1", kind: "tool", name: "tool", title: "Test", description: null, detail: null, planText: null, actions: [], questions: [] }] : [],
        respondPermission: async (agent, requestId, reply) => { host.responds.push({ agent, requestId, reply }); host.permissionMode = false; return { kind: "resolved" }; },
        finalReply: async (_agent, _after, key, _timeout, signal) => {
          if (host.permissionMode) return { kind: "attention", reason: "permission" };
          host.finalWaiting = true;
          if (hold && ignoreAbort) await host.gate.promise;
          else if (hold) {
            const pulse = Promise.withResolvers();
            host.poll = pulse;
            if (await Promise.race([host.gate.promise, pulse.promise.then(() => true), new Promise(resolve =>
              signal.addEventListener("abort", resolve, { once: true }))])) return { kind: "pending" };
          }
          if (signal.aborted) return { kind: "pending" };
          if (host.activeTurn === key) host.activeTurn = null;
          return { kind: "reply", text: "reply:" + key };
        },
      } };
    },
  }, createRuntime);
  await coordinator.start();
  const persisted = async n => JSON.parse(await readFile(join(root, "apps", apps[n], "state.json"), "utf8"));
  return { coordinator, larks, hosts, compatSends, persisted, clientApps, root, resourceReads, outboundUploads, outboundPosts, pins };
}

test("M5b-F6-08 a foreign agent reservation cannot resume in a role application", async t => {
  const {coordinator,larks,persisted}=await fixture(t,{f6:"foreign"});
  assert.equal(coordinator.status(apps[1]).connection,"failed");
  assert.equal(coordinator.status(apps[0]).connection,"ready");
  assert.equal(larks[1].createdChats.length,0);
  assert.equal(larks[1].memberLookups.length,0);
  assert.equal((await persisted(1)).groupCreations[0].state,"checking_member");
});

test("M5b-G6-08 a persisted bc29dea sending record recovers without a duplicate post", async t => {
  const {coordinator,larks,root}=await fixture(t,{media:"both",g6:"both",oldNotice:true});
  const path=join(root,"apps",apps[1],"notices.json");
  const data=JSON.parse(await readFile(path,"utf8"));
  assert.equal(data.items.length,0);
  assert.equal(data.requests[0].result,"uncertain");
  assert.equal(data.requests[0].code,"SEND_UNCERTAIN");
  assert.equal(data.requests[0].appId,apps[1]);
  assert.deepEqual(larks.map(lark=>lark.sent.length),[0,0]);
  await until(()=>coordinator.noticeToolsFor("agent1").length===1);
  const tool=coordinator.noticeToolsFor("agent1")[0];
  const result=await tool.execute({requestId:"10000000-0000-4000-8000-000000000088",text:"Synthetic preserved notice"},
    {agent:{id:"agent1",background:false},signal:new AbortController().signal});
  assert.equal(result.structuredContent.status,"uncertain");
  assert.deepEqual(larks.map(lark=>lark.sent.length),[0,0]);
});

test("M5b-F6-03 restart resumes the original membership check without recreating the group", {timeout:10000}, async t => {
  const {coordinator,larks,persisted}=await fixture(t,{f6:true});
  const gate=Promise.withResolvers();
  t.after(()=>gate.resolve({code:0,data:{items:[],has_more:false}}));
  larks[1].memberResults.push(gate.promise);
  const paseo={agents:{ref:()=>({refresh:async()=>({agent:{title:"Role 1",archivedAt:null}})})}};
  const result=await coordinator.f6For(apps[1]).create({agentId:"agent1",previousOperationId:null},paseo,new AbortController().signal);
  await until(()=>larks[1].memberLookups.length>0);
  const first=(await persisted(1)).groupCreations.find(row=>row.id===result.operation.id);
  assert.equal(first.state,"checking_member");
  await coordinator.setEnabled(apps[1],false);
  gate.resolve({code:0,data:{items:[],has_more:false}});
  await coordinator.setEnabled(apps[1],true);
  await until(()=>larks[1].memberLookups.length>=2);
  const after=(await persisted(1)).groupCreations.find(row=>row.id===first.id);
  assert.equal(after.uuid,first.uuid);
  assert.equal(after.appId,apps[1]);
  assert.equal(after.chatId,first.chatId);
  assert.equal(larks[1].createdChats.length,1);
  assert.equal(larks[0].createdChats.length,0);
});

test("M5b-F6-02 stopping during challenge publication prevents the late write", async t => {
  const {coordinator,larks,persisted,root}=await fixture(t,{f6:true});
  const before=await persisted(1), destination=join(root,"apps",apps[1],"state.json");
  const entered=Promise.withResolvers(), gate=Promise.withResolvers(), original=fsPromises.open;
  fsPromises.open=async(path,...args)=>{const handle=await original(path,...args);if(String(path).startsWith(destination+".")){
    const close=handle.close.bind(handle);handle.close=async()=>{await close();entered.resolve();await gate.promise;};}return handle;};
  syncBuiltinESMExports();
  t.after(()=>{gate.resolve();fsPromises.open=original;syncBuiltinESMExports();});
  const challenge=coordinator.f6For(apps[1]).startIdentity().then(()=>"published",()=>"rejected");
  await entered.promise;
  const stopping=coordinator.setEnabled(apps[1],false);
  await until(()=>larks[1].closed>0);
  gate.resolve();
  assert.equal(await challenge,"rejected");
  await stopping;
  assert.deepEqual(await persisted(1),before);
});

test("M5b-F6-01 role identity challenges and creation stay in their own application", async t => {
  const {coordinator,larks,hosts,persisted}=await fixture(t,{f6:true});
  const a=coordinator.f6For(apps[0]), b=coordinator.f6For(apps[1]);
  const first=await a.startIdentity(), second=await b.startIdentity();
  const before=await persisted(1);
  await larks[1].emit(event(1,"wrong-f6",{type:"p2p",text:first.codeText}));
  assert.deepEqual(await persisted(1),before);
  assert.equal(hosts[1].sends.length,0);
  await larks[1].emit(event(1,"right-f6",{type:"p2p",text:second.codeText}));
  assert.equal((await persisted(1)).feishuIdentityChallenge,null);
  const paseo={agents:{ref:()=>({refresh:async()=>({agent:{title:"Role 1",archivedAt:null}})})}};
  const result=await b.create({agentId:"agent1",previousOperationId:null},paseo,new AbortController().signal);
  await until(()=>larks[1].createdChats.length===1);
  assert.equal(larks[0].createdChats.length,0);
  const operation=(await persisted(1)).groupCreations.find(row=>row.id===result.operation.id);
  assert.equal(operation.appId,apps[1]);
  assert.equal(larks[1].createdChats[0].params.uuid,operation.uuid);
});

test("M5b-G4-02 command, pin and callbacks remain in the originating application", async t => {
  const monotonic=performance.now.bind(performance);
  let offset=0;
  t.mock.method(performance,"now",()=>monotonic()+offset);
  const {root,larks,hosts,persisted,pins}=await fixture(t,{media:"both",g4:"interactive"});
  const value={producerId:"scheduler",eventId:"roadmap-1",type:"card-data",version:1,
    expiresAt:new Date(Date.now()+3600000).toISOString(),destinationAlias:"card-sync",payload:roadmapEvent(1).payload};
  const directory=join(root,"apps",apps[0],"events");
  await mkdir(directory,{recursive:true});
  await writeFile(join(directory,"roadmap.json"),JSON.stringify(value));
  await until(async()=>(await persisted(0)).gCardData?.length===1,9000);
  await larks[0].emit(event(0,"command",{mentions:[mention(ids[0],"@_t")],text:"@_t roadmap"}));
  await until(()=>larks[0].sent.length===1,5000);
  await until(async()=>(await persisted(0)).gCardInstances?.[0]?.pin==="pinned",5000);
  assert.equal(hosts[0].sends.length,0);
  assert.deepEqual([...pins[0]],["out-1"]);
  assert.equal(pins[1].size,0);
  const valueOfButton=buttonValue(larks[0].sent[0].card);
  offset=60000;
  const denied=await larks[1].invoke(wireCardAction(valueOfButton,{openId:"owner1",chatId:"group",messageId:"out-1"}));
  assert.equal(denied.toast?.type,"error");
  const ok=await larks[0].invoke(wireCardAction(valueOfButton,{openId:"owner0",chatId:"group",messageId:"out-1"}));
  assert.equal(ok.toast?.type,"info");
  await until(()=>larks[0].sent.length===2,5000);
  assert.equal(larks[1].sent.length,0);
  await until(async()=>(await persisted(0)).gCardActions?.[0]?.state==="sent");
  offset+=60000;
  const command=event(0,"duplicate-detail",{mentions:[mention(ids[0],"@_t")],text:"@_t roadmap-detail"});
  await larks[0].emit(command);
  await until(()=>larks[0].sent.length===3,5000);
  offset+=60000;
  await larks[0].emit(command);
  await delay(200);
  assert.equal(larks[0].sent.length,3,"redelivery must not create another detail card");
  offset+=60000;
  const simultaneous=event(0,"simultaneous-detail",{mentions:[mention(ids[0],"@_t")],text:"@_t roadmap-detail"});
  await Promise.all([larks[0].emit(simultaneous),larks[0].emit(simultaneous)]);
  await until(()=>larks[0].sent.length===4,5000);
  await delay(200);
  assert.equal(larks[0].sent.length,4,"concurrent delivery must create one detail card");
});

test("M5b-G4-01 card events use the authorized application's declaration and credentials", async t => {
  const {root,larks,persisted}=await fixture(t,{media:"both",g4:true});
  const payload=taskEvent("test",1).payload;
  const value={producerId:"scheduler",eventId:"event-1",type:"card-data",version:1,
    expiresAt:new Date(Date.now()+3600000).toISOString(),destinationAlias:"card-sync",payload};
  for (const appId of apps) {
    const dir=join(root,"apps",appId,"events");
    await mkdir(dir,{recursive:true});
    await writeFile(join(dir,"card.json"),JSON.stringify(value));
  }
  await until(()=>larks[0].sent.length===1,9000);
  await until(async()=>(await persisted(0)).gCardInstances?.length===1);
  assert.deepEqual(larks.map(lark=>lark.sent.map(item=>item.chatId)),[["group"],[]]);
  assert.equal((await persisted(0)).gCardInstances?.length,1);
  assert.equal((await persisted(1)).gCardInstances?.length??0,0);
  await writeFile(join(root,"apps",apps[0],"events","card-next.json"),JSON.stringify({
    ...value,eventId:"event-2",payload:taskEvent("test",2).payload,
  }));
  await until(()=>larks[0].patched.length===1,9000);
  assert.deepEqual(larks.map(lark=>lark.patched.length),[1,0]);
  await until(async()=>{
    const journal=JSON.parse(await readFile(join(root,"apps",apps[0],"notices.json"),"utf8"));
    return journal.events.length===2 && journal.events.every(entry=>entry.status==="settled");
  });
});

test("M5b-G6-09 authorized background role notifies only through its own application", async t => {
  const {coordinator,larks,root}=await fixture(t,{media:"both",g6:true,f6:true});
  await until(()=>coordinator.noticeToolsFor("agent0").length===1);
  assert.deepEqual(coordinator.noticeToolsFor("agent1"),[]);
  const tool=coordinator.noticeToolsFor("agent0")[0];
  const input={requestId:"10000000-0000-4000-8000-000000000004",text:"background fixture"};
  const context=id=>({agent:{id,background:true},signal:new AbortController().signal});
  const denied=await tool.execute(input,context("agent1"));
  assert.equal(denied.structuredContent.code,"G_NOT_AUTHORIZED");
  assert.deepEqual(larks.map(lark=>lark.sent.length),[0,0]);
  const accepted=await tool.execute(input,context("agent0"));
  assert.equal(accepted.structuredContent.status,"queued");
  await until(()=>larks[0].sent.length===1);
  assert.deepEqual(larks.map(lark=>lark.sent.map(message=>message.chatId)),[["group"],[]]);
  await until(async()=>JSON.parse(await readFile(join(root,"apps",apps[0],"notices.json"),"utf8")).requests[0]?.result==="confirmed");
});

test("M5b-G6-04 authorized role notifies from its own app and other role is denied", async t => {
  const { coordinator, larks, clientApps } = await fixture(t, { media: "both", g6: true });
  await until(() => coordinator.noticeToolsFor("agent0").length === 1);
  assert.deepEqual(coordinator.noticeToolsFor("agent1"), []);
  const tool = coordinator.noticeToolsFor("agent0")[0];
  const context = id => ({ agent: { id, background: false }, signal: new AbortController().signal });
  const input = { requestId: "10000000-0000-4000-8000-000000000003", text: "synthetic notice" };
  const refused = await tool.execute(input, context("agent1"));
  assert.equal(refused.structuredContent.code, "G_NOT_AUTHORIZED");
  assert.deepEqual(larks.map(lark => lark.sent.length), [0, 0]);
  const result = await tool.execute(input, context("agent0"));
  assert.equal(result.structuredContent.status, "queued");
  await until(() => larks[0].sent.length === 1);
  assert.deepEqual(larks.map(lark => lark.sent.map(message => message.chatId)), [["group"], []]);
  assert.ok(clientApps[0].every(id => id === apps[0]));
  assert.ok(clientApps[1].every(id => id === apps[1]));
});

test("M5b-02b role F7 uses its own app and refuses the other role", async t => {
  const { coordinator, larks, clientApps } = await fixture(t, { media: "both", f7: true });
  await until(() => coordinator.f7ToolsFor("agent0").length === 1);
  assert.deepEqual(coordinator.f7ToolsFor("agent1"), []);
  const tool = coordinator.f7ToolsFor("agent0")[0];
  const input = { cardId: "shared.card", requestId: "10000000-0000-4000-8000-000000000001",
    sections: [{ key: "summary", items: ["fixture"] }] };
  const context = id => ({ agent: { id }, signal: new AbortController().signal });
  const refused = await tool.execute(input, context("agent1"));
  assert.equal(refused.structuredContent.ok, false);
  assert.deepEqual(larks.map(lark => lark.sent.length), [0, 0]);
  const sent = await tool.execute(input, context("agent0"));
  assert.deepEqual(sent.structuredContent, { ok: true });
  assert.deepEqual(larks.map(lark => lark.sent.map(message => message.chatId)), [["group"], []]);
  assert.ok(clientApps[0].every(id => id === apps[0]));
  assert.ok(clientApps[1].every(id => id === apps[1]));
  await coordinator.dispose();
  const late = await tool.execute({ ...input, requestId: "10000000-0000-4000-8000-000000000002" }, context("agent0"));
  assert.equal(late.structuredContent.ok, false);
  assert.deepEqual(larks.map(lark => lark.sent.length), [1, 0]);
});

test("M5b-02c role F7 does not inject a foreign-app declaration", async t => {
  const { coordinator } = await fixture(t, { media: "both", f7: "wrong-app" });
  await until(() => coordinator.f7ToolsFor("agent0").length === 1);
  await delay(300);
  assert.deepEqual(coordinator.f7ToolsFor("agent1"), []);
  assert.equal(coordinator.f7ToolsFor("agent0").length, 1);
});

test("M2b-01 group mention requires this bot ID and its authorized user", async t => {
  const { larks, hosts, persisted } = await fixture(t, { hold: true });
  for (const [id, options] of [
    ["none", {}], ["all", { mentions: [mention("all", "@_all")] }],
    ["bot", { senderType: "app", mentions: [mention(ids[0], "@_t")] }],
    ["other-owner", { sender: "other", mentions: [mention(ids[0], "@_t")] }],
  ]) {
    for (const i of [0, 1]) await larks[i].emit(event(i, id, options));
  }
  for (const i of [0, 1]) {
    assert.deepEqual((await persisted(i)).jobs.map(job => job.id), [],
      "unmentioned, all-mention, bot-sent and unauthorized messages never create jobs");
  }
  const self = mention(ids[0], "@_t");
  const both = [self, mention(ids[1], "@_t2")];
  for (const i of [0, 1]) {
    await larks[i].emit(event(i, "single", { mentions: [self] }));
    await larks[i].emit(event(i, "double", { mentions: both }));
  }
  await until(() => statusCards(larks[0]).length === 2 && statusCards(larks[1]).length === 1);
  hosts.forEach(host => host.gate.resolve());
  await until(() => replies(larks[0]).length === 2 && replies(larks[1]).length === 1);
  assert.deepEqual(hosts.map(host => host.sends.length), [2, 1]);
  assert.ok(hosts[0].sends.every(send => !send.text.includes("@_t")));
  assert.deepEqual(larks.map(lark => sentKeys(replies(lark))), [[["single:0", "group"], ["double:0", "group"]], [["double:0", "group"]]]);
  assert.deepEqual(larks.map(lark => sentKeys(statusCards(lark))), [[["st:single", "group"], ["st:double", "group"]], [["st:double", "group"]]]);
  const replyUuids = larks.map(lark => replies(lark).map(reply => reply.uuid));
  assert.deepEqual(replyUuids, [["single:0", "double:0"], ["double:0"]]);
  const jobs = await Promise.all([0, 1].map(async i => (await persisted(i)).jobs.map(({ id, ownerOpenId }) => [id, ownerOpenId])));
  assert.deepEqual(jobs, [[["single", "owner0"], ["double", "owner0"]], [["double", "owner1"]]]);
});

test("M2b-02 unknown bot ID closes the group route but keeps private chat", async t => {
  const { larks, hosts } = await fixture(t, { missingBot: true, hold: true });
  await larks[0].emit(event(0, "group", { mentions: [mention(ids[0], "@_t")] }));
  await larks[0].emit(event(0, "private", { type: "p2p", chatId: "private" }));
  await until(() => statusCards(larks[0]).length === 1);
  hosts[0].gate.resolve();
  await until(() => replies(larks[0]).length === 1);
  assert.equal(hosts[0].sends.length, 1);
  assert.deepEqual(sentKeys(replies(larks[0])), [["private:0", "private"]]);
  assert.deepEqual(sentKeys(statusCards(larks[0])), [["st:private", "private"]]);
});

test("M2b-03 app-scoped keys reconcile a lost receipt and preserve queue order across chats", async t => {
  const { coordinator, larks, hosts, persisted } = await fixture(t, { hold: true });
  hosts[0].dropReceipt = true;
  const one = event(0, "same-id", { type: "p2p", chatId: "private-t" });
  const two = event(1, "same-id", { type: "p2p", chatId: "private-t2" });
  await Promise.all([larks[0].emit(one), larks[0].emit(one), larks[1].emit(two)]);
  await until(() => hosts[0].sends.length === 1 && hosts[1].sends.length === 1);
  await larks[0].emit(event(0, "next", { mentions: [mention(ids[0], "@_t")] }));
  await larks[0].emit(event(0, "stop", { mentions: [mention(ids[0], "@_t")], text: "@_t 停止" }));
  assert.equal(hosts[0].sends.length, 1);
  assert.notEqual(hosts[0].sends[0].key, hosts[1].sends[0].key);
  await until(() => statusCards(larks[0]).length === 2 && statusCards(larks[1]).length === 1);
  hosts[0].gate.resolve();
  hosts[1].gate.resolve();
  await until(() => replies(larks[0]).length === 2 && replies(larks[1]).length === 1);
  await until(async () => (await persisted(0)).jobs.every(job => job.reply?.state === "sent"));
  const jobs = (await persisted(0)).jobs;
  assert.deepEqual(jobs.map(job => [job.id, job.requestKey, job.dispatch, job.reply.state]),
    hosts[0].sends.map((send, i) => [i === 0 ? "same-id" : "next", send.key, "sent", "sent"]));
  assert.ok(hosts[0].reconciled.includes(jobs[0].requestKey));
  assert.ok(hosts.every(host => host.sends.every(send => send.behavior === "queue")));
  assert.deepEqual(sentKeys(replies(larks[0])), [["same-id:0", "private-t"], ["next:0", "group"]]);
  assert.deepEqual(sentKeys(statusCards(larks[0])), [["st:same-id", "private-t"], ["st:next", "group"]]);
  assert.deepEqual(sentKeys(replies(larks[1])), [["same-id:0", "private-t2"]]);
  assert.deepEqual(sentKeys(statusCards(larks[1])), [["st:same-id", "private-t2"]]);
  await coordinator.setEnabled(apps[0], false);
  await larks[1].emit(event(1, "after-stop", { type: "p2p", chatId: "private-t2" }));
  await until(() => replies(larks[1]).length === 2);
  assert.deepEqual(sentKeys(replies(larks[1])), [["same-id:0", "private-t2"], ["after-stop:0", "private-t2"]]);
  assert.deepEqual(sentKeys(statusCards(larks[1])), [["st:same-id", "private-t2"], ["st:after-stop", "private-t2"]]);
  assert.equal(hosts[0].sends.length, 2);
});

test("M2b-04 stale group generation cannot reply after bot removal and rejoin", async t => {
  const { larks, hosts } = await fixture(t, { hold: true });
  const tagged = { mentions: [mention(ids[0], "@_t")] };
  await larks[0].emit(event(0, "old-group", tagged));
  await until(() => hosts[0].sends.length === 1);
  const membership = (kind, id) => {
    const raw = wireEvent({ chat_id: "group" }, kind);
    return larks[0].invoke({ ...raw, header: { ...raw.header, app_id: apps[0], event_id: id } });
  };
  await until(() => statusCards(larks[0]).length === 1);
  await membership("im.chat.member.bot.deleted_v1", "remove");
  await larks[0].emit(event(0, "inactive", tagged));
  await membership("im.chat.member.bot.added_v1", "rejoin");
  await larks[0].emit(event(0, "new-group", tagged));
  await until(() => statusCards(larks[0]).length === 2);
  hosts[0].gate.resolve();
  await until(() => replies(larks[0]).length === 1);
  assert.equal(hosts[0].sends.length, 2);
  assert.deepEqual(sentKeys(replies(larks[0])), [["new-group:0", "group"]]);
  assert.deepEqual(sentKeys(statusCards(larks[0])), [["st:old-group", "group"], ["st:new-group", "group"]]);
});

test("M2b-06 re-enable reconciles the recorded send before accepting more work", async t => {
  const { coordinator, larks, hosts, persisted } = await fixture(t);
  hosts[0].dropReceipt = true;
  const message = event(0, "resume-id", { type: "p2p", chatId: "original" });
  await larks[0].emit(message);
  await until(() => hosts[0].sends.length === 1);
  await until(() => statusCards(larks[0]).length === 1);
  await coordinator.setEnabled(apps[0], false);
  const before = (await persisted(0)).jobs[0];
  assert.equal(before.dispatch, "sending");
  assert.equal(before.requestKey, hosts[0].sends[0].key);
  await coordinator.setEnabled(apps[0], true);
  await larks[0].emit(message);
  await until(() => replies(larks[0]).length === 1);
  assert.equal(hosts[0].sends.length, 1);
  assert.deepEqual(hosts[0].reconciled, [before.requestKey]);
  assert.equal((await persisted(0)).jobs[0].dispatch, "sent");
  assert.deepEqual(sentKeys(replies(larks[0])), [["resume-id:0", "original"]]);
  assert.deepEqual(sentKeys(statusCards(larks[0])), [["st:resume-id", "original"]]);
});

test("M2b-05 legacy unmentioned message keeps its key and legacy pairing rejects a role's agent", async t => {
  const { coordinator, larks, compatSends } = await fixture(t, { compatibility: true });
  await assert.rejects(coordinator.legacy.pairing.create("agent1"), /Agent is occupied/);
  const paired = await coordinator.legacy.pairing.create("pair-target");
  await larks[0].emit(event(0, "pair", { chatId: "new-chat", text: paired.pairCode }));
  assert.ok((await coordinator.legacy.pairing.list()).bindings.some(row => row.chatId === "new-chat"));
  await larks[0].emit(event(0, "old-request"));
  await until(() => compatSends.includes("old-request"));
  assert.deepEqual(compatSends, ["old-request"]);
});

test("M5a-01 both applications create status cards while their own jobs run", async t => {
  const { larks, hosts, clientApps } = await fixture(t, { hold: true });
  await Promise.all([0, 1].map(i => larks[i].emit(event(i, "m5a-" + i, { type: "p2p", chatId: "private-" + i }))));
  await until(() => hosts.every(host => host.sends.length === 1));
  await until(() => larks.every(lark => statusCards(lark).length === 1));
  assert.deepEqual(larks.map(lark => sentKeys(statusCards(lark))), [[["st:m5a-0", "private-0"]], [["st:m5a-1", "private-1"]]]);
  assert.deepEqual(larks.map(lark => replies(lark).length), [0, 0]);
  assert.ok(clientApps.every((ids, n) => ids.length > 0 && ids.every(id => id === apps[n])));
});

test("M5a-02 one app's rejected status card does not block the other app", async t => {
  const { larks, hosts, persisted } = await fixture(t, { hold: true });
  larks[0].sendResults.push({ code: 99991672, msg: "permission denied" });
  await Promise.all([0, 1].map(i => larks[i].emit(event(i, "denied-" + i, { type: "p2p", chatId: "private-" + i }))));
  await until(() => hosts.every(host => host.sends.length === 1));
  await until(() => larks.every(lark => statusCards(lark).length === 1));
  await until(async () => (await persisted(1)).jobs[0].card?.messageId != null);
  assert.deepEqual(larks.map(lark => sentKeys(statusCards(lark))), [[["st:denied-0", "private-0"]], [["st:denied-1", "private-1"]]]);
  assert.equal((await persisted(1)).jobs[0].card.messageId, "out-1");
  hosts[1].gate.resolve();
  await until(() => replies(larks[1]).length === 1);
  assert.deepEqual(sentKeys(replies(larks[1])), [["denied-1:0", "private-1"]]);
});


test("M5a-03 approval stays within its app, owner and original card", async t => {
  const { larks, hosts, persisted } = await fixture(t, { hold: true });
  hosts[0].permissionMode = true;
  await larks[0].emit(event(0, "permission-job", { type: "p2p", chatId: "private-0" }));
  await until(async () => (await persisted(0)).approvals.some(row => row.state === "open"));
  const approval = (await persisted(0)).approvals[0];
  assert.equal(approval.appId, apps[0]);
  assert.equal(approval.chatId, "private-0");
  assert.equal(larks[0].sent.filter(row => row.uuid === "ap:" + approval.id).length, 1);
  assert.equal(larks[1].sent.length, 0);
  const value = { fb: 1, a: approval.id, n: approval.nonce, c: "allow" };
  const click = (index, owner, chat, id, headerApp = apps[index]) => {
    const raw = wireCardAction(value, { openId: owner, chatId: chat, messageId: id });
    return larks[index].invoke({ ...raw, header: { ...raw.header, app_id: headerApp } });
  };
  await click(0, "stranger", approval.chatId, approval.messageId);
  await click(0, "owner0", "other-chat", approval.messageId);
  await click(0, "owner0", approval.chatId, "wrong-message-id");
  await click(0, "owner0", approval.chatId, approval.messageId, apps[1]);
  await click(1, "owner0", approval.chatId, approval.messageId);
  assert.deepEqual(hosts.map(host => host.responds.length), [0, 0]);
  await click(0, "owner0", approval.chatId, approval.messageId);
  await until(() => hosts[0].responds.length === 1);
  await click(0, "owner0", approval.chatId, approval.messageId);
  assert.deepEqual(hosts.map(host => host.responds.length), [1, 0]);
  assert.deepEqual(hosts[0].responds[0], { agent: "agent0", requestId: "permission-1", reply: { behavior: "allow" } });
});

test("M5a-04 approval from a retired group generation cannot be accepted", async t => {
  const { larks, hosts, persisted } = await fixture(t, { hold: true });
  hosts[0].permissionMode = true;
  await larks[0].emit(event(0, "permission-group", { mentions: [mention(ids[0], "@_t")] }));
  await until(async () => (await persisted(0)).approvals.some(row => row.state === "open"));
  const approval = (await persisted(0)).approvals[0];
  for (const [kind, id] of [["im.chat.member.bot.deleted_v1", "remove"], ["im.chat.member.bot.added_v1", "rejoin"]]) {
    const raw = wireEvent({ chat_id: "group" }, kind);
    await larks[0].invoke({ ...raw, header: { ...raw.header, app_id: apps[0], event_id: id } });
  }
  const value = { fb: 1, a: approval.id, n: approval.nonce, c: "allow" };
  const raw = wireCardAction(value, { openId: "owner0", chatId: "group", messageId: approval.messageId });
  const result = await larks[0].invoke({ ...raw, header: { ...raw.header, app_id: apps[0] } });
  assert.equal(result.toast.type, "error");
  assert.deepEqual(hosts.map(host => host.responds.length), [0, 0]);
});


test("M5a-05 stop only cancels a turn from the same application and chat", async t => {
  const { larks, hosts, persisted } = await fixture(t, { hold: true });
  await larks[0].emit(event(0, "stop-target", { type: "p2p", chatId: "private-0" }));
  await until(() => hosts[0].sends.length === 1);
  const stop = (id, options) => {
    const raw = event(0, id, options);
    raw.event.message.create_time = String(Date.now());
    return larks[0].emit(raw);
  };
  await stop("wrong-stop", { mentions: [mention(ids[0], "@_t")], text: "@_t \u505c\u6b62" });
  await delay(150);
  assert.deepEqual(hosts.map(host => host.cancels), [0, 0]);
  await stop("right-stop", { type: "p2p", chatId: "private-0", text: "\u505c\u6b62" });
  await until(() => hosts[0].cancels === 1);
  await until(async () => !!(await persisted(0)).jobs[0].stoppedAt);
  assert.deepEqual(hosts.map(host => host.cancels), [1, 0]);
  await until(() => stopNotices(larks[0]).length === 2);
  assert.deepEqual(sentKeys(stopNotices(larks[0])), [["stop:wrong-stop:0", "group"], ["stop:right-stop:0", "private-0"]]);
  await stop("right-stop", { type: "p2p", chatId: "private-0", text: "\u505c\u6b62" });
  assert.equal(stopNotices(larks[0]).length, 2);
  hosts[0].gate.resolve();
  await delay(150);
  assert.equal(replies(larks[0]).length, 0);
  assert.ok((await persisted(0)).jobs[0].stoppedAt);
});


test("M5a-06 a stop with an unknown receipt is reconciled after restart", async t => {
  const { coordinator, larks, hosts, persisted, root } = await fixture(t, { hold: true });
  hosts[0].cancelFailure = true;
  await larks[0].emit(event(0, "recover-target", { type: "p2p", chatId: "private-0" }));
  await until(() => hosts[0].sends.length === 1);
  const raw = event(0, "recover-stop", { type: "p2p", chatId: "private-0", text: "\u505c\u6b62" });
  raw.event.message.create_time = String(Date.now());
  await larks[0].emit(raw);
  await until(() => hosts[0].cancels === 1);
  assert.equal((await readdir(join(root, "apps", apps[0], "pending-stops"))).length, 1);
  await coordinator.setEnabled(apps[0], false);
  hosts[0].stopReadFailure = false;
  await coordinator.setEnabled(apps[0], true);
  await until(async () => !!(await persisted(0)).jobs[0].stoppedAt);
  await until(async () => (await readdir(join(root, "apps", apps[0], "pending-stops"))).length === 0);
  assert.equal(hosts[0].cancels, 1);
  assert.equal(replies(larks[0]).length, 0);
});


function roleMediaCapabilities(id, media, privateMedia) {
  return {
    load: async () => {},
    snapshot: () => media ? { status: "loaded", declaration: { appId: id, bindings: [{ chatId: "group" }] } } : { status: "disabled" },
    approve(binding, appId, capability) {
      if (appId !== id || binding.boundAt !== now) return null;
      const inGroup = media && (media === "both" || id === apps[0]) && binding.chatId === "group" &&
        ["receive_media", "send_file"].includes(capability);
      const inPrivate = privateMedia && id === apps[0] && binding.chatId === "media-dm" && capability === "receive_media";
      return inGroup || inPrivate ? { binding, declaration: {}, declarationBinding: { bindingId: "fixture" } } : null;
    },
  };
}

test("M5a-07 group media respects explicit app-scoped permissions and keeps references in memory", async t => {
  const { larks, hosts, resourceReads, persisted } = await fixture(t, { media: true, hold: true });
  const fileEvent = (i, id, chatId = "group", chatType = "group") => {
    const raw = wireEvent({ sender: { sender_type: "user", sender_id: { open_id: "owner" + i } },
      message: { message_type: "file", message_id: id, chat_id: chatId, chat_type: chatType,
        content: JSON.stringify({ file_key: "fictional-key", file_name: "fictional.txt" }), mentions: [mention(ids[i], "@_bot")], create_time: String(Date.now()) } });
    return { ...raw, header: { ...raw.header, app_id: apps[i] } };
  };
  await larks[1].emit(fileEvent(1, "denied-file"));
  await larks[0].emit(fileEvent(0, "private-file", "private-0", "p2p"));
  await larks[0].emit(fileEvent(0, "allowed-file"));
  await until(() => hosts[0].uploads.length === 1);
  await until(() => hosts[0].sends.length === 1);
  assert.deepEqual(resourceReads.map(rows => rows.length), [1, 0]);
  assert.equal(resourceReads[0][0].path.message_id, "allowed-file");
  assert.deepEqual(hosts.map(host => host.uploads.length), [1, 0]);
  assert.equal(hosts[0].sends[0].attachments[0].id, "up");
  assert.deepEqual((await persisted(1)).jobs.map(job => job.id), []);
  assert.equal((await persisted(0)).jobs[0].media ?? null, null);
  assert.equal(Buffer.from(hosts[0].uploads[0].bytes).toString("utf8"), "fictional test file");
  await until(() => statusCards(larks[0]).length === 1);
  assert.equal(larks[0].sent.filter(row => row.uuid === "media:allowed-file:0").length, 0);
});


test("M5a-08 uncertain media receipt is not sent twice", async t => {
  const { larks, hosts, persisted } = await fixture(t, { media: true, hold: true });
  hosts[0].dropReceipt = true; hosts[0].unknownReceipt = true;
  const raw = wireEvent({ sender: { sender_type: "user", sender_id: { open_id: "owner0" } },
    message: { message_type: "file", message_id: "uncertain-file", chat_id: "group", chat_type: "group",
      content: JSON.stringify({ file_key: "fictional-key", file_name: "fictional.txt" }),
      mentions: [mention(ids[0], "@_bot")], create_time: String(Date.now()) } });
  await larks[0].emit({ ...raw, header: { ...raw.header, app_id: apps[0] } });
  await until(async () => (await persisted(0)).jobs[0]?.reply?.state === "sent");
  assert.equal(hosts[0].sends.length, 1);
  assert.equal(hosts[0].uploads.length, 1);
  assert.equal((await persisted(0)).jobs[0].reply.text, "Your attachment may not have arrived. If I don’t reply soon, please send it again.");
});

test("M5a-09 removing a bot retires the old media grant", async t => {
  const { larks, hosts, resourceReads } = await fixture(t, { media: true, hold: true });
  const membership = (kind, id) => { const raw = wireEvent({ chat_id: "group" }, kind); return larks[0].invoke({ ...raw, header: { ...raw.header, app_id: apps[0], event_id: id } }); };
  await membership("im.chat.member.bot.deleted_v1", "remove-media");
  await membership("im.chat.member.bot.added_v1", "rejoin-media");
  const raw = wireEvent({ sender: { sender_type: "user", sender_id: { open_id: "owner0" } },
    message: { message_type: "file", message_id: "retired-file", chat_id: "group", chat_type: "group",
      content: JSON.stringify({ file_key: "fictional-key", file_name: "fictional.txt" }),
      mentions: [mention(ids[0], "@_bot")], create_time: String(Date.now()) } });
  await larks[0].emit({ ...raw, header: { ...raw.header, app_id: apps[0] } });
  await delay(150);
  assert.deepEqual(resourceReads.map(rows => rows.length), [0, 0]);
  assert.deepEqual(hosts.map(host => host.uploads.length), [0, 0]);
  assert.deepEqual(hosts.map(host => host.sends.length), [0, 0]);
});


test("M5a-10 a later private message waits for the role conversation", async t => {
  const { larks, hosts, persisted } = await fixture(t, { hold: true });
  hosts[0].interruptEnabled = true;
  await larks[0].emit(event(0, "h1-first", { type: "p2p", chatId: "private-0" }));
  await until(() => hosts[0].sends.length === 1);
  await larks[0].emit(event(0, "h1-next", { type: "p2p", chatId: "private-0" }));
  await until(async () => (await persisted(0)).jobs.length === 2);
  assert.equal((await persisted(0)).jobs[1].interruptOf, undefined);
  assert.deepEqual(hosts[0].sends.map(row => row.behavior), ["queue"]);
  hosts[0].gate.resolve();
  await until(() => replies(larks[0]).length === 2);
  assert.deepEqual(hosts[0].sends.map(row => row.behavior), ["queue", "queue"]);
  assert.deepEqual(sentKeys(replies(larks[0])), [["h1-first:0", "private-0"], ["h1-next:0", "private-0"]]);
});


test("M5a-11 text waits behind media in the same authorized group", async t => {
  const { larks, hosts, persisted } = await fixture(t, { media: true, hold: true });
  hosts[0].interruptEnabled = true;
  const raw = wireEvent({ sender: { sender_type: "user", sender_id: { open_id: "owner0" } },
    message: { message_type: "file", message_id: "h1-file", chat_id: "group", chat_type: "group",
      content: JSON.stringify({ file_key: "fictional-key", file_name: "fictional.txt" }),
      mentions: [mention(ids[0], "@_bot")], create_time: String(Date.now()) } });
  await larks[0].emit({ ...raw, header: { ...raw.header, app_id: apps[0] } });
  await until(() => hosts[0].sends.length === 1);
  await larks[0].emit(event(0, "h1-text", { mentions: [mention(ids[0], "@_t")] }));
  assert.equal(hosts[0].uploads.length, 1);
  await until(async () => (await persisted(0)).jobs.length === 2);
  assert.equal((await persisted(0)).jobs[1].interruptOf, undefined);
  assert.deepEqual(hosts[0].sends.map(row => row.behavior), ["queue"]);
  hosts[0].gate.resolve();
  await until(() => replies(larks[0]).length === 2);
  assert.deepEqual(hosts[0].sends.map(row => row.behavior), ["queue", "queue"]);
  assert.deepEqual(sentKeys(replies(larks[0])), [["h1-file:0", "group"], ["h1-text:0", "group"]]);
});


test("M5a-12 media queue acknowledgement waits for status card failure", async t => {
  const { larks, hosts } = await fixture(t, { media: true, hold: true });
  larks[0].onSend = row => row.uuid === "st:fallback-file" ? { code: 99991672, msg: "permission denied" } : undefined;
  const raw = wireEvent({ sender: { sender_type: "user", sender_id: { open_id: "owner0" } },
    message: { message_type: "file", message_id: "fallback-file", chat_id: "group", chat_type: "group",
      content: JSON.stringify({ file_key: "fictional-key", file_name: "fictional.txt" }),
      mentions: [mention(ids[0], "@_bot")], create_time: String(Date.now()) } });
  await larks[0].emit({ ...raw, header: { ...raw.header, app_id: apps[0] } });
  await until(() => hosts[0].sends.length === 1);
  assert.equal(larks[0].sent.filter(row => row.uuid === "media:fallback-file:0").length, 0);
  await until(() => larks[0].sent.filter(row => row.uuid === "media:fallback-file:0").length === 1, 10000);
  assert.deepEqual(sentKeys(larks[0].sent.filter(row => row.uuid === "media:fallback-file:0")), [["media:fallback-file:0", "group"]]);
  assert.deepEqual(larks[1].sent, []);
});


test("M5a-13 outbound file tool is scoped to the approved application and revoked on removal", async t => {
  const { coordinator, larks, root, outboundUploads, outboundPosts } = await fixture(t, { media: true, hold: true });
  assert.equal(typeof coordinator.mediaToolsFor, "function");
  await until(() => coordinator.mediaToolsFor("agent0").length === 1);
  const tool = coordinator.mediaToolsFor("agent0")[0];
  assert.equal(coordinator.mediaToolsFor("agent1").length, 0);
  await writeFile(join(root, "fictional.txt"), "fictional contents");
  const input = tool.input.parse({ requestId: "12345678-9abc-4def-8abc-123456789abc", relativePath: "fictional.txt" });
  const context = { agent: { id: "agent0" }, signal: new AbortController().signal };
  const first = await tool.execute(input, context);
  const duplicate = await tool.execute(input, context);
  assert.equal(first.structuredContent.status, "confirmed");
  assert.equal(duplicate.structuredContent.status, "confirmed");
  assert.deepEqual(outboundUploads.map(rows => rows.length), [1, 0]);
  assert.deepEqual(outboundPosts.map(rows => rows.map(row => [row.chatId, row.appId])), [[["group", apps[0]]], []]);
  const membership = (kind, id) => { const raw = wireEvent({ chat_id: "group" }, kind); return larks[0].invoke({ ...raw, header: { ...raw.header, app_id: apps[0], event_id: id } }); };
  await membership("im.chat.member.bot.deleted_v1", "remove-outbound");
  await membership("im.chat.member.bot.added_v1", "rejoin-outbound");
  assert.equal(coordinator.mediaToolsFor("agent0").length, 0);
  const result = await tool.execute(input, context);
  assert.equal(result.structuredContent.status, "rejected");
  assert.equal(result.structuredContent.code, "G_NOT_AUTHORIZED");
  assert.deepEqual(outboundUploads.map(rows => rows.length), [1, 0]);
  assert.deepEqual(outboundPosts.map(rows => rows.length), [1, 0]);
});


test("M5a-14 media immediately acknowledges when status cards are disabled", async t => {
  const { larks, hosts } = await fixture(t, { media: true, hold: true, noCards: true });
  const raw = wireEvent({ sender: { sender_type: "user", sender_id: { open_id: "owner0" } },
    message: { message_type: "file", message_id: "no-card-file", chat_id: "group", chat_type: "group",
      content: JSON.stringify({ file_key: "fictional-key", file_name: "fictional.txt" }),
      mentions: [mention(ids[0], "@_bot")], create_time: String(Date.now()) } });
  await larks[0].emit({ ...raw, header: { ...raw.header, app_id: apps[0] } });
  await until(() => larks[0].sent.some(row => row.uuid === "media:no-card-file:0"));
  assert.deepEqual(sentKeys(larks[0].sent), [["media:no-card-file:0", "group"]]);
  await until(() => hosts[0].sends.length === 1);
  assert.equal(larks[1].sent.length, 0);
});

test("M5a-15 a rate-limited application does not delay the other application's card", async t => {
  const { larks, hosts } = await fixture(t, { hold: true });
  larks[0].sendResults.push({ code: 99991400, msg: "rate limited" });
  await Promise.all([0, 1].map(i => larks[i].emit(event(i, "rate-" + i, { type: "p2p", chatId: "private-" + i }))));
  await until(() => hosts.every(host => host.sends.length === 1));
  await until(() => statusCards(larks[1]).length === 1);
  assert.deepEqual(sentKeys(statusCards(larks[1])), [["st:rate-1", "private-1"]]);
  hosts[1].gate.resolve();
  await until(() => replies(larks[1]).length === 1);
  assert.deepEqual(sentKeys(replies(larks[1])), [["rate-1:0", "private-1"]]);
  await until(() => statusCards(larks[0]).length === 2, 10000);
  assert.deepEqual(sentKeys(statusCards(larks[0])), [["st:rate-0", "private-0"], ["st:rate-0", "private-0"]]);
});

test("M5a-16 another conversation queues without interrupting the active turn", async t => {
  const { larks, hosts } = await fixture(t, { hold: true });
  hosts[0].interruptEnabled = true;
  await larks[0].emit(event(0, "cross-first", { type: "p2p", chatId: "private-0" }));
  await until(() => hosts[0].sends.length === 1);
  await larks[0].emit(event(0, "cross-next", { mentions: [mention(ids[0], "@_t")] }));
  await delay(150);
  assert.equal(hosts[0].sends.length, 1);
  hosts[0].gate.resolve();
  await until(() => hosts[0].sends.length === 2);
  await until(() => replies(larks[0]).length === 2);
  assert.deepEqual(hosts[0].sends.map(row => row.behavior), ["queue", "queue"]);
  assert.deepEqual(sentKeys(replies(larks[0])), [["cross-first:0", "private-0"], ["cross-next:0", "group"]]);
});

async function legacyInterrupt(t, host, id, predecessor, deliver) {
  const update = StateStore.prototype.update;
  const inject = t.mock.method(StateStore.prototype, "update", function (mutate, beforePublish) {
    return update.call(this, draft => {
      const existed = draft.jobs.some(row => row.id === id);
      mutate(draft);
      const job = draft.jobs.find(row => row.id === id && row.dispatch === "pending");
      if (!existed && job) job.interruptOf = predecessor;
    }, beforePublish);
  });
  try {
    await deliver();
  } finally {
    inject.mock.restore();
  }
  host.poll?.resolve();
}

test("M5a-17 a lost interrupt receipt is reconciled by its app key after restart", async t => {
  const { coordinator, larks, hosts, persisted } = await fixture(t, { hold: true });
  hosts[0].interruptEnabled = true;
  await larks[0].emit(event(0, "resume-first", { type: "p2p", chatId: "private-0" }));
  await until(() => hosts[0].sends.length === 1);
  await until(async () => (await persisted(0)).jobs[0]?.dispatch === "sent");
  hosts[0].dropReceipt = true;
  await legacyInterrupt(t, hosts[0], "resume-next", "resume-first", () => larks[0].emit(event(0, "resume-next", { type: "p2p", chatId: "private-0" })));
  await until(() => hosts[0].sends.length === 2);
  await until(async () => !!(await persisted(0)).jobs[1]?.sendStartedAt);
  await coordinator.setEnabled(apps[0], false);
  await coordinator.setEnabled(apps[0], true);
  await until(async () => !!(await persisted(0)).jobs[0]?.supersededBy);
  assert.equal(hosts[0].sends.length, 2);
  assert.equal(hosts[0].sends[1].behavior, "interrupt");
  assert.equal(hosts[0].reconciled.includes(hosts[0].sends[1].key), true);
  hosts[0].gate.resolve();
  await until(() => replies(larks[0]).length === 1);
  assert.deepEqual(sentKeys(replies(larks[0])), [["resume-next:0", "private-0"]]);
});


test("M5a-18 superseded media never emits a late queue acknowledgement", async t => {
  const { larks, hosts, persisted } = await fixture(t, { media: true, hold: true });
  hosts[0].interruptEnabled = true;
  larks[0].onSend = row => row.uuid === "st:abandoned-file" ? { code: 99991672, msg: "permission denied" } : undefined;
  const raw = wireEvent({ sender: { sender_type: "user", sender_id: { open_id: "owner0" } },
    message: { message_type: "file", message_id: "abandoned-file", chat_id: "group", chat_type: "group",
      content: JSON.stringify({ file_key: "fictional-key", file_name: "fictional.txt" }),
      mentions: [mention(ids[0], "@_bot")], create_time: String(Date.now()) } });
  await larks[0].emit({ ...raw, header: { ...raw.header, app_id: apps[0] } });
  await until(() => hosts[0].sends.length === 1 && statusCards(larks[0]).some(row => row.uuid === "st:abandoned-file"));
  await legacyInterrupt(t, hosts[0], "replacement", "abandoned-file", () => larks[0].emit(event(0, "replacement", { mentions: [mention(ids[0], "@_t")] })));
  await until(async () => !!(await persisted(0)).jobs[0]?.supersededBy);
  await until(async () => !!(await persisted(0)).jobs[0]?.card?.closed, 10000);
  assert.equal(larks[0].sent.filter(row => row.uuid === "media:abandoned-file:0").length, 0);
});

test("M5a-19 a failed approval card falls back only in its original conversation", async t => {
  const { larks, hosts, persisted } = await fixture(t, { hold: true });
  hosts[0].permissionMode = true;
  larks[0].onSend = row => row.uuid.startsWith("ap:") ? { code: 99991672, msg: "permission denied" } : undefined;
  await larks[0].emit(event(0, "approval-fallback", { type: "p2p", chatId: "private-0" }));
  await until(async () => (await persisted(0)).approvals.some(row => row.state === "dropped"), 12000);
  await until(() => replies(larks[0]).length === 1, 12000);
  assert.deepEqual(sentKeys(replies(larks[0])), [["approval-fallback:0", "private-0"]]);
  assert.equal(hosts[0].responds.length, 0);
  assert.equal(larks[1].sent.length, 0);
});

test("M5a-20 reconciles an accepted legacy media send before checking expiry after restart", async t => {
  const { coordinator, larks, hosts, persisted, root } = await fixture(t, { media: true, hold: true });
  hosts[0].dropReceipt = true;
  const raw = wireEvent({ sender: { sender_type: "user", sender_id: { open_id: "owner0" } },
    message: { message_type: "file", message_id: "expired-receipt", chat_id: "group", chat_type: "group",
      content: JSON.stringify({ file_key: "fictional-key", file_name: "fictional.txt" }),
      mentions: [mention(ids[0], "@_bot")], create_time: String(Date.now()) } });
  await larks[0].emit({ ...raw, header: { ...raw.header, app_id: apps[0] } });
  await until(() => hosts[0].sends.length === 1);
  await coordinator.setEnabled(apps[0], false);
  const path = join(root, "apps", apps[0], "state.json");
  const data = JSON.parse(await readFile(path, "utf8"));
  assert.equal(data.jobs[0].dispatch, "sending");
  data.jobs[0].media = {
    kind: "file", fileKey: "fictional-key", fileName: "fictional.txt", appId: apps[0],
    binding: { chatId: "group", agentId: "agent0", ownerOpenId: "owner0", boundAt: now },
    stage: "uploaded", path: "media/legacy/old.txt", savedAt: "2020-01-01T00:00:00.000Z",
    mimeType: "text/plain", upload: hosts[0].sends[0].attachments[0],
  };
  await writeFile(path, JSON.stringify(data));
  await coordinator.setEnabled(apps[0], true);
  await until(async () => (await persisted(0)).jobs[0]?.dispatch === "sent");
  assert.equal(hosts[0].sends.length, 1);
  assert.equal(hosts[0].reconciled.includes(hosts[0].sends[0].key), true);
  hosts[0].gate.resolve();
  await until(() => replies(larks[0]).length === 1);
  assert.deepEqual(sentKeys(replies(larks[0])), [["expired-receipt:0", "group"]]);
});

test("M5a-22 a confirmed stop releases the next conversation without waiting for the old poll", async t => {
  const { larks, hosts, persisted } = await fixture(t, { hold: true });
  hosts[0].interruptEnabled = true;
  await larks[0].emit(event(0, "stop-head", { type: "p2p", chatId: "private-0" }));
  await until(() => hosts[0].sends.length === 1);
  await larks[0].emit(event(0, "stop-next", { mentions: [mention(ids[0], "@_t")] }));
  const raw = event(0, "stop-release", { type: "p2p", chatId: "private-0", text: "\u505c\u6b62" });
  raw.event.message.create_time = String(Date.now());
  await larks[0].emit(raw);
  await until(async () => !!(await persisted(0)).jobs[0]?.stoppedAt);
  await until(() => hosts[0].sends.length === 2);
  assert.deepEqual(hosts[0].sends.map(row => row.behavior), ["queue", "queue"]);
  assert.equal(hosts[0].cancels, 1);
  assert.equal(replies(larks[0]).length, 0);
});

test("M5a-23 stopping a waiting turn retires its approval card", async t => {
  const { larks, hosts, persisted } = await fixture(t, { hold: true });
  hosts[0].permissionMode = true;
  await larks[0].emit(event(0, "stop-approval", { type: "p2p", chatId: "private-0" }));
  await until(async () => (await persisted(0)).approvals.some(row => row.state === "open"));
  const approval = (await persisted(0)).approvals[0];
  const raw = event(0, "stop-waiting", { type: "p2p", chatId: "private-0", text: "\u505c\u6b62" });
  raw.event.message.create_time = String(Date.now());
  await larks[0].emit(raw);
  await until(async () => !!(await persisted(0)).jobs[0]?.stoppedAt);
  await until(async () => (await persisted(0)).approvals[0]?.state === "elsewhere");
  const click = wireCardAction({ fb: 1, a: approval.id, n: approval.nonce, c: "allow" },
    { openId: "owner0", chatId: "private-0", messageId: approval.messageId });
  await larks[0].invoke({ ...click, header: { ...click.header, app_id: apps[0] } });
  assert.equal(hosts[0].responds.length, 0);
});

test("M5a-24 interrupting a waiting turn retires the old approval", async t => {
  const { larks, hosts, persisted } = await fixture(t, { hold: true });
  hosts[0].permissionMode = true; hosts[0].interruptEnabled = true;
  await larks[0].emit(event(0, "interrupt-approval", { type: "p2p", chatId: "private-0" }));
  await until(async () => (await persisted(0)).approvals.some(row => row.state === "open"));
  const approval = (await persisted(0)).approvals[0];
  await legacyInterrupt(t, hosts[0], "interrupt-after-approval", "interrupt-approval", () => larks[0].emit(event(0, "interrupt-after-approval", { type: "p2p", chatId: "private-0" })));
  await until(() => hosts[0].sends.length === 2);
  await until(async () => !!(await persisted(0)).jobs[0]?.supersededBy);
  await until(async () => (await persisted(0)).approvals[0]?.state === "elsewhere");
  const raw = wireCardAction({ fb: 1, a: approval.id, n: approval.nonce, c: "allow" },
    { openId: "owner0", chatId: "private-0", messageId: approval.messageId });
  await larks[0].invoke({ ...raw, header: { ...raw.header, app_id: apps[0] } });
  assert.equal(hosts[0].responds.length, 0);
  assert.equal(hosts[0].sends[1].behavior, "interrupt");
});

test("M5a-29 role shutdown gives in-flight work up to one second before closing the host", { timeout: 8000 }, async t => {
  const closed = [];
  const { coordinator, larks, hosts } = await fixture(t, { hold: true, ignoreAbort: true, onClose: n => closed.push(n) });
  await larks[0].emit(event(0, "shutdown-in-flight", { type: "p2p", chatId: "private-0" }));
  await until(() => hosts[0].finalWaiting);
  const start = performance.now();
  const stop = coordinator.setEnabled(apps[0], false);
  await delay(250);
  assert.deepEqual([...closed], [], "host must remain open during the in-flight grace period");
  await until(() => closed.includes(0), 1500);
  assert.ok(performance.now() - start >= 900, "host closes after the grace period");
  hosts[0].gate.resolve();
  await stop;
  assert.ok(performance.now() - start < 1800);
});

test("M5a-R1-01 stale stop journal cannot block a different conversation", async t => {
  const { coordinator, larks, hosts, persisted, root } = await fixture(t, { hold: true });
  const tagged = { mentions: [mention(ids[0], "@_t")] };
  hosts[0].cancelFailure = true;
  await larks[0].emit(event(0, "retiring-turn", tagged));
  await until(() => hosts[0].sends.length === 1);
  const stop = event(0, "stop-retiring", { ...tagged, text: "@_t \u505c\u6b62" });
  stop.event.message.create_time = String(Date.now());
  await larks[0].emit(stop);
  await until(() => hosts[0].cancels === 1);
  const journal = join(root, "apps", apps[0], "pending-stops");
  assert.equal((await readdir(journal)).length, 1);
  const raw = wireEvent({ chat_id: "group" }, "im.chat.member.bot.deleted_v1");
  await larks[0].invoke({ ...raw, header: { ...raw.header, app_id: apps[0], event_id: "remove-retiring" } });
  await coordinator.setEnabled(apps[0], false);
  hosts[0].gate.resolve();
  await coordinator.setEnabled(apps[0], true);
  await larks[0].emit(event(0, "new-private", { type: "p2p", chatId: "private-0" }));
  await larks[1].emit(event(1, "app-stays-working", { type: "p2p", chatId: "private-1" }));
  hosts[1].gate.resolve();
  await until(() => replies(larks[1]).length === 1);
  await delay(800);
  const state = await persisted(0);
  const next = state.jobs.find(job => job.id === "new-private");
  console.log("stale-stop report", { journalFiles: (await readdir(journal)).length, nextDispatch: next?.dispatch,
    hostSends: hosts.map(host => host.sends.length), cancels: hosts[0].cancels });
  assert.equal(next?.dispatch, "sent", "reconciled old group intent must not permanently block private turns");
  assert.equal((await readdir(journal)).length, 1, "unknown old turn remains in the journal");
  hosts[0].stopReadFailure = false;
  await until(async () => (await readdir(journal)).length === 0, 5000);
  assert.equal(hosts[0].cancels, 1);
  assert.equal(replies(larks[0]).some(row => row.uuid.startsWith("retiring-turn:")), false);
  for (let i = 0; i < 2; i++) {
    await coordinator.setEnabled(apps[0], false);
    await coordinator.setEnabled(apps[0], true);
  }
  await larks[0].emit(event(0, "private-after-restarts", { type: "p2p", chatId: "private-0" }));
  await until(async () => (await persisted(0)).jobs.find(job => job.id === "private-after-restarts")?.reply?.state === "sent");
  assert.equal(hosts[0].cancels, 1);
});

test("M5a-R2-02 stale group intent does not block a stop of a new generation in the same chat", async t => {
  const { coordinator, larks, hosts, persisted, root } = await fixture(t, { hold: true });
  const tagged = { mentions: [mention(ids[0], "@_t")] };
  async function stop(id) {
    const raw = event(0, id, { ...tagged, text: "@_t \u505c\u6b62" });
    raw.event.message.create_time = String(Date.now());
    await larks[0].emit(raw);
  }
  hosts[0].cancelFailure = true;
  await larks[0].emit(event(0, "old-generation-turn", tagged));
  await until(() => hosts[0].sends.length === 1);
  await stop("old-generation-stop");
  await until(() => hosts[0].cancels === 1);
  const journal = join(root, "apps", apps[0], "pending-stops");
  assert.equal((await readdir(journal)).length, 1);
  for (const [kind, id] of [["im.chat.member.bot.deleted_v1","r1-del"],["im.chat.member.bot.added_v1","r1-add"]]) {
    const raw = wireEvent({ chat_id: "group" }, kind);
    await larks[0].invoke({ ...raw, header: { ...raw.header, app_id: apps[0], event_id: id } });
  }
  await coordinator.setEnabled(apps[0], false);
  const oldRecovery = Promise.withResolvers(), recovering = Promise.withResolvers();
  hosts[0].beforeStopSnapshot = () => {
    hosts[0].beforeStopSnapshot = undefined;
    recovering.resolve();
    return oldRecovery.promise;
  };
  try {
    await coordinator.setEnabled(apps[0], true);
    await recovering.promise;
    await larks[0].emit(event(0, "new-generation-turn", tagged));
    await until(() => hosts[0].sends.length === 2);
    hosts[0].cancelFailure = false;
    hosts[0].stopReadFailure = false;
    const beforeStop = await persisted(0);
    assert.notEqual(beforeStop.jobs[0].boundAt, beforeStop.jobs[1].boundAt);
    await stop("new-generation-stop");
    await until(() => stopNotices(larks[0]).some(row => row.uuid === "stop:new-generation-stop:0"));
    const nowState = await persisted(0);
    console.log("new generation stop", { cancels: hosts[0].cancels, jobs: nowState.jobs.map(({id,stoppedAt}) => [id, !!stoppedAt]),
      activeIsNew: hosts[0].activeTurn === hosts[0].sends[1].key });
    assert.equal(hosts[0].cancels, 2, "the stale same-chat journal must not block the first cancel for a new generation");
    assert.ok(nowState.jobs.find(job => job.id === "new-generation-turn").stoppedAt);
    assert.equal(hosts[0].activeTurn, null);
    assert.equal(nowState.jobs.find(job => job.id === "old-generation-turn").stoppedAt, undefined);
    assert.equal((await readdir(journal)).length, 1, "old recovery was still paused when the new turn stopped");
  } finally {
    oldRecovery.resolve();
  }
});

// Pause after writing the temporary file, immediately before the publisher can rename it.
function pauseTemporaryClose(t, matches) {
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const original = fsPromises.open;
  fsPromises.open = async (path, ...args) => {
    const handle = await original(path, ...args);
    if (typeof path === "string" && matches(path) && path.endsWith(".tmp")) {
      const close = handle.close;
      handle.close = async () => {
        await close.call(handle);
        entered.resolve();
        await gate.promise;
      };
    }
    return handle;
  };
  syncBuiltinESMExports();
  t.after(() => {
    gate.resolve();
    fsPromises.open = original;
    syncBuiltinESMExports();
  });
  return { entered: entered.promise, resume: gate.resolve };
}

test("M5a-R2-03a late journal publish leaves a false in-flight stop on restart", async t => {
  const { coordinator, larks, hosts, root, persisted } = await fixture(t, { hold: true });
  const privateChat = { type: "p2p", chatId: "private-0" };
  const journal = join(root, "apps", apps[0], "pending-stops");
  const publish = pauseTemporaryClose(t, path => dirname(path) === journal);
  const stop = async id => {
    const raw = event(0, id, { ...privateChat, text: "\u505c\u6b62" });
    raw.event.message.create_time = String(Date.now()); await larks[0].emit(raw);
  };
  await larks[0].emit(event(0, "journal-target", privateChat));
  await until(() => hosts[0].sends.length === 1);
  await stop("journal-pending");
  await publish.entered;
  await coordinator.setEnabled(apps[0], false);
  assert.deepEqual((await readdir(journal)).filter(name => name.endsWith(".json")), []);
  assert.equal(hosts[0].cancels, 0);
  publish.resume();
  await until(async () => (await readdir(journal)).every(name => !name.endsWith(".tmp")));
  assert.deepEqual(await readdir(journal), [], "the retired journal must never publish");
  await coordinator.setEnabled(apps[0], true);
  await larks[0].emit(event(0, "journal-next", privateChat));
  await stop("journal-stop-after-restart");
  await until(() => stopNotices(larks[0]).some(row => row.uuid === "stop:journal-stop-after-restart:0"));
  const target = (await persisted(0)).jobs.find(job => job.id === "journal-target");
  assert.equal(hosts[0].cancels,1,"a journal for an unissued cancellation must not block an authorized stop after restart");
  assert.ok(target.stoppedAt);
  assert.deepEqual(await readdir(journal), []);
});

test("M5a-R2-03c shutdown drops an already published stop intent before cancel was invoked", async t => {
  const { coordinator, larks, hosts, root, persisted } = await fixture(t, { hold: true });
  const host = hosts[0];
  const journal = join(root, "apps", apps[0], "pending-stops");
  const privateChat = { type: "p2p", chatId: "private-0" };
  const stop = async id => {
    const raw = event(0, id, { ...privateChat, text: "\u505c\u6b62" });
    raw.event.message.create_time = String(Date.now());
    await larks[0].emit(raw);
  };
  await larks[0].emit(event(0, "prepared-target", privateChat));
  await until(() => host.sends.length === 1);
  const refresh = Promise.withResolvers(), refreshing = Promise.withResolvers();
  let snapshots = 0;
  host.beforeStopSnapshot = async () => {
    if (++snapshots !== 2) return;
    refreshing.resolve();
    await refresh.promise;
  };
  try {
    await stop("prepared-stop");
    await refreshing.promise;
    assert.equal((await readdir(journal)).length, 1);
    await stop("same-generation-stop");
    await until(() => stopNotices(larks[0]).some(row => row.uuid === "stop:same-generation-stop:0"));
    assert.equal(snapshots, 2, "the same generation must not begin another stop");
    assert.equal(host.cancels, 0);
    await coordinator.setEnabled(apps[0], false);
  } finally {
    refresh.resolve();
  }
  await coordinator.setEnabled(apps[0], true);
  assert.deepEqual(await readdir(journal), []);
  await stop("prepared-retry");
  await until(() => stopNotices(larks[0]).some(row => row.uuid === "stop:prepared-retry:0"));
  assert.equal(host.cancels, 1);
  assert.ok((await persisted(0)).jobs.find(job => job.id === "prepared-target").stoppedAt);
});

async function emitPrivateFixtureFile(lark, id) {
  const raw = wireEvent({
    sender: { sender_type: "user", sender_id: { open_id: "owner0" } },
    message: {
      message_type: "file", message_id: id, chat_id: "media-dm", chat_type: "p2p",
      content: JSON.stringify({ file_key: "fictional-key", file_name: "fictional.txt" }),
      mentions: [mention(ids[0], "@_bot")], create_time: String(Date.now()),
    },
  });
  await lark.emit({ ...raw, header: { ...raw.header, app_id: apps[0] } });
}

test("M5a-R2-03b late inbound file publishes after state fence", async t => {
  const { coordinator, larks, hosts, root, persisted } = await fixture(t, { privateMedia: true, hold: true });
  const mediaDir = join(root, "apps", apps[0], "media");
  const publish = pauseTemporaryClose(t, path => path.startsWith(mediaDir));
  await emitPrivateFixtureFile(larks[0], "late-file");
  await publish.entered;
  await coordinator.setEnabled(apps[0], false);
  const [bindingDir] = await readdir(mediaDir);
  const directory = join(mediaDir, bindingDir);
  assert.deepEqual((await readdir(directory)).filter(name => name.endsWith(".txt")), []);
  publish.resume();
  await until(async () => (await readdir(directory)).every(name => !name.endsWith(".tmp")));
  const state = (await persisted(0)).jobs.find(job => job.id === "late-file");
  assert.deepEqual(await readdir(directory), [], "old inbound bytes must not publish after stop");
  assert.equal(state.media.stage, "queued");
  assert.equal(state.media.path, null);
  assert.deepEqual(hosts[0].uploads, []);
});

test("M5a-R2-03d shutdown removes saved bytes if their state reference never commits", async t => {
  const { coordinator, larks, hosts, root, persisted } = await fixture(t, { privateMedia: true, hold: true });
  const roleRoot = join(root, "apps", apps[0]);
  const mediaDir = join(roleRoot, "media");
  const entered = Promise.withResolvers(), publish = Promise.withResolvers();
  const original = fsPromises.rename;
  fsPromises.rename = async (from, to) => {
    if (to === join(roleRoot, "state.json")) {
      const state = JSON.parse(await readFile(from, "utf8"));
      if (state.jobs.some(job => job.id === "file-without-reference" && job.media?.stage === "saved")) {
        entered.resolve(from);
        await publish.promise;
      }
    }
    return original(from, to);
  };
  syncBuiltinESMExports();
  try {
    await emitPrivateFixtureFile(larks[0], "file-without-reference");
    const temporary = await entered.promise;
    const [bindingDir] = await readdir(mediaDir);
    const directory = join(mediaDir, bindingDir);
    assert.equal((await readdir(directory)).length, 1);
    await coordinator.setEnabled(apps[0], false);
    await until(async () => !(await readdir(roleRoot)).includes(basename(temporary)));
    publish.resolve();
    await until(async () => (await readdir(directory)).length === 0);
    const job = (await persisted(0)).jobs.find(row => row.id === "file-without-reference");
    assert.equal(job.media.path, null);
    assert.deepEqual(hosts[0].uploads, []);
  } finally {
    publish.resolve();
    fsPromises.rename = original;
    syncBuiltinESMExports();
  }
});

test("M5a-R2-01 old outbound upload completion can overwrite a new process ledger", async t => {
  const { coordinator, root, outboundPosts } = await fixture(t, { media: true, hold: true });
  const roleRoot = join(root, "apps", apps[0]);
  const ledger = join(roleRoot, "media", "outbound.json");
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  t.after(() => gate.resolve());
  const patch = t.mock.method(FeishuChannel.prototype, "uploadMedia", async () => {
    entered.resolve();
    await gate.promise;
    return { kind: "uploaded", key: "fictional-late-upload" };
  });
  await until(() => coordinator.mediaToolsFor("agent0").length === 1);
  const tool = coordinator.mediaToolsFor("agent0")[0];
  await writeFile(join(root,"late-outbound.txt"),"fictional late file");
  const oldCall = tool.execute(tool.input.parse({requestId:"12345678-9abc-4def-8abc-123456789abc",relativePath:"late-outbound.txt"}),
    {agent:{id:"agent0"},signal:new AbortController().signal});
  await entered.promise;
  await coordinator.setEnabled(apps[0], false);
  const writer = `
    import {claimBotLease} from "./server/bots/coordinator.ts";
    import {MediaRequestStore} from "./server/store/media-files.ts";
    const lease = await claimBotLease("app:" + ${JSON.stringify(apps[0])});
    const store = new MediaRequestStore({root:${JSON.stringify(roleRoot)}});
    const scope = {appId:${JSON.stringify(apps[0])},agentId:"agent0",chatId:"group",boundAt:${JSON.stringify(now)},operation:"send_file",requestId:"32345678-9abc-4def-8abc-123456789abc"};
    await store.admit(scope, "b".repeat(64)); console.log("READY");
    process.stdin.resume(); await new Promise(resolve=>process.stdin.once("end",resolve)); await lease();
  `;
  const child = spawn(process.execPath,["--input-type=module","-e",writer],{stdio:["pipe","pipe","pipe"]});
  try {
    const began = await Promise.race([once(child.stdout,"data").then(([data])=>String(data)),once(child,"exit").then(([code])=>"EXIT "+code)]);
    assert.match(began,/READY/);
    const before = JSON.parse(await readFile(ledger, "utf8")).records;
    assert.equal(before.length, 2);
    gate.resolve();
    const result = await oldCall;
    const records = JSON.parse(await readFile(ledger,"utf8")).records;
    console.log("late outbound", { postCalls:outboundPosts[0].length, finalStatus:result.structuredContent.status, records:records.map(r=>[r.scope.requestId,r.state.status]) });
    assert.deepEqual(records, before, "retired media tool must preserve both original and successor records");
    assert.equal(result.structuredContent.code, "STOPPED");
    assert.equal(outboundPosts[0].length, 0);
  } finally {
    gate.resolve();
    patch.mock.restore();
    child.stdin.end();
    if (child.exitCode === null) await once(child, "exit");
  }
});

for (const grants of [true, "both"]) test(`M5a-media-01 pending group file with ${grants === "both" ? "two" : "one"} grants is isolated`, async t => {
  const { larks, hosts, persisted, resourceReads } = await fixture(t, { media: grants, hold: true });
  const deniedBefore = await persisted(1);
  const make = (i, id, type = "group", chatId = "group") => {
    const raw = wireEvent({sender:{sender_type:"user",sender_id:{open_id:"owner"+i}}, message:{message_type:"file",message_id:id,chat_id:chatId,chat_type:type,content:JSON.stringify({file_key:"fictional-key",file_name:"fictional.txt"}),mentions:[],create_time:String(Date.now())}});
    return {...raw,header:{...raw.header,app_id:apps[i]}};
  };
  for (const i of [0,1]) {
    await larks[i].emit(event(i,"unmentioned-text",{text:"plain text"}));
    await larks[i].emit(make(i,"private-file","p2p","private-"+i));
    await larks[i].emit(make(i,"bare-file"));
  }
  assert.deepEqual(resourceReads.map(rows => rows.length), [0, 0]);
  assert.deepEqual((await persisted(0)).jobs, []);
  assert.deepEqual(await persisted(1), deniedBefore, "bare group file makes no state change");
  for (const i of (grants === "both" ? [0, 1] : [0])) {
    await larks[i].emit(event(i, "use-file", { mentions: [mention(ids[i], "@_bot")] }));
  }
  await until(()=>hosts[0].uploads.length===1);
  if (grants === "both") await until(()=>hosts[1].uploads.length===1);
  assert.deepEqual((await persisted(0)).jobs.map(j=>j.id),["use-file"]);
  assert.deepEqual((await persisted(1)).jobs.map(j=>j.id),grants === "both" ? ["use-file"] : []);
  if (grants !== "both") assert.deepEqual(await persisted(1), deniedBefore, "denied media makes no state change");
  assert.deepEqual(resourceReads.map(rows=>rows.map(row=>row.path.message_id)),grants === "both" ? [["bare-file"],["bare-file"]] : [["bare-file"],[]]);
  assert.deepEqual(hosts.map(h=>h.uploads.length),grants === "both" ? [1,1] : [1,0]);
});

test("M5a-media-02 bare media from non-owner or an unbound group has no effects", async t => {
  const { larks, hosts, persisted, resourceReads } = await fixture(t, { media: true, hold: true });
  const before = await persisted(0);
  for (const [id, sender, chat] of [["other-owner","stranger","group"],["unbound","owner0","unbound-group"]]) {
    const raw = wireEvent({sender:{sender_type:"user",sender_id:{open_id:sender}}, message:{message_type:"file",message_id:id,chat_id:chat,chat_type:"group",content:JSON.stringify({file_key:"fictional-key",file_name:"fictional.txt"}),mentions:[],create_time:String(Date.now())}});
    await larks[0].emit({...raw,header:{...raw.header,app_id:apps[0]}});
  }
  assert.deepEqual(await persisted(0),before);
  assert.deepEqual(resourceReads[0],[]); assert.deepEqual(hosts[0].uploads,[]);
});

test('C4-08 协调器本机停用真实目标连接并保留另一连接', async t => {
  const { coordinator, larks } = await fixture(t);
  const management = await coordinator.management();
  const rows = await management.listLocal();
  const row = rows.find(item => item.appId === apps[0]);
  assert.equal(row.status, 'online');
  await assert.rejects(management.disableLocal(apps[0], 'outdated', row.inFlightGeneration));
  await management.disableLocal(apps[0], row.generation, row.inFlightGeneration);
  assert.equal(coordinator.status(apps[0]).connection, 'stopped');
  assert.equal(coordinator.status(apps[1]).connection, 'ready');
  assert.equal(larks[0].closed, 1);
  assert.equal((await management.listLocal()).find(item => item.appId === apps[0]).status, 'disabled');
});

test('C4-10 本机停用先取消角色任务，再关闭目标连接', async t => {
  const { coordinator, larks, hosts, persisted } = await fixture(t, { hold: true });
  await larks[0].emit(event(0, 'work', { type: 'p2p', chatId: 'private-t' }));
  await until(() => hosts[0].sends.length === 1);
  const management = await coordinator.management();
  const row = (await management.listLocal()).find(item => item.appId === apps[0]);
  assert.equal(row.inFlightCount, 1);
  await management.disableLocal(apps[0], row.generation, row.inFlightGeneration);
  assert.equal(hosts[0].cancelled, true);
  assert.equal(coordinator.status(apps[0]).connection, 'stopped');
  assert.equal(coordinator.status(apps[1]).connection, 'ready');
  assert.equal((await persisted(0)).jobs[0].turnEnded, 'canceled');
});

test('C4-13 停用隔离时回复已发出，保留回执并要求重新确认', async t => {
  const { coordinator, larks, persisted } = await fixture(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  larks[0].onSend = async ({ uuid }) => {
    if (uuid !== "receipt-race:0") return;
    entered.resolve();
    await release.promise;
  };
  await larks[0].emit(event(0, 'receipt-race', { type:'p2p', chatId:'private-t' }));
  await entered.promise;
  const management = await coordinator.management();
  const before = (await management.listLocal()).find(item => item.appId === apps[0]);
  assert.equal(before.inFlightCount, 1);
  const disabling = management.disableLocal(apps[0], before.generation, before.inFlightGeneration);
  await delay(30); release.resolve();
  await assert.rejects(disabling, /new confirmation/);
  assert.equal((await persisted(0)).jobs[0].reply.state, 'sent');
  const fresh = (await management.listLocal()).find(item => item.appId === apps[0]);
  assert.equal(fresh.inFlightCount, 0);
  await management.disableLocal(apps[0], fresh.generation, fresh.inFlightGeneration);
  assert.equal(coordinator.status(apps[0]).connection, 'stopped');
});

test('C4-15 停用隔离期新消息不被静默确认或入队', async t => {
  const {coordinator,larks,hosts,persisted} = await fixture(t,{hold:true});
  hosts[0].cancelStarted=Promise.withResolvers(); hosts[0].cancelGate=Promise.withResolvers();
  t.after(()=>hosts[0].cancelGate.resolve());
  await larks[0].emit(event(0,'first',{type:'p2p',chatId:'private-t'}));
  await until(()=>hosts[0].sends.length===1);
  const management=await coordinator.management(); const row=(await management.listLocal()).find(item=>item.appId===apps[0]);
  const stopping=management.disableLocal(apps[0],row.generation,row.inFlightGeneration);
  await hosts[0].cancelStarted.promise;
  let settled=false; const delivery=larks[0].emit(event(0,'during',{type:'p2p',chatId:'private-t'})).then(result=>{settled=true;return result;});
  await delay(50); assert.equal(settled,false); assert.equal((await persisted(0)).jobs.some(job=>job.id==='during'),false);
  hosts[0].cancelGate.resolve(); await stopping;
  assert.equal((await delivery).acked,false);
  assert.equal((await persisted(0)).jobs.some(job=>job.id==='during'),false);
});

for (const boundary of ["publication", "prepared intent"]) {
  test("集成ABC management stop shutdown fences " + boundary, { timeout: 7000 }, async t => {
    const { coordinator, hosts, larks, root } = await fixture(t, { hold: true });
    const journal = join(root, "apps", apps[0], "pending-stops");
    await larks[0].emit(event(0, "managed-target", { type: "p2p", chatId: "private-t" }));
    await until(() => hosts[0].sends.length === 1);
    let gate;
    if (boundary === "publication") {
      gate = pauseTemporaryClose(t, path => dirname(path) === journal);
    } else {
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      let reads = 0;
      hosts[0].beforeStopSnapshot = async () => {
        if (++reads !== 2) return;
        entered.resolve();
        await release.promise;
      };
      gate = { entered: entered.promise, resume: release.resolve };
    }
    const management = await coordinator.management();
    const row = (await management.listLocal()).find(item => item.appId === apps[0]);
    const disabling = management.disableLocal(apps[0], row.generation, row.inFlightGeneration);
    const rejected = assert.rejects(disabling, /stopChanged|STOPPED/);
    try {
      await Promise.race([gate.entered, disabling]);
      await coordinator.dispose();
      assert.equal(hosts[0].cancels, 0);
    } finally {
      gate.resume();
    }
    await rejected;
    assert.deepEqual(await readdir(journal), [], "retirement must leave no journal for an unissued cancellation");
    assert.equal(hosts[0].cancels, 0);
  });
}

test("集成ABC management stop cannot duplicate an issued role cancellation", { timeout: 7000 }, async t => {
  const { coordinator, hosts, larks, persisted } = await fixture(t, { hold: true });
  const host = hosts[0];
  const privateChat = { type: "p2p", chatId: "private-t" };
  host.cancelStarted = Promise.withResolvers();
  host.cancelGate = Promise.withResolvers();
  const overlap = Promise.withResolvers();
  let calls = 0;
  host.onCancel = () => { if (++calls === 2) overlap.resolve(); };
  try {
    await larks[0].emit(event(0, "shared-target", privateChat));
    await until(() => host.sends.length === 1);
    const raw = event(0, "role-stop", { ...privateChat, text: "\u505c\u6b62" });
    raw.event.message.create_time = String(Date.now());
    await larks[0].emit(raw);
    await host.cancelStarted.promise;

    const management = await coordinator.management();
    const row = (await management.listLocal()).find(item => item.appId === apps[0]);
    const disabling = management.disableLocal(apps[0], row.generation, row.inFlightGeneration);
    const outcome = disabling.then(() => null, error => error);
    await Promise.race([overlap.promise, outcome]);
    host.cancelGate.resolve();
    await outcome;
    assert.equal(calls, 1, "management must not issue a second cancel for the same turn");
    assert.match((await outcome)?.message ?? "", /requires reconciliation/);
    await until(async () => (await persisted(0)).jobs[0].stoppedAt);
    assert.equal(coordinator.status(apps[0]).connection, "ready");
  } finally {
    host.cancelGate.resolve();
  }
});

test("M5b-R1-04 simultaneous commands enter the card handler once", async t => {
  const { root, larks, persisted } = await fixture(t, { media: "both", g4: "interactive" });
  const directory = join(root, "apps", apps[0], "events");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "r1-concurrent.json"), JSON.stringify({
    producerId: "scheduler", eventId: "r1-concurrent", type: "card-data", version: 1,
    expiresAt: new Date(Date.now() + 3600000).toISOString(), destinationAlias: "card-sync",
    payload: roadmapEvent(1).payload,
  }));
  await until(async () => (await persisted(0)).gCardData?.length === 1, 9000);
  const monotonic = performance.now.bind(performance);
  let offset = 0;
  t.mock.method(performance, "now", () => monotonic() + offset);
  const push = larks[0].sent.push.bind(larks[0].sent);
  larks[0].sent.push = (...items) => { const count = push(...items); offset += 60000; return count; };
  const command = event(0, "r1-concurrent-command", {
    mentions: [mention(ids[0], "@_t")], text: "@_t roadmap-detail",
  });
  await Promise.all([larks[0].emit(command), larks[0].emit(command)]);
  const deadline = Date.now() + 5000;
  while (larks[0].sent.length < 1 && Date.now() < deadline) await delay(10);
  await delay(300);
  assert.equal(larks[0].sent.length, 1, "the second transaction must not open another detail card");
});

test("M5b-R1-03 missing pin permission is visible only for the affected role", async t => {
  const { root, coordinator, larks, persisted } = await fixture(t, { media: "both", g4: "both", pinFailure: true });
  for (const appId of apps) {
    const directory = join(root, "apps", appId, "events");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "r1-status.json"), JSON.stringify({
      producerId: "scheduler", eventId: "r1-status", type: "card-data", version: 1,
      expiresAt: new Date(Date.now() + 3600000).toISOString(), destinationAlias: "card-sync",
      payload: roadmapEvent(1).payload,
    }));
  }
  await until(async () => (await persisted(0)).gCardData?.length === 1 && (await persisted(1)).gCardData?.length === 1, 9000);
  for (const i of [0, 1]) await larks[i].emit(event(i, `r1-status-${i}`, { mentions: [mention(ids[i], "@_t")], text: "@_t roadmap" }));
  await until(async () => { const pin = (await persisted(0)).gCardInstances?.[0]?.pin; return pin !== undefined && pin !== "none"; }, 5000);
  await until(async () => (await persisted(1)).gCardInstances?.[0]?.pin === "pinned", 5000);
  assert.equal(coordinator.f6For(apps[0]).get().pinNeedsConfiguration, true);
  assert.equal(coordinator.f6For(apps[1]).get().pinNeedsConfiguration, false);
  assert.equal((await persisted(0)).gCardInstances[0].notice ?? null, null, "role must not record the compatibility warning");
  assert.equal((await persisted(1)).gCardInstances[0].notice ?? null, null, "the other role must not record a warning");
  assert.deepEqual(larks.map(lark => lark.sent.length), [1, 1]);
});

for (const policy of ["blocked", "verification-only"]) {
  test(`集成2-01 ${policy} startup leaves F6 and G6 recovery records untouched`, async t => {
    const { coordinator, larks, persisted, root } = await fixture(t, {
      f6: "recover", oldNotice: true, media: "both", g6: "both", importPolicy: () => policy,
    });
    assert.equal(coordinator.status(apps[1]).connection, "ready");
    const notices = await readFile(join(root, "apps", apps[1], "notices.json"), "utf8");
    assert.deepEqual({
      operation: (await persisted(1)).groupCreations[0].state,
      notices: JSON.parse(notices),
      calls: [larks[1].createdChats.length, larks[1].memberLookups.length, larks[1].sent.length],
    }, {
      operation: "creating",
      notices: JSON.parse(await readFile(new URL("../fixtures/m5b-g6-bc29dea-notices.json", import.meta.url), "utf8")),
      calls: [0, 0, 0],
    });
  });
}

test("集成2-02 blocked and verification-only prevent role F6, F7/G4 actions and G6 notifications", async t => {
  let policy = "active";
  let verificationEvent;
  const monotonic = performance.now.bind(performance);
  let offset = 0;
  t.mock.method(performance, "now", () => monotonic() + offset);
  const { coordinator, root, larks: [lark], hosts: [host], persisted } = await fixture(t, {
    f6: true, f7: true, g4: "interactive", g6: true, media: "both",
    importPolicy: () => policy, importVerificationEvent: () => verificationEvent,
  });
  const f6 = coordinator.f6For(apps[0]);
  const challenge = await f6.startIdentity();
  const f7 = coordinator.f7ToolsFor("agent0")[0];
  const notice = coordinator.noticeToolsFor("agent0")[0];
  assert.ok(f7 && notice);
  const context = { agent: { id: "agent0", background: false }, signal: new AbortController().signal };
  const cardInput = { cardId: "shared.card", requestId: "10000000-0000-4000-8000-000000000101",
    sections: [{ key: "summary", items: ["fixture"] }] };
  const noticeInput = { requestId: "10000000-0000-4000-8000-000000000102", text: "fixture notice" };
  const directory = join(root, "apps", apps[0], "events");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "roadmap.json"), JSON.stringify({
    producerId: "scheduler", eventId: "role-policy-roadmap", type: "card-data", version: 1,
    expiresAt: new Date(Date.now() + 3600000).toISOString(), destinationAlias: "card-sync", payload: roadmapEvent(1).payload,
  }));
  await until(async () => (await persisted(0)).gCardData?.length === 1, 9000);
  await lark.emit(event(0, "open-policy-card", { mentions: [mention(ids[0], "@_t")], text: "@_t roadmap" }));
  await until(async () => (await persisted(0)).gCardInstances?.[0]?.pin === "pinned", 5000);
  const action = wireCardAction(buttonValue(lark.sent[0].card), { openId: "owner0", chatId: "group", messageId: "out-1" });
  const stateBefore = await persisted(0);
  const noticePath = join(root, "apps", apps[0], "notices.json");
  const noticeBefore = await readFile(noticePath, "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  offset += 60000;
  for (const denied of ["blocked", "verification-only"]) {
    policy = denied;
    await lark.invoke(event(0, denied, { type: "p2p", text: challenge.codeText }));
    await lark.invokeMembership("im.chat.member.bot.deleted_v1", denied, "group");
    assert.deepEqual(await lark.invoke(action), {});
    assert.equal((await f7.execute(cardInput, context)).structuredContent.ok, false);
    assert.equal((await notice.execute(noticeInput, context)).structuredContent.status, "rejected");
    assert.deepEqual(coordinator.f7ToolsFor("agent0"), []);
    assert.deepEqual(coordinator.noticeToolsFor("agent0"), []);
    assert.deepEqual(await persisted(0), stateBefore);
    assert.equal(lark.sent.length, 1);
    assert.deepEqual(host.sends, []);
    await assert.rejects(f6.startIdentity(), { code: "STOPPED" });
  }
  if (noticeBefore === null) await assert.rejects(readFile(noticePath), { code: "ENOENT" });
  else assert.equal(await readFile(noticePath, "utf8"), noticeBefore);

  policy = "active";
  verificationEvent = "import-proof";
  await lark.invoke(event(0, verificationEvent, { type: "p2p", text: challenge.codeText }));
  assert.deepEqual(await persisted(0), stateBefore);
  await lark.invoke(event(0, "consume-f6", { type: "p2p", text: challenge.codeText }));
  assert.equal((await persisted(0)).feishuIdentityChallenge, null);
  assert.equal((await lark.invoke(action)).toast?.type, "info");
  await until(async () => (await persisted(0)).gCardActions?.[0]?.state === "sent", 5000);
  offset += 60000;
  assert.deepEqual((await f7.execute(cardInput, context)).structuredContent, { ok: true });
  offset += 60000;
  assert.equal((await notice.execute(noticeInput, context)).structuredContent.status, "queued");
  await until(async () => JSON.parse(await readFile(noticePath, "utf8")).requests[0]?.result === "confirmed");
  assert.deepEqual(lark.sent.map(message => message.chatId), ["group", "group", "group", "group"]);
});

test("集成2-03 import policy is checked again before publishing a consumed F6 challenge", async t => {
  let policy = "active";
  const { coordinator, larks: [lark], persisted, root } = await fixture(t, {
    f6: true, importPolicy: () => policy,
  });
  const challenge = await coordinator.f6For(apps[0]).startIdentity();
  const stateBefore = await persisted(0);
  const destination = join(root, "apps", apps[0], "state.json");
  const { entered, resume } = pauseTemporaryClose(t, path => path.startsWith(destination + "."));
  const delivery = lark.emit(event(0, "late-f6", { type: "p2p", text: challenge.codeText }));
  await entered;
  policy = "blocked";
  resume();
  assert.deepEqual(await delivery, { acked: false });
  assert.deepEqual(await persisted(0), stateBefore);
});

test("X2-03 pending group image is read after the owner mentions the app, subject to its explicit grant", async t => {
  const { larks, persisted, resourceReads } = await fixture(t, { media: true, hold: true });
  const image = (i, id, sender, chat) => {
    const raw = wireEvent({sender:{sender_type:"user",sender_id:{open_id:sender}},message:{message_type:"image",message_id:id,chat_id:chat,chat_type:"group",content:JSON.stringify({image_key:"fictional-image-key"}),mentions:[],create_time:String(Date.now())}});
    return {...raw,header:{...raw.header,app_id:apps[i]}};
  };
  await larks[0].emit(image(0,"other-image","stranger","group"));
  await larks[0].emit(image(0,"unbound-image","owner0","other-group"));
  await larks[1].emit(image(1,"ungranted-image","owner1","group"));
  assert.deepEqual(resourceReads.map(x=>x.length),[0,0]);
  assert.deepEqual((await persisted(0)).jobs.map(j=>j.id),[]);
  assert.deepEqual((await persisted(1)).jobs.map(j=>j.id),[]);
  await larks[0].emit(image(0,"owner-image","owner0","group"));
  assert.deepEqual(resourceReads.map(x=>x.length),[0,0]);
  await larks[0].emit(event(0, "use-image", { mentions: [mention(ids[0], "@_bot")] }));
  await until(()=>resourceReads[0].length===1);
  assert.equal(resourceReads[0][0].path.message_id,"owner-image");
  assert.deepEqual((await persisted(0)).jobs.map(j=>j.id),["use-image"]);
  assert.deepEqual(resourceReads[1],[]);
});
