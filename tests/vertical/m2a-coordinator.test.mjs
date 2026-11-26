import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout } from "node:timers/promises";
import test from "node:test";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { createRuntime } from "../../server/runtime.ts";
import { FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { legacyAgents } from "../../server/store/bot-catalog.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeClock } from "../fakes/fake-clock.ts";

const tId = "cli_0000000000000001";
const t2Id = "cli_0000000000000002";
const apps = [tId, t2Id];

async function coordinatorModule() {
  const filename = "../../server/bots/coordinator.ts";
  const mod = await import(filename).catch(error => {
    if (error.code !== "ERR_MODULE_NOT_FOUND" || !error.message.includes("coordinator.ts")) throw error;
    return {};
  });
  assert.equal(typeof mod.createBotCoordinator, "function", "production bot coordinator is available");
  return mod;
}

async function fixture(t, verify = async () => {}) {
  const { createBotCoordinator } = await coordinatorModule();
  const root = await mkdtemp(join(tmpdir(), "m2a-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const rows = {};
  for (const [i, appId] of apps.entries()) {
    const store = assembleStorage(root, appId);
    await store.secrets.write({ appId, appSecret: "fixture-secret" });
    await store.close();
    rows[appId] = { appId, name: "Fixture " + i, description: "", origin: "import",
      managedBy: { appId: "cli_0000000000000003", openId: "manager" }, target: null, enabled: true };
  }
  await writeFile(join(root, "bots.v2.json"), JSON.stringify({ version: 2, legacy: null, apps: rows }));
  const feishu = new Map(apps.map(id => [id, new FakeLark()]));
  const host = new Map();
  const coordinator = createBotCoordinator({
    root, home: root,
    claimApplication: async () => async () => {},
    feishuForApp: async id => feishu.get(id).deps,
    connectRole: async (_home, { clientId }) => {
      const client = { clientId, connected: () => host.get(clientId) === client,
        async close() { host.delete(clientId); } };
      host.set(clientId, client);
      return client;
    },
    onVerification: verify,
  }, createRuntime);
  t.after(() => coordinator.dispose());
  await coordinator.start();
  return { coordinator, feishu, host, root };
}

test("M2a-01 one app reconnects and stops independently; bad credentials await repair", async t => {
  const received = [];
  const { coordinator, feishu } = await fixture(t, async (id, message) => received.push([id, message.messageId]));
  const one = feishu.get(tId);
  const two = feishu.get(t2Id);
  assert.equal(coordinator.status(tId).connection, "ready");
  assert.equal(coordinator.status(t2Id).connection, "ready");
  const old = one.sockets[0];
  const event = (chatType, appId = tId) => {
    const envelope = wireEvent({
      message: { message_id: "in", chat_id: "chat", chat_type: chatType, create_time: "1700000000000",
        message_type: "text", content: '{"text":"fixture"}' },
      sender: { sender_type: "user", sender_id: { open_id: "person" } },
    });
    return { ...envelope, header: { ...envelope.header, app_id: appId } };
  };
  await one.emit(event("group"));
  await one.emit(event("p2p", t2Id));
  await one.emit(event("p2p"));
  assert.deepEqual(received, [[tId, "in"]]);
  old.onReconnecting();
  assert.equal(coordinator.status(tId).connection, "lost");
  assert.equal(coordinator.status(t2Id).connection, "ready");
  old.onReconnected();
  assert.equal(coordinator.status(tId).connection, "ready");
  await coordinator.setEnabled(tId, false);
  assert.equal(one.closed, 1);
  assert.equal(coordinator.status(tId).connection, "stopped");
  assert.equal(coordinator.status(t2Id).connection, "ready");
  old.onReady();
  assert.equal(coordinator.status(tId).connection, "stopped");
  one.botInfo = new Error("failed to get tenant_access_token, code: 10014, fixture");
  await coordinator.setEnabled(tId, true);
  assert.equal(coordinator.status(tId).code, "FEISHU_AUTH");
  assert.equal(one.started, 1);
  assert.equal(two.started, 1);
  one.botInfo = two.botInfo;
  await Promise.all([coordinator.setEnabled(tId, true), coordinator.setEnabled(tId, true)]);
  assert.equal(one.started, 2);
  assert.equal(coordinator.status(tId).connection, "ready");
});

test("M2a-02 role host clients are independent and disposal closes connections and retry timers", async t => {
  const { coordinator, feishu, host } = await fixture(t);
  assert.equal(host.size, 2);
  const survivors = [...host.values()];
  assert.notEqual(survivors[0].clientId, survivors[1].clientId);
  await survivors[0].close();
  assert.equal(survivors[1].connected(), true);
  const one = feishu.get(tId);
  one.deps.reconnectDelaysMs = [30];
  one.sockets[0].onError(new Error("terminal"));
  await coordinator.dispose();
  await setTimeout(60);
  assert.equal(one.started, 1);
  assert.equal(one.closed, 1);
  assert.equal(feishu.get(t2Id).closed, 1);
  assert.equal(host.size, 0);
});

test("M2a-03 app lease excludes another process until release", async () => {
  const { claimBotLease } = await coordinatorModule();
  const release = await claimBotLease("test:" + process.pid);
  const script = `import { claimBotLease } from ${JSON.stringify(new URL("../../server/bots/coordinator.ts", import.meta.url).href)};
    try { const release = await claimBotLease(${JSON.stringify("test:" + process.pid)}); await release(); }
    catch (error) { if (error.code !== "EADDRINUSE") throw error; process.exitCode = 9; }`;
  async function attempt() {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "ignore" });
    return (await once(child, "exit"))[0];
  }
  try { assert.equal(await attempt(), 9); }
  finally { await release(); }
  assert.equal(await attempt(), 0);
});

test("M2a-06 replacement socket waits for the retiring socket to close", async t => {
  const fake = new FakeLark();
  fake.deps.reconnectDelaysMs = [0];
  const closing = Promise.withResolvers();
  fake.closeResult = closing.promise;
  const channel = new FeishuChannel({ appId: tId, appSecret: "fixture-secret" }, fake.deps, true);
  t.after(async () => { closing.resolve(); await channel.stop(); });
  await channel.start(async () => {});
  fake.sockets[0].onError(new Error("terminal"));
  await setTimeout(1100);
  assert.equal(fake.closed, 1);
  assert.equal(fake.started, 1);
  closing.resolve();
  for (let tries = 0; fake.started < 2 && tries < 100; tries++) await setTimeout(5);
  assert.equal(fake.started, 2);
});

test("M2a-04 compatibility pairing uses the loaded ownership coordinator", async t => {
  const { createBotCoordinator } = await coordinatorModule();
  const root = await mkdtemp(join(tmpdir(), "m2a-ownership-"));
  const legacy = assembleStorage(root);
  await legacy.secrets.write({ appId: tId, appSecret: "fixture-secret" });
  await legacy.close();
  const role = { appId: t2Id, name: "Fixture", description: "", origin: "import", enabled: false,
    managedBy: { appId: tId, openId: "manager" },
    target: { agentId: "claimed", cwd: root, ownerOpenId: "owner", boundAt: "fixture-time" } };
  await writeFile(join(root, "bots.v2.json"), JSON.stringify({ version: 2, legacy: { layout: "root" }, apps: { [t2Id]: role } }));
  const fake = new FakeLark();
  const host = new FakePaseo(new FakeClock());
  const coordinator = createBotCoordinator({ root, home: root, feishu: fake.deps, connect: async () => host }, createRuntime);
  t.after(async () => { await coordinator.dispose(); await rm(root, { recursive: true, force: true }); });
  await coordinator.start();
  await assert.rejects(coordinator.legacy.pairing.create("claimed"), /Agent is occupied/);
  assert.ok((await coordinator.legacy.pairing.create("free")).pairCode);
  const rows = await coordinator.legacy.pairing.list();
  assert.deepEqual(rows.pairings.map(row => row.agentId), ["free"]);
});

test("M2a-05 active approvals and unfinished results occupy legacy agents", () => {
  const baseJob = { dispatch: "sent", reply: null };
  const state = { bindings: [], pairings: [], groupCreations: [],
    approvals: [{ agentId: "approval", state: "open" }, { agentId: "answered", state: "answered" }],
    jobs: [
      { ...baseJob, agentId: "turn" },
      { ...baseJob, agentId: "queued-reply", turnEnded: "completed", reply: { state: "pending" } },
      { ...baseJob, agentId: "unknown-reply", turnEnded: "completed", reply: { state: "failed", code: "SEND_UNCERTAIN" } },
      { ...baseJob, agentId: "legacy-unknown", dispatch: "failed", legacyResult: "uncertain" },
      { ...baseJob, agentId: "sent-reply", reply: { state: "sent" } },
      { ...baseJob, agentId: "stopped", stoppedAt: "fixture-time" },
      { ...baseJob, agentId: "superseded", supersededBy: { id: "successor" } },
    ],
  };
  assert.deepEqual([...legacyAgents(state)].sort(),
    ["approval", "legacy-unknown", "queued-reply", "turn", "unknown-reply"]);
});

test("M5a-R1-03 isolated fixture starts while another process holds its fake app lease", async t => {
  const url = new URL("../../server/bots/coordinator.ts", import.meta.url).href;
  const source = `import {claimBotLease} from ${JSON.stringify(url)}; const release = await claimBotLease("app:cli_0000000000000002"); console.log("READY"); process.stdin.resume(); await new Promise(resolve => process.stdin.once("end", resolve)); await release();`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], {stdio:["pipe","pipe","pipe"]});
  t.after(async () => { child.stdin.end(); if (child.exitCode === null) await once(child, "exit"); });
  const [data] = await once(child.stdout, "data"); assert.match(String(data), /READY/);
  const { host } = await fixture(t);
  assert.equal(host.size, 2);
});

test('C4-16 尚未完成身份核对的连接显示待核对', async t => {
  const {coordinator} = await fixture(t);
  assert.equal(coordinator.status(tId).mode, 'verification');
  const rows = await (await coordinator.management()).listLocal();
  assert.equal(rows.find(row => row.appId === tId).status, 'repair');
});

test('C4-20 cleanup 有界返回但挂起连接期间保留根租约', async t => {
  const {coordinator, feishu, root} = await fixture(t);
  const closing = Promise.withResolvers(); feishu.get(tId).closeResult = closing.promise;
  try {
    const started = performance.now();
    const result = await Promise.race([coordinator.dispose().then(() => 'done'), setTimeout(2500).then(() => 'timeout')]);
    assert.equal(result, 'done', 'cleanup must not wait indefinitely');
    assert.ok(performance.now() - started < 1900, 'cleanup must return within its host budget');
    const {claimBotLease} = await coordinatorModule();
    const canonical = await realpath(root);
    const key = 'root:' + (process.platform === 'win32' ? canonical.toLowerCase() : canonical);
    await assert.rejects(claimBotLease(key));
    closing.resolve();
    let release;
    for (let i=0;i<100;i++) { try { release=await claimBotLease(key); break; } catch { await setTimeout(20); } }
    assert.ok(release, 'root lease released after the retiring socket closed');
    await release();
  } finally { closing.resolve(); }
});
