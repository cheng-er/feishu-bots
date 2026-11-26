import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createBotCoordinator } from "../../server/bots/coordinator.ts";
import { createRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";

const apps = ["cli_0000000000000111", "cli_0000000000000222"];
const now = "2026-01-01T00:00:00.000Z";
const ids = ["ou_t", "ou_t2"];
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

async function until(condition) {
  const deadline = performance.now() + 3500;
  while (performance.now() < deadline) {
    if (await condition()) return;
    await delay(10);
  }
  assert.fail("expected observable effect");
}

async function fixture(t, { compatibility = false, missingBot = false, hold = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "m2b-"));
  const larks = apps.map((_, n) => {
    const fake = new FakeLark();
    fake.botInfo = { code: 0, bot: missingBot && n === 0 ? {} : { open_id: ids[n] } };
    return fake;
  });
  const hosts = apps.map(() => ({
    sends: [], gate: Promise.withResolvers(), dropReceipt: false, reconciled: [],
    connected: () => true, async close() {},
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
      });
      rows[appId] = { appId, name: "Role " + n, description: "", enabled: true, origin: "import",
        managedBy: { appId: "cli_0000000000000333", openId: "manager" },
        target: { agentId: "agent" + n, ownerOpenId: "owner" + n, boundAt: now, cwd: root } };
    }
    await store.close();
  }
  await writeFile(join(root, "bots.v2.json"), JSON.stringify({ version: 2,
    legacy: compatibility ? { layout: "root" } : null, apps: rows }));
  coordinator = createBotCoordinator({
    root, home: root, feishu: larks[0].deps, connect: async () => compat,
    feishuForApp: async id => larks[apps.indexOf(id)].deps,
    connectRole: async (_home, { clientId }) => {
      const host = hosts[apps.indexOf(clientId.slice("feishu-bots:".length))];
      return { ...host, agent: {
        receiptsSupported: async () => true,
        stopSnapshot: async () => ({ archived: false, busy: !host.cancelled, activeTurnId: host.cancelled ? null : 'turn' }),
        turnOf: async (_agent, _cursor, key) => host.sends.some(send => send.key === key) ? 'turn' : null,
        cancelAgent: async () => { host.cancelStarted?.resolve(); if (host.cancelGate) await host.cancelGate.promise; host.cancelled = true; },
        snapshot: async () => ({ archived: false, busy: false }),
        tail: async () => ({ epoch: "epoch", seq: host.sends.length }),
        submitted: async (_agent, _cursor, key) => {
          host.reconciled.push(key);
          return host.sends.some(send => send.key === key) ? "found" : "absent";
        },
        send: async (agent, text, key, _signal, _attachments, behavior) => {
          host.sends.push({ agent, text, key, behavior });
          return host.dropReceipt ? "uncertain" : "accepted";
        },
        finalReply: async (_agent, _after, key, _timeout, signal) => {
          if (hold) await Promise.race([host.gate.promise, new Promise(resolve =>
            signal.addEventListener("abort", resolve, { once: true }))]);
          return { kind: "reply", text: "reply:" + key };
        },
      } };
    },
  }, createRuntime);
  await coordinator.start();
  const persisted = async n => JSON.parse(await readFile(join(root, "apps", apps[n], "state.json"), "utf8"));
  return { coordinator, larks, hosts, compatSends, persisted };
}

test("M2b-01 group mention requires this bot ID and its authorized user", async t => {
  const { larks, hosts, persisted } = await fixture(t);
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
  await until(() => larks[0].sent.length === 2 && larks[1].sent.length === 1);
  assert.deepEqual(hosts.map(host => host.sends.length), [2, 1]);
  assert.ok(hosts[0].sends.every(send => !send.text.includes("@_t")));
  assert.deepEqual(larks.map(lark => lark.sent.map(reply => reply.chatId)), [["group", "group"], ["group"]]);
  const replyUuids = larks.map(lark => lark.sent.map(reply => reply.uuid)
    .filter(uuid => uuid === "single:0" || uuid === "double:0"));
  assert.deepEqual(replyUuids, [["single:0", "double:0"], ["double:0"]]);
  const jobs = await Promise.all([0, 1].map(async i => (await persisted(i)).jobs.map(({ id, ownerOpenId }) => [id, ownerOpenId])));
  assert.deepEqual(jobs, [[["single", "owner0"], ["double", "owner0"]], [["double", "owner1"]]]);
});

test("M2b-02 unknown bot ID closes the group route but keeps private chat", async t => {
  const { larks, hosts } = await fixture(t, { missingBot: true });
  await larks[0].emit(event(0, "group", { mentions: [mention(ids[0], "@_t")] }));
  await larks[0].emit(event(0, "private", { type: "p2p", chatId: "private" }));
  await until(() => larks[0].sent.length === 1);
  assert.equal(hosts[0].sends.length, 1);
  assert.equal(larks[0].sent[0].chatId, "private");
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
  hosts[0].gate.resolve();
  hosts[1].gate.resolve();
  await until(() => larks[0].sent.length === 2 && larks[1].sent.length === 1);
  await until(async () => (await persisted(0)).jobs.every(job => job.reply?.state === "sent"));
  const jobs = (await persisted(0)).jobs;
  assert.deepEqual(jobs.map(job => [job.id, job.requestKey, job.dispatch, job.reply.state]),
    hosts[0].sends.map((send, i) => [i === 0 ? "same-id" : "next", send.key, "sent", "sent"]));
  assert.ok(hosts[0].reconciled.includes(jobs[0].requestKey));
  assert.ok(hosts.every(host => host.sends.every(send => send.behavior === "queue")));
  assert.deepEqual(larks[0].sent.map(reply => reply.chatId), ["private-t", "group"]);
  await coordinator.setEnabled(apps[0], false);
  await larks[1].emit(event(1, "after-stop", { type: "p2p", chatId: "private-t2" }));
  await until(() => larks[1].sent.length === 2);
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
  await membership("im.chat.member.bot.deleted_v1", "remove");
  await larks[0].emit(event(0, "inactive", tagged));
  await membership("im.chat.member.bot.added_v1", "rejoin");
  await larks[0].emit(event(0, "new-group", tagged));
  hosts[0].gate.resolve();
  await until(() => larks[0].sent.length === 1);
  assert.equal(hosts[0].sends.length, 2);
  assert.equal(larks[0].sent[0].uuid, "new-group:0");
});

test("M2b-06 re-enable reconciles the recorded send before accepting more work", async t => {
  const { coordinator, larks, hosts, persisted } = await fixture(t);
  hosts[0].dropReceipt = true;
  const message = event(0, "resume-id", { type: "p2p", chatId: "original" });
  await larks[0].emit(message);
  await until(() => hosts[0].sends.length === 1);
  await coordinator.setEnabled(apps[0], false);
  const before = (await persisted(0)).jobs[0];
  assert.equal(before.dispatch, "sending");
  assert.equal(before.requestKey, hosts[0].sends[0].key);
  await coordinator.setEnabled(apps[0], true);
  await larks[0].emit(message);
  await until(() => larks[0].sent.length === 1);
  assert.equal(hosts[0].sends.length, 1);
  assert.deepEqual(hosts[0].reconciled, [before.requestKey]);
  assert.equal((await persisted(0)).jobs[0].dispatch, "sent");
  assert.equal(larks[0].sent[0].chatId, "original");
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
  larks[0].onSend = async () => { entered.resolve(); await release.promise; };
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
