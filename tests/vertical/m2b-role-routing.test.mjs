import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createBotCoordinator } from "../../server/bots/coordinator.ts";
import { createRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { FakeLark, wireEvent, wireCardAction } from "../fakes/fake-lark.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";

const apps = ["cli_0000000000000111", "cli_0000000000000222"];
const now = "2026-01-01T00:00:00.000Z";
const ids = ["ou_t", "ou_t2"];
const statusCards = lark => lark.sent.filter(card => card.uuid.startsWith("st:"));
const replies = lark => lark.sent.filter(card => !card.uuid.startsWith("st:"));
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

async function until(condition) {
  const deadline = performance.now() + 3500;
  while (performance.now() < deadline) {
    if (await condition()) return;
    await delay(10);
  }
  assert.fail("expected observable effect");
}

async function fixture(t, { compatibility = false, missingBot = false, hold = false, media = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "m2b-"));
  const larks = apps.map((_, n) => {
    const fake = new FakeLark();
    fake.botInfo = { code: 0, bot: missingBot && n === 0 ? {} : { open_id: ids[n] } };
    return fake;
  });
  const clientApps = apps.map(() => []);
  const resourceReads = apps.map(() => []);
  const hosts = apps.map(() => ({
    sends: [], gate: Promise.withResolvers(), dropReceipt: false, reconciled: [], permissionMode: false, responds: [], activeTurn: null, cancels: 0, cancelFailure: false, stopReadFailure: false, uploads: [], unknownReceipt: false,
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
        if (media) state.bindings.push({ chatId: "group", ownerOpenId: "owner" + n, agentId: "agent" + n, boundAt: now });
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
    mediaCapabilitiesForApp: async id => ({ load: async () => {}, snapshot: () => ({ status: "disabled" }), approve: (binding, appId, capability) => media && id === apps[0] && appId === id && capability === "receive_media" && binding.chatId === "group" && binding.boundAt === now ? {} : null }),
    feishuForApp: async id => {
      const n = apps.indexOf(id), deps = larks[n].deps;
      return { ...deps, createClient: (credentials, ...args) => {
        clientApps[n].push(credentials.appId);
        const client = deps.createClient(credentials, ...args);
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
        snapshot: async () => ({ archived: false, busy: false }),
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
        stopSnapshot: async () => { if (host.stopReadFailure) throw new Error("snapshot unavailable"); return { archived: false, busy: host.activeTurn !== null, activeTurnId: host.activeTurn }; },
        turnOf: async (_agent, _cursor, key) => host.sends.some(send => send.key === key) ? key : null,
        cancelAgent: async () => { host.cancels++; host.activeTurn = null; if (host.cancelFailure) { host.stopReadFailure = true; throw new Error("lost receipt"); } },
        permissions: async () => host.permissionMode ? [{ requestId: "permission-1", kind: "tool", name: "tool", title: "Test", description: null, detail: null, planText: null, actions: [], questions: [] }] : [],
        respondPermission: async (agent, requestId, reply) => { host.responds.push({ agent, requestId, reply }); host.permissionMode = false; return { kind: "resolved" }; },
        finalReply: async (_agent, _after, key, _timeout, signal) => {
          if (host.permissionMode) return { kind: "attention", reason: "permission" };
          if (hold) await Promise.race([host.gate.promise, new Promise(resolve =>
            signal.addEventListener("abort", resolve, { once: true }))]);
          return { kind: "reply", text: "reply:" + key };
        },
      } };
    },
  }, createRuntime);
  await coordinator.start();
  const persisted = async n => JSON.parse(await readFile(join(root, "apps", apps[n], "state.json"), "utf8"));
  return { coordinator, larks, hosts, compatSends, persisted, clientApps, root, resourceReads };
}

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


test("M5a-07 media requires an app-scoped group binding and capability", async t => {
  const { larks, hosts, resourceReads } = await fixture(t, { media: true, hold: true });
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
  assert.equal((await persisted(0)).jobs[0].reply.text, "Attachment delivery is unconfirmed. Check the agent before sending again.");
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
