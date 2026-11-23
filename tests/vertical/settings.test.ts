import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createRuntime } from "../../server/runtime.ts";
import { registerCredentials, registerPairing, registerStatus } from "../../server/rpc/register.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { credentialsGet, credentialsTest, credentialsSave, credentialsClear, connectionRestart } from "../../shared/contracts.ts";
import { preferences } from "../../shared/settings.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";
import { wireEvent } from "../fakes/fake-lark.ts";

const appId = "cli_0000000000000003";
const success = { ok: true, botName: "Test bot" };
const failure = (code: string) => ({ ok: false, code });
async function until(check: () => boolean) {
  const end = performance.now() + 3000;
  while (!check() && performance.now() < end) await tick();
  assert.ok(check(), "condition timed out");
}

async function setup(t: TestContext, opts: { configured?: boolean; chats?: number; settings?: FakeSettings } = {}) {
  const root = await mkdtemp(join(tmpdir(), "feishu-settings-"));
  const clock = new FakeClock(), paseo = new FakePaseo(clock), lark = new FakeLarkHttp();
  const settings = opts.settings ?? new FakeSettings();
  const feishu = await lark.install(t);
  const store = new StateStore({ root });
  await store.load();
  await store.update(draft => {
    for (let i = 0; i < (opts.chats ?? 1); i++) draft.bindings.push({
      chatId: "group" + i, agentId: "agent" + i, ownerOpenId: "owner", boundAt: clock.now(),
    });
  });
  await store.close();
  if (opts.configured) await writeAppSecret(root, { appId, appSecret: "fixture" });
  const makeRuntime = () => createRuntime({ home: root, root, clock, connect: async () => paseo, feishu,
    preferences: settings.registerSettings(preferences) });
  const runtime = makeRuntime();
  const handlers = new Map<string, Function>();
  const server = { handle(contract, callback) {
    handlers.set(contract.name, async input => contract.output.parse(await callback(contract.input.parse(input), {})));
  } };
  const unregister = [registerCredentials(server, runtime.credentials), registerPairing(server, runtime.pairing),
    registerStatus(server, runtime.status)];
  t.after(async () => {
    for (const stop of unregister) stop();
    await runtime.dispose();
    assert.equal(clock.pending, 0);
    assert.equal(settings.listeners.size, 0);
    await rm(root, { recursive: true, force: true });
  });
  await runtime.start();
  const results: unknown[] = [];
  const rpc = async (name: string, input = {}) => {
    const result = await handlers.get(name)!(input);
    results.push(result);
    return result;
  };
  const ready = () => until(() => runtime.status().state === "running");
  const state = () => readFile(join(root, "state.json"), "utf8");
  const secretFile = join(root, "secrets", "app.json");
  async function deliver(id: string) {
    await lark.invoke(wireEvent({ sender: { sender_id: { open_id: "owner" }, sender_type: "user" },
      message: { message_id: id, chat_id: "group0", chat_type: "group", create_time: "1700000000000",
        message_type: "text", content: JSON.stringify({ text: id }) } }));
  }
  async function message(id: string) {
    await deliver(id);
    await until(() => { clock.advance(0); return runtime.status().pendingJobs === 0; });
  }
  return { runtime, clock, paseo, lark, settings, rpc, results, ready, state, secretFile, deliver, message, makeRuntime };
}

test("F2-A-V1-A1-A2-A3-A4-A5-A8-secret-lifecycle", async t => {
  const f = await setup(t);
  const warn = t.mock.method(console, "warn", () => {});
  const secret = randomUUID();
  const input = { appId, appSecret: secret };
  assert.deepEqual(await f.rpc("credentials.test", { appId }), failure("SECRET_REQUIRED"));
  assert.deepEqual(await f.rpc("credentials.test", input), success);
  assert.deepEqual(await f.rpc("credentials.save", input), success);
  assert.equal((await f.rpc("status")).state, "starting");
  await f.ready();
  assert.deepEqual(await f.rpc("credentials.get"), { ...success, configured: true, appId, secretHint: secret.slice(-4) });
  assert.deepEqual(await f.rpc("credentials.test", { appId }), success);
  assert.deepEqual(await f.rpc("credentials.test", { appId: "cli_0000000000000004" }), failure("SECRET_REQUIRED"));
  const file = await readFile(f.secretFile, "utf8");
  assert.equal(JSON.parse(file).appSecret, secret);
  assert.ok(f.lark.requests.some(req => req.data.app_secret === secret));
  await f.message("before-clear");
  await f.rpc("pairing.create", { agentId: "pending" });
  const before = await f.state();
  const token = f.lark.token;
  f.lark.token = () => { throw Error(secret); };
  assert.deepEqual(await f.rpc("credentials.save", input), failure("FEISHU_UNAVAILABLE"));
  assert.equal(await readFile(f.secretFile, "utf8"), file);
  f.lark.token = token;
  assert.deepEqual(await f.rpc("connection.restart"), { ok: true });
  await f.ready();
  assert.deepEqual(await f.rpc("credentials.clear"), { ok: true, removed: true });
  await until(() => f.runtime.status().state === "not_configured");
  assert.equal((await f.rpc("status")).bindings, 1);
  const list = await f.rpc("bindings.list");
  assert.equal(list.bindings[0].chatName, null);
  assert.equal(list.pairings[0].agentId, "pending");
  assert.ok(!f.lark.requests.some(req => req.path.includes("/chats/")));
  assert.deepEqual(await f.rpc("credentials.get"), { ok: true, configured: false, appId: null, secretHint: null, botName: null });
  assert.deepEqual(await f.rpc("credentials.clear"), { ok: true, removed: false });
  assert.equal(await f.state(), before);
  assert.equal(JSON.parse(before).jobs.length, 1);
  await assert.rejects(readFile(f.secretFile), { code: "ENOENT" });
  assert.ok(warn.mock.callCount() > 0);
  for (const text of [before, JSON.stringify(f.results), JSON.stringify(warn.mock.calls.map(c => c.arguments))]) {
    assert.ok(!text.includes(secret));
  }
});

test("F2-A-V1-A1-short-hint-name-and-corrupt-file", async t => {
  const f = await setup(t, { configured: true });
  assert.deepEqual(await f.rpc("credentials.get"), { ...success, configured: true, appId, secretHint: null });
  f.lark.info = () => ({ body: { code: 0, bot: { app_name: "a".repeat(150) } } });
  const result = await f.rpc("credentials.test", { appId });
  assert.equal(result.botName.length, 100);
  assert.equal((await f.rpc("credentials.get")).botName, result.botName);
  await writeFile(f.secretFile, "{");
  assert.deepEqual(await f.rpc("credentials.get"), failure("STORE_CORRUPT"));
  assert.equal(await readFile(f.secretFile, "utf8"), "{");
});

for (const [stage, status, code, expected] of [
  ["token", 200, 10003, "FEISHU_AUTH"], ["token", 200, 10014, "FEISHU_AUTH"],
  ["token", 400, 10015, "FEISHU_AUTH"], ["token", 200, 99991400, "FEISHU_RATE_LIMIT"],
  ["token", 503, 10014, "FEISHU_UNAVAILABLE"], ["info", 429, 42, "FEISHU_RATE_LIMIT"],
  ["info", 200, 10003, "FEISHU_REJECTED"], ["info", 403, 10003, "FEISHU_REJECTED"],
] as const) {
  test("F2-A-V1-A2-" + [stage, status, code].join("-"), async t => {
    const f = await setup(t);
    f.lark[stage] = () => ({ status, body: { code, msg: "fixture" } });
    assert.deepEqual(await f.rpc("credentials.test", { appId, appSecret: "bad" }), failure(expected));
    assert.equal(f.lark.requests.length, stage === "token" ? 1 : 2);
  });
}

test("F2-A-V1-A2-total-deadline-isolated-client-and-live-traffic", async t => {
  const f = await setup(t, { configured: true });
  await f.message("before-test");
  f.clock.advance(2000);
  await until(() => f.clock.pending === 0);
  const gate = Promise.withResolvers<void>();
  const token = f.lark.token;
  f.lark.token = async req => { await gate.promise; return token(req); };
  let infoSignal: AbortSignal | undefined;
  const info = f.lark.info;
  f.lark.info = () => {
    infoSignal = f.lark.requests.at(-1)!.signal;
    return new Promise((_, reject) => infoSignal!.addEventListener("abort", () => reject(Error("aborted")), { once: true }));
  };
  const testing = f.rpc("credentials.test", { appId });
  await until(() => f.lark.clients.length === 2 && f.clock.pending === 1 && f.lark.requests.at(-1)?.path.endsWith("/internal"));
  assert.notEqual(f.lark.clients[0], f.lark.clients[1]);
  f.clock.advance(6000); gate.resolve(); await until(() => !!infoSignal);
  f.clock.advance(3999); assert.equal(infoSignal!.aborted, false);
  f.clock.advance(1);
  assert.deepEqual(await testing, failure("FEISHU_UNAVAILABLE"));
  f.lark.info = info;
  await f.message("after-test");
  assert.deepEqual(f.paseo.calls.map(row => row.messageId), ["before-test", "after-test"]);
  assert.deepEqual(f.lark.sent.filter(c => !c.uuid.startsWith("st:") && !c.uuid.startsWith("fs-")).map(card => card.uuid), ["before-test:0", "after-test:0"]);
  assert.equal(f.lark.started, 1); assert.equal(f.lark.closed, 0);
});

test("F2-A-V1-A3-A5-three-saves-ordered", async t => {
  const f = await setup(t);
  const completions: number[] = [];
  const first = { appId, appSecret: "first" };
  const last = { appId: "cli_0000000000000005", appSecret: "last" };
  const results = await Promise.all([first, { appId }, last].map(async (input, i) => {
    const result = await f.rpc("credentials.save", input);
    completions.push(i);
    return result;
  }));
  assert.deepEqual(completions, [0, 1, 2]);
  assert.deepEqual(results, [success, success, success]);
  await f.ready();
  assert.deepEqual(JSON.parse(await readFile(f.secretFile, "utf8")), last);
  assert.equal((await f.rpc("credentials.get")).appId, last.appId);
});

test("F2-A-V1-A1-A4-A5-mixed-mutations-see-previous-disk-state", async t => {
  const f = await setup(t, { configured: true });
  const results = await Promise.all([f.rpc("credentials.clear"), f.rpc("connection.restart"),
    f.rpc("credentials.save", { appId })]);
  assert.deepEqual(results, [{ ok: true, removed: true }, { ok: true }, failure("SECRET_REQUIRED")]);
  f.lark.info = () => ({ body: { code: 0, bot: { open_id: "other" } } });
  assert.deepEqual(await f.rpc("credentials.save", { appId: "cli_0000000000000006", appSecret: "another" }), { ok: true, botName: null });
  await f.ready();
  assert.deepEqual(await f.rpc("credentials.get"), { ok: true, configured: true, appId: "cli_0000000000000006", secretHint: null, botName: null });
  assert.equal((await f.rpc("status")).bindings, 1);
});

test("F2-A-V1-A5-restart-fences-writes-and-closes-resources", async t => {
  const f = await setup(t, { configured: true, chats: 2 });
  await tick();
  const resources = process.getActiveResourcesInfo().sort();
  for (let i = 0; i < 3; i++) {
    const gate = Promise.withResolvers<void>();
    f.paseo.refreshGate = gate.promise;
    const create = f.rpc("pairing.create", { agentId: "pending" });
    const remove = f.rpc("bindings.remove", { chatId: "group" + i });
    const restart = f.rpc("connection.restart");
    await until(() => f.lark.closed === i + 1);
    gate.resolve();
    assert.deepEqual(await create, failure("STOPPED"));
    assert.deepEqual(await remove, { ok: true, removed: i < 2 });
    assert.deepEqual(await restart, { ok: true });
    await f.ready(); await tick();
    assert.equal(f.lark.started - f.lark.closed, 1);
    assert.equal(f.clock.pending, 0);
    assert.deepEqual(process.getActiveResourcesInfo().sort(), resources);
    const list = await f.rpc("bindings.list");
    assert.equal(list.bindings.length, Math.max(0, 1 - i));
    assert.deepEqual(list.pairings, []);
  }
  assert.equal((await f.rpc("pairing.create", { agentId: "pending" })).ok, true);
});

test("F2-A-V1-A6-cache-ttl-partial-deadline-concurrency-and-abort", async t => {
  const f = await setup(t, { configured: true, chats: 6 });
  let active = 0, peak = 0, aborts = 0;
  const gates = new Map<string, () => void>();
  const visits: string[] = [];
  f.lark.chat = async req => {
    const id = req.path.split("/").pop()!;
    visits.push(id); peak = Math.max(peak, ++active);
    try {
      if (id !== "group0" && id !== "group1") await new Promise<void>((resolve, reject) => {
        const abort = () => { aborts++; reject(Error("stopped")); };
        gates.set(id, () => { req.signal.removeEventListener("abort", abort); resolve(); });
        req.signal.addEventListener("abort", abort, { once: true });
      });
      return { body: id === "group1" ? { code: 42 } : { code: 0, data: { name: "name " + id } } };
    } finally { active--; }
  };
  const list = () => f.rpc("bindings.list");
  let returned = false;
  const first = list().then(r => { returned = true; return r; });
  const second = list();
  await until(() => gates.size === 3);
  f.clock.advance(1999); await tick(); assert.equal(returned, false);
  f.clock.advance(1);
  const names = ["name group0", null, null, null, null, null];
  for (const result of await Promise.all([first, second])) assert.deepEqual(result.bindings.map(b => b.chatName), names);
  for (const resolve of gates.values()) resolve();
  await until(() => gates.has("group5")); gates.get("group5")!(); await tick();
  assert.equal((await list()).bindings[5].chatName, "name group5");
  assert.equal(peak, 3); assert.equal(visits.length, 6);
  f.clock.advance(57999); await list(); assert.equal(visits.length, 6);
  f.clock.advance(1); await list(); assert.equal(visits.length, 7);
  assert.equal(visits.at(-1), "group1");
  f.clock.advance(539999); await list(); assert.equal(visits.filter(id => id === "group0").length, 1);
  f.clock.advance(1); await list(); assert.equal(visits.filter(id => id === "group0").length, 2);
  f.clock.advance(2000); gates.clear();
  const hanging = list(); await until(() => gates.size === 3);
  const beforeStop = visits.length;
  await f.runtime.stop(); await hanging;
  assert.equal(visits.length, beforeStop); assert.equal(active, 0); assert.equal(aborts, 3);
  assert.equal(f.clock.pending, 0);
});

test("F2-A-V1-A7-language-applies-to-next-notice-and-fixed-reply", async t => {
  const f = await setup(t, { configured: true });
  f.paseo.response = " ";
  for (const [locale, strings] of [["en", en], ["zh-CN", zhCN]] as const) {
    f.settings.change({ status: "ready", revision: locale, values: { locale } });
    await f.lark.invokeMembership("im.chat.member.bot.added_v1", locale, "empty-" + locale);
    await until(() => f.lark.sent.at(-1)?.uuid === "hint:event:" + locale + ":0");
    assert.equal(f.lark.sent.at(-1)!.card.body.elements[0].content, strings.unboundHint);
    await f.message(locale);
    assert.equal(f.paseo.calls.at(-1)!.text, en.inbound + "\n" + locale);
    assert.equal(f.lark.sent.filter(c => c.uuid === locale + ":0").at(-1)!.card.body.elements[0].content, strings.empty);
  }
});

test("F2-A-V1-A7-queued-reply-keeps-its-language", async t => {
  const f = await setup(t, { configured: true });
  f.paseo.response = " ";
  let limitedOnce = false;
  f.lark.send = req => {
    if (req.data.uuid === "queued:0" && !limitedOnce) {
      limitedOnce = true;
      return { body: { code: 230020 } };
    }
    return { body: { code: 0, data: { message_id: "out_" + req.data.uuid } } };
  };
  await f.deliver("queued");
  await until(() => { f.clock.advance(0); return f.lark.sent.some(c => c.uuid === "queued:0") && f.clock.pending > 0; });
  f.settings.change({ status: "ready", revision: "2", values: { locale: "zh-CN" } });
  f.clock.advance(1000);
  await until(() => f.runtime.status().pendingJobs === 0);
  assert.deepEqual(f.lark.sent.filter(c => c.uuid === "queued:0").map(row => row.card.body.elements[0].content), [en.empty, en.empty]);
});

test("F2-A-V1-A7-invalid-and-read-failure-use-en-once", async t => {
  const settings = new FakeSettings("zh-CN");
  settings.readError = Error("read failed");
  const warn = t.mock.method(console, "warn", () => {});
  const f = await setup(t, { configured: true, settings });
  settings.change({ status: "invalid", revision: "bad", error: "bad settings" });
  f.paseo.response = " ";
  await f.message("fallback");
  assert.equal(f.lark.sent.filter(c => c.uuid === "fallback:0").at(-1)!.card.body.elements[0].content, en.empty);
  assert.equal(warn.mock.callCount(), 1);
});

test("F2-A-V1-A9-extra-input-rejected", () => {
  for (const contract of [credentialsGet, credentialsTest, credentialsSave, credentialsClear, connectionRestart]) {
    const input = contract === credentialsSave || contract === credentialsTest ? { appId } : {};
    assert.ok(contract.input.safeParse(input).success);
    assert.equal(contract.input.safeParse({ ...input, extra: true }).success, false);
  }
});

test("F2-A-V1-A7-D2-same-key-same-body-after-host-reload", async t => {
  const f = await setup(t, { configured: true });
  f.paseo.errors.push(Error("uncertain"));
  await f.deliver("retry");
  await until(() => { f.clock.advance(0); return f.paseo.calls.length === 1 && f.clock.pending > 0; });
  await f.runtime.dispose();
  f.settings.change({ status: "ready", revision: "2", values: { locale: "zh-CN" } });
  const reloaded = f.makeRuntime();
  try {
    await reloaded.start();
    await until(() => { f.clock.advance(0); return f.paseo.calls.length === 2; });
    assert.equal(f.paseo.calls[0].messageId, f.paseo.calls[1].messageId);
    assert.equal(f.paseo.calls[0].text, f.paseo.calls[1].text);
  } finally {
    await reloaded.dispose();
  }
});

test("F2-A-G1-test-name-belongs-to-saved-application", async t => {
  const f = await setup(t, { configured: true });
  const other = { appId: "cli_0000000000000004", appSecret: "other" };
  f.lark.info = () => ({ body: { code: 0, bot: { app_name: "Other", open_id: "bot" } } });
  assert.deepEqual(await f.rpc("credentials.test", other), { ok: true, botName: "Other" });
  assert.deepEqual(await f.rpc("credentials.get"), { ...success, configured: true, appId, secretHint: null });
  f.lark.info = () => ({ body: { code: 0, bot: { app_name: "Renamed", open_id: "bot" } } });
  assert.deepEqual(await f.rpc("credentials.test", { ...other, appId }), { ok: true, botName: "Renamed" });
  assert.equal((await f.rpc("credentials.get")).botName, "Renamed");
  f.lark.info = () => ({ body: { code: 0, bot: { app_name: "Other", open_id: "bot" } } });
  assert.deepEqual(await f.rpc("credentials.save", other), { ok: true, botName: "Other" });
  await f.ready();
  assert.equal((await f.rpc("credentials.get")).botName, "Other");
  await f.rpc("credentials.clear");
  await f.runtime.start();
  await f.rpc("credentials.test", other);
  assert.equal((await f.rpc("credentials.get")).botName, null);
});

test("F2-A-G2-initial-read-deadline-updates-and-stop", async t => {
  const settings = new FakeSettings("zh-CN");
  const f = await setup(t, { settings, configured: true });
  await f.runtime.stop();
  const gate = Promise.withResolvers<typeof settings.state>();
  settings.readGate = gate.promise;
  const warn = t.mock.method(console, "warn", () => {});
  const startup = f.runtime.start();
  f.clock.advance(1999);
  await tick();
  assert.equal(f.runtime.status().state, "starting");
  assert.equal(warn.mock.callCount(), 0);
  f.clock.advance(1);
  await tick();
  assert.equal(warn.mock.callCount(), 1, "hung initial read must time out at 2000ms");
  await startup;
  assert.equal(f.runtime.status().state, "running");
  f.paseo.response = " ";
  await f.message("fallback");
  assert.equal(f.lark.sent.filter(c => !c.uuid.startsWith("st:") && !c.uuid.startsWith("fs-")).at(-1)!.card.body.elements[0].content, en.empty);
  settings.change({ status: "ready", revision: "2", values: { locale: "zh-CN" } });
  gate.resolve({ status: "ready", revision: "1", values: { locale: "en" } });
  await f.message("subscribed");
  assert.equal(f.lark.sent.filter(c => !c.uuid.startsWith("st:") && !c.uuid.startsWith("fs-")).at(-1)!.card.body.elements[0].content, zhCN.empty);
  await f.runtime.stop();
  settings.readGate = new Promise(() => {});
  const next = f.runtime.start();
  await f.runtime.stop();
  await next;
  f.clock.advance(2000);
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(f.clock.pending, 0);
  assert.equal(settings.listeners.size, 0);
});

test("F2-A-G3-chat-errors-and-stop-aborts-are-quiet", async t => {
  const f = await setup(t, { configured: true, chats: 3 });
  const warn = t.mock.method(console, "warn", () => {});
  f.lark.chat = () => ({ status: 503, body: { code: 1 } });
  const rows = (await f.rpc("bindings.list")).bindings;
  assert.deepEqual(rows.map(row => row.chatName), [null, null, null]);
  const failures = warn.mock.callCount();
  f.clock.advance(60_000);
  let inflight = 0;
  f.lark.chat = req => new Promise((_, reject) => {
    inflight++;
    req.signal.addEventListener("abort", () => reject(Error("cancelled")), { once: true });
  });
  const list = f.rpc("bindings.list");
  await until(() => inflight === 3);
  await f.runtime.stop();
  await list;
  await tick();
  assert.deepEqual({ failures, aborted: warn.mock.callCount() - failures }, { failures: 0, aborted: 0 });
});

test("F2-A-G4-empty-success-cached-for-ten-minutes", async t => {
  const f = await setup(t, { configured: true });
  let calls = 0;
  f.lark.chat = () => ({ body: { code: 0, data: { name: ++calls === 1 ? "" : "Group" } } });
  const name = async () => (await f.rpc("bindings.list")).bindings[0].chatName;
  assert.equal(await name(), null);
  f.clock.advance(60_000);
  assert.equal(await name(), null);
  f.clock.advance(539_999);
  assert.equal(await name(), null);
  assert.equal(calls, 1);
  f.clock.advance(1);
  assert.equal(await name(), "Group");
  assert.equal(calls, 2);
});
