// P025-C: vertical end-to-end tests for "allow for this task" (F) and confirmation cards (7) across both runtimes.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAgentPort } from "../../server/paseo/agents.ts";
import { createRoleRuntime, createRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import { preferences } from "../../shared/settings.ts";
import type { PluginState } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { FakeLark, wireCardAction, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";

type CardNode = Record<string, any>;
function nodes(card: unknown, out: CardNode[] = []): CardNode[] {
  if (Array.isArray(card)) for (const item of card) nodes(item, out);
  else if (card && typeof card === "object") {
    const rec = card as CardNode;
    if (typeof rec.tag === "string") out.push(rec);
    for (const value of Object.values(rec)) nodes(value, out);
  }
  return out;
}
const callbacks = (card: unknown) =>
  nodes(card).flatMap(n => (n.behaviors ?? []).filter((b: CardNode) => b.type === "callback").map((b: CardNode) => b.value));

function shellReq(id: string, command: string, cwd = "D:\\Work\\daily", extra: Record<string, unknown> = {}) {
  return {
    id, kind: "tool", name: "Bash", title: `Run ${command}`, description: `Run ${command}`,
    detail: { type: "shell", command, cwd },
    ...extra,
  };
}

function editReq(id: string, filePath: string, type: "edit" | "write" = "edit") {
  return {
    id, kind: "tool", name: type === "edit" ? "Edit" : "Write", title: `${type} ${filePath}`,
    description: `${type} ${filePath}`,
    detail: { type, filePath },
  };
}

async function setupLegacy(t: TestContext, opts: { locale?: "zh-CN" | "en"; cwd?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), "p025c-legacy-"));
  const clock = new FakeClock();
  const paseo = new FakePaseo(clock);
  const botCwd = opts.cwd ?? "D:\\Work\\daily";
  let stopBusy = true;
  let activeTurnId: string | null = null;
  (paseo as any).agentInfo = async () => ({ archived: false, cwd: botCwd });
  (paseo as any).stopSnapshot = async () => ({ archived: false, busy: stopBusy, activeTurnId });
  (paseo as any).turnOf = async (_agentId: string, _after: unknown, key: string) => key;
  (paseo as any).turnOrigin = async (_agentId: string, _after: unknown, key: string) => ({ kind: "ours", turnId: key });
  (paseo as any).cancelAgent = async () => { stopBusy = false; activeTurnId = null; };
  const origSend = paseo.send;
  (paseo as any).send = async (agentId: string, text: string, key: string, ...rest: unknown[]) => {
    stopBusy = true;
    activeTurnId = key;
    return await (origSend as any)(agentId, text, key, ...rest);
  };
  paseo.finish = "permission";
  paseo.responseItems = [];
  const lark = new FakeLarkHttp();
  const feishu = await lark.install(t);
  const settings = new FakeSettings(opts.locale ?? "zh-CN");
  const store = new StateStore({ root });
  await store.load();
  await store.update(draft => {
    draft.bindings.push({ chatId: "chat", agentId: "agent", ownerOpenId: "owner", boundAt: clock.now() });
  });
  await store.close();
  await writeAppSecret(root, { appId: "cli_0000000000000001", appSecret: "fixture" });

  let seq = 0;
  const random = () => (++seq).toString(16).padStart(24, "0") + "a0b0c0d0";
  const make = () => createRuntime({
    home: root, root, clock, connect: async () => paseo, feishu,
    preferences: settings.registerSettings(preferences),
    timeZone: "Asia/Shanghai", statusCards: false, approvals: true, random,
  } as Parameters<typeof createRuntime>[0]);

  let runtime = make();
  t.after(async () => {
    await runtime.stop();
    await rm(root, { recursive: true, force: true });
  });
  await runtime.start();

  async function until(cond: () => boolean | Promise<boolean>, label: string) {
    const end = performance.now() + 5000;
    while (!(await cond()) && performance.now() < end) { clock.advance(0); await delay(20); }
    assert.ok(await cond(), label);
  }
  async function advanceUntil(cond: () => boolean | Promise<boolean>, label: string, maxSteps = 40) {
    for (let i = 0; i < maxSteps && !(await cond()); i++) { clock.advance(1000); await delay(20); }
    assert.ok(await cond(), label);
  }
  const savedState = async () => JSON.parse(await readFile(join(root, "state.json"), "utf8")) as PluginState;
  const approvalSent = () => lark.sent.filter(s => s.uuid.startsWith("ap:"));
  const replySent = (id: string) => lark.sent.filter(s => s.uuid === id + ":0");

  async function emit(id: string, text = "do work") {
    await lark.invoke(wireEvent({
      sender: { sender_id: { open_id: "owner" }, sender_type: "user" },
      message: {
        message_id: id, chat_id: "chat", chat_type: "group", message_type: "text",
        create_time: "1700000000000", content: JSON.stringify({ text }),
      },
    }));
    await until(() => paseo.received.has(id), "job dispatched: " + id);
  }
  const click = (value: unknown, clickOpts?: { openId?: string; chatId?: string; messageId?: string }) =>
    lark.invoke(wireCardAction(value, clickOpts));

  return {
    root, clock, paseo, lark, until, advanceUntil, savedState, approvalSent, replySent, emit, click,
    get runtime() { return runtime; },
    async restart() {
      await runtime.stop();
      runtime = make();
      await runtime.start();
    },
  };
}

async function setupRoleBot(t: TestContext, opts: { appId: string; agentId: string; cwd: string; locale?: "zh-CN" | "en" }) {
  const root = await mkdtemp(join(tmpdir(), "p025c-role-"));
  const ownerOpenId = "owner";
  const boundAt = "2026-11-28T04:00:00.000Z";
  const storage = assembleStorage(root, opts.appId);
  const lark = new FakeLark();
  const clock = new FakeClock();
  const paseo = new FakePaseo(clock);
  paseo.finish = "permission";
  paseo.responseItems = [];
  const port = createAgentPort({
    api: paseo.api,
    receiptsSupported: () => true,
    respondAndWait: (agentId, requestId, response) => (paseo as any).respond(agentId, requestId, response, "wait"),
  }, { clock });

  const runtime = createRoleRuntime({
    appId: opts.appId, name: "bot-" + opts.agentId, description: "", origin: "import", enabled: true,
    managedBy: { appId: opts.appId, openId: ownerOpenId },
    target: { agentId: opts.agentId, ownerOpenId, boundAt, cwd: opts.cwd },
  }, storage, {
    home: root,
    clock,
    locale: () => opts.locale ?? "zh-CN",
    statusCards: false,
    claimApplication: async () => async () => {},
    feishuForApp: async () => lark.deps,
    connectRole: async () => ({
      connected: () => true,
      async close() {},
      agent: {
        receiptsSupported: port.receiptsSupported,
        snapshot: port.snapshot,
        agentInfo: async () => ({ archived: false, cwd: opts.cwd }),
        tail: port.tail,
        submitted: port.submitted,
        send: port.send,
        finalReply: port.finalReply,
        permissions: port.permissions,
        permissionsRead: port.permissionsRead,
        respondPermission: port.respondPermission,
        stopSnapshot: port.stopSnapshot,
        turnOf: port.turnOf,
        turnOrigin: port.turnOrigin,
        cancelAgent: async () => {},
      },
    }),
  });
  t.after(async () => { await runtime.dispose(); await rm(root, { recursive: true, force: true }); });
  await storage.secrets.write({ appId: opts.appId, appSecret: "fixture" });
  await storage.state.update(state => {
    state.f6AppId = opts.appId;
    state.verifiedFeishuIdentity = { appId: opts.appId, openId: ownerOpenId, verifiedAt: boundAt };
  });
  await runtime.start();

  async function advanceUntil(cond: () => boolean, label: string, maxSteps = 40) {
    for (let i = 0; i < maxSteps && !cond(); i++) { clock.advance(1000); await delay(20); }
    assert.ok(cond(), label);
  }
  async function sendMsg(id: string, text = "do work") {
    await lark.emit(wireEvent({
      sender: { sender_id: { open_id: ownerOpenId }, sender_type: "user" },
      message: {
        message_id: id, chat_id: "private", chat_type: "p2p", create_time: "1767225600000",
        message_type: "text", content: JSON.stringify({ text }),
      },
    }));
    await advanceUntil(() => paseo.calls.length > 0, "role sent message: " + id);
  }
  const approvalSent = () => lark.sent.filter(s => s.uuid.startsWith("ap:"));
  const click = (value: unknown, messageId: string, openId = ownerOpenId) =>
    lark.emit(wireCardAction(value, { openId, chatId: "private", messageId }));

  return { root, storage, lark, clock, paseo, runtime, advanceUntil, sendMsg, approvalSent, click };
}

test("C-10 owner clicking allow_task persists choice before Paseo reply, updates card to allowed-task, and rejects expired/settled click", async t => {
  const f = await setupLegacy(t);
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "npm test")]);
  await f.emit("m-c10");
  await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "open", "card open");

  const ap = (await f.savedState()).approvals[0];
  const card = f.approvalSent()[0].card as CardNode;
  const allowTaskVal = callbacks(card).find(v => v.c === "allow_task");
  assert.ok(allowTaskVal, "card must contain allow_task callback button");

  // Hold Paseo response to verify CARD-02: persisted to state.json BEFORE Paseo completes.
  const gate = Promise.withResolvers<unknown>();
  f.paseo.respondResults.push(gate.promise);
  const resp = await f.click(allowTaskVal, { openId: "owner", chatId: "chat", messageId: ap.messageId! }) as CardNode;
  assert.equal(resp.card?.type, "raw");
  const persistedDuringFlight = (await f.savedState()).approvals[0];
  assert.equal(persistedDuringFlight.state, "answering");
  assert.equal(persistedDuringFlight.chosen, "allow_task");

  // Resolve Paseo -> card patches to "已允许，这次不再问".
  gate.resolve({ accepted: true });
  await f.advanceUntil(async () => {
    const st = await f.savedState();
    return st.approvals[0]?.state === "answered" &&
      f.lark.patched.some(p => p.messageId === ap.messageId && (p.card as CardNode).header?.title?.content === "已允许，这次不再问");
  }, "patched to 已允许，这次不再问");
  assert.deepEqual(f.paseo.responds, [{ agentId: "agent", requestId: "r1", response: { behavior: "allow" }, via: "wait" }]);

  // STOP-02: clicking allow_task on a settled/expired card returns settled card with zero extra replies.
  const late = await f.click(allowTaskVal, { openId: "owner", chatId: "chat", messageId: ap.messageId! }) as CardNode;
  assert.equal(late.card?.data?.header?.title?.content, "已允许，这次不再问");
  assert.equal(f.paseo.responds.length, 1);
});

test("C-11 same task auto-allows matching program with diagnostic log and asks for different program", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const f = await setupLegacy(t);
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "npm test")]);
  await f.emit("m-c11");
  await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "open", "r1 open");
  const ap1 = (await f.savedState()).approvals[0];

  await f.click({ fb: 1, a: ap1.id, n: ap1.nonce, c: "allow_task" }, { openId: "owner", chatId: "chat", messageId: ap1.messageId! });
  await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "answered", "r1 answered");
  assert.equal(f.approvalSent().length, 1);

  // Next request in same task: npm run build -> auto-allowed without sending card!
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r2", "npm run build --token=xyz")]);
  await f.advanceUntil(() => f.paseo.responds.some(r => r.requestId === "r2"), "r2 auto-allowed");
  assert.equal(f.approvalSent().length, 1, "must not send card for auto-allowed npm run build");
  assert.deepEqual(f.paseo.responds.find(r => r.requestId === "r2")?.response, { behavior: "allow" });
  const diag = warn.mock.calls.filter(c => (c.arguments[2] as Record<string, unknown>)?.operation === "approval.autoAllow");
  assert.equal(diag.length, 1);
  assert.equal((diag[0].arguments[2] as Record<string, unknown>).jobId, "m-c11");
  assert.equal((diag[0].arguments[2] as Record<string, unknown>).actionType, "shell");
  assert.equal((diag[0].arguments[2] as Record<string, unknown>).target, "npm");
  assert.equal(JSON.stringify(diag[0].arguments).includes("npm run build"), false);

  // Different program in same task: curl -> sends confirmation card!
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r3", "curl https://example.com")]);
  await f.advanceUntil(() => f.approvalSent().length === 2, "curl card sent");
  assert.equal(f.paseo.responds.some(r => r.requestId === "r3"), false);
});

test("C-12 high-risk command still sends confirmation card even after allow_task in same task", async t => {
  const f = await setupLegacy(t);
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "git status")]);
  await f.emit("m-c12");
  await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "open", "r1 open");
  const ap1 = (await f.savedState()).approvals[0];

  await f.click({ fb: 1, a: ap1.id, n: ap1.nonce, c: "allow_task" }, { openId: "owner", chatId: "chat", messageId: ap1.messageId! });
  await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "answered", "r1 answered");

  // Same program (git) but high-risk (git push -f) MUST NOT auto-allow!
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r2", "git push -f origin main")]);
  await f.advanceUntil(() => f.approvalSent().length === 2, "git push -f card sent");
  assert.equal(f.paseo.responds.some(r => r.requestId === "r2"), false);
  const pushCard = f.approvalSent()[1].card as CardNode;
  assert.ok(pushCard.body.elements[0].content.includes("<text_tag color='red'>高风险</text_tag>"));
  assert.equal(callbacks(pushCard).some(v => v.c === "allow_task"), false);

  // High-risk command rm -rf dist AND git status && rm -rf dist must also ask!
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r3", "rm -rf dist")]);
  await f.advanceUntil(() => f.approvalSent().length === 3, "rm -rf card sent");
  assert.equal(f.paseo.responds.some(r => r.requestId === "r3"), false);
  const rmCard = f.approvalSent()[2].card as CardNode;
  assert.ok(rmCard.body.elements[0].content.includes("<text_tag color='red'>高风险</text_tag>"));
  assert.equal(callbacks(rmCard).some(v => v.c === "allow_task"), false);

  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r4", "git status && rm -rf dist")]);
  await f.advanceUntil(() => f.approvalSent().length === 4, "chained rm -rf card sent");
  assert.equal(f.paseo.responds.some(r => r.requestId === "r4"), false);
});

test("C-13 edit inside cwd auto-allows another edit inside cwd; edit outside cwd still asks with high risk", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const f = await setupLegacy(t, { cwd: "D:\\Work\\daily" });
  f.paseo.pendingPermissionsByAgent.set("agent", [editReq("e1", "D:\\Work\\daily\\src\\a.ts", "edit")]);
  await f.emit("m-c13");
  await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "open", "e1 open");
  const ap1 = (await f.savedState()).approvals[0];

  await f.click({ fb: 1, a: ap1.id, n: ap1.nonce, c: "allow_task" }, { openId: "owner", chatId: "chat", messageId: ap1.messageId! });
  await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "answered", "e1 answered");

  // Another edit inside cwd (long path > 80 chars to verify 80-char diagnostic truncation) -> auto-allowed!
  const longPath = "D:\\Work\\daily\\" + "sub/".repeat(25) + "b.ts";
  f.paseo.pendingPermissionsByAgent.set("agent", [editReq("e2", longPath, "edit")]);
  await f.advanceUntil(() => f.paseo.responds.some(r => r.requestId === "e2"), "e2 auto-allowed");
  assert.equal(f.approvalSent().length, 1);
  const diag = warn.mock.calls.filter(c => (c.arguments[2] as Record<string, unknown>)?.operation === "approval.autoAllow");
  assert.equal(diag.length, 1);
  assert.ok(String((diag[0].arguments[2] as Record<string, unknown>).target).length <= 80);

  // Edit outside cwd -> sends high-risk confirmation card!
  f.paseo.pendingPermissionsByAgent.set("agent", [editReq("e3", "D:\\Work\\other\\c.ts", "edit")]);
  await f.advanceUntil(() => f.approvalSent().length === 2, "outside edit card sent");
  assert.equal(f.paseo.responds.some(r => r.requestId === "e3"), false);
  const outCard = f.approvalSent()[1].card as CardNode;
  assert.ok(outCard.body.elements[0].content.includes("<text_tag color='red'>高风险</text_tag>"));
  assert.equal(callbacks(outCard).some(v => v.c === "allow_task"), false);
});

test("C-14 auto-allow clears after task end, stop, error, rebind, and plugin restart", async t => {
  await t.test("C-14a task ends normally -> next task asks again", async st => {
    const f = await setupLegacy(st);
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "npm test")]);
    await f.emit("m-end-1");
    await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "open", "r1 open");
    const ap1 = (await f.savedState()).approvals[0];
    await f.click({ fb: 1, a: ap1.id, n: ap1.nonce, c: "allow_task" }, { openId: "owner", chatId: "chat", messageId: ap1.messageId! });
    await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "answered", "r1 answered");

    f.paseo.append("agent", "m-end-1", { type: "assistant_message", text: "Finished 1" });
    f.paseo.finish = "idle";
    await f.advanceUntil(() => f.replySent("m-end-1").length === 1, "task 1 finished");

    f.paseo.finish = "permission";
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r2", "npm run build")]);
    await f.emit("m-end-2");
    await f.advanceUntil(() => f.approvalSent().length === 2, "task 2 must send confirmation card");
    assert.equal(f.paseo.responds.some(r => r.requestId === "r2"), false);
  });

  await t.test("C-14b task stopped -> next task asks again", async st => {
    const f = await setupLegacy(st);
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "npm test")]);
    await f.emit("m-stop-1");
    await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "open", "r1 open");
    const ap1 = (await f.savedState()).approvals[0];
    await f.click({ fb: 1, a: ap1.id, n: ap1.nonce, c: "allow_task" }, { openId: "owner", chatId: "chat", messageId: ap1.messageId! });
    await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "answered", "r1 answered");

    // User sends stop command "停止"
    await f.lark.invoke(wireEvent({
      sender: { sender_id: { open_id: "owner" }, sender_type: "user" },
      message: { message_id: "m-stop-cmd", chat_id: "chat", chat_type: "group", message_type: "text",
        create_time: String(Date.parse(f.clock.now())), content: JSON.stringify({ text: "停止" }) },
    }));
    await f.advanceUntil(async () => !!(await f.savedState()).jobs.find(j => j.id === "m-stop-1")?.stoppedAt, "job 1 stopped");

    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r2", "npm run build")]);
    await f.emit("m-stop-2");
    await f.advanceUntil(() => f.approvalSent().length === 2, "after stop, next task asks again");
    assert.equal(f.paseo.responds.some(r => r.requestId === "r2"), false);
  });

  await t.test("C-14c task errors -> next task asks again", async st => {
    const f = await setupLegacy(st);
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "npm test")]);
    await f.emit("m-err-1");
    await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "open", "r1 open");
    const ap1 = (await f.savedState()).approvals[0];
    await f.click({ fb: 1, a: ap1.id, n: ap1.nonce, c: "allow_task" }, { openId: "owner", chatId: "chat", messageId: ap1.messageId! });
    await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "answered", "r1 answered");

    f.paseo.finish = "error";
    await f.advanceUntil(() => f.replySent("m-err-1").length === 1, "task 1 errored out");

    f.paseo.finish = "permission";
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r2", "npm run build")]);
    await f.emit("m-err-2");
    await f.advanceUntil(() => f.approvalSent().length === 2, "after error, next task asks again");
    assert.equal(f.paseo.responds.some(r => r.requestId === "r2"), false);
  });

  await t.test("C-14d chat rebind -> subsequent request asks again", async st => {
    const f = await setupLegacy(st);
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "npm test")]);
    await f.emit("m-rebind-1");
    await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "open", "r1 open");
    const ap1 = (await f.savedState()).approvals[0];
    await f.click({ fb: 1, a: ap1.id, n: ap1.nonce, c: "allow_task" }, { openId: "owner", chatId: "chat", messageId: ap1.messageId! });
    await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "answered", "r1 answered");

    // Unbind chat via pairing.remove, then re-bind (simulating rebind).
    await f.runtime.pairing.remove("chat");
    const { pairCode } = await f.runtime.pairing.create("agent");
    await f.lark.invoke(wireEvent({
      sender: { sender_id: { open_id: "owner" }, sender_type: "user" },
      message: { message_id: "m-pair", chat_id: "chat", chat_type: "group", message_type: "text",
        create_time: "1700000002000", content: JSON.stringify({ text: pairCode }) },
    }));
    await f.advanceUntil(async () => (await f.savedState()).bindings.some(b => b.chatId === "chat"), "rebound");

    // Advance clock: old job must NOT auto-allow r2 after rebind; then start a new task on the new binding.
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r2", "npm run build")]);
    await f.advanceUntil(() => f.replySent("m-rebind-1").length === 1, "old job ends via attention fallback after rebind");
    assert.equal(f.paseo.responds.some(r => r.requestId === "r2"), false);

    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r3", "npm run build")]);
    await f.emit("m-rebind-2", "after rebind");
    await f.advanceUntil(() => f.approvalSent().length === 2, "after rebind, npm run build asks again");
    assert.equal(f.paseo.responds.some(r => r.requestId === "r3"), false);
  });

  await t.test("C-14e plugin restart clears in-memory auto-allow and degrades gracefully", async st => {
    const f = await setupLegacy(st);
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "npm test")]);
    await f.emit("m-restart-1");
    await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "open", "r1 open");
    const ap1 = (await f.savedState()).approvals[0];
    await f.click({ fb: 1, a: ap1.id, n: ap1.nonce, c: "allow_task" }, { openId: "owner", chatId: "chat", messageId: ap1.messageId! });
    await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "answered", "r1 answered");

    await f.restart();
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r2", "npm run build")]);
    await f.advanceUntil(() => f.approvalSent().length === 2, "after restart, npm run build asks again");
    assert.equal(f.paseo.responds.some(r => r.requestId === "r2"), false);
  });
});

test("C-15 two role bots and two tasks of the same bot do not leak auto-allow to each other", async t => {
  const botA = await setupRoleBot(t, { appId: "cli_0000000000000101", agentId: "agent-a", cwd: "D:\\Work\\a" });
  const botB = await setupRoleBot(t, { appId: "cli_0000000000000102", agentId: "agent-b", cwd: "D:\\Work\\b" });

  botA.paseo.pendingPermissionsByAgent.set("agent-a", [shellReq("ra1", "npm test", "D:\\Work\\a")]);
  await botA.sendMsg("msg-a1");
  await botA.advanceUntil(() => botA.approvalSent().length === 1 && botA.storage.state.get().approvals[0]?.state === "open", "botA card open");
  const apA = botA.storage.state.get().approvals[0];

  await botA.click({ fb: 1, a: apA.id, n: apA.nonce, c: "allow_task" }, apA.messageId!);
  await botA.advanceUntil(() => botA.storage.state.get().approvals[0]?.state === "answered", "botA answered");

  // Bot B receives npm run build -> must still send confirmation card!
  botB.paseo.pendingPermissionsByAgent.set("agent-b", [shellReq("rb1", "npm run build", "D:\\Work\\b")]);
  await botB.sendMsg("msg-b1");
  await botB.advanceUntil(() => botB.approvalSent().length === 1, "botB must still ask");
  assert.equal(botB.paseo.responds.length, 0);

  // Bot A receives npm run build in same task -> auto-allowed!
  botA.paseo.pendingPermissionsByAgent.set("agent-a", [shellReq("ra2", "npm run build", "D:\\Work\\a")]);
  await botA.advanceUntil(() => botA.paseo.responds.some(r => r.requestId === "ra2"), "botA auto-allowed in same task");
  assert.equal(botA.approvalSent().length, 1);

  // Bot A finishes task 1 and starts task 2 -> npm run lint asks again!
  botA.paseo.append("agent-a", botA.storage.state.get().jobs[0].requestKey!, { type: "assistant_message", text: "Done A1" });
  botA.paseo.finish = "idle";
  await botA.advanceUntil(() => botA.storage.state.get().jobs[0].reply?.state === "sent", "botA task 1 done");

  botA.paseo.finish = "permission";
  botA.paseo.pendingPermissionsByAgent.set("agent-a", [shellReq("ra3", "npm run lint", "D:\\Work\\a")]);
  await botA.sendMsg("msg-a2", "second task");
  await botA.advanceUntil(() => botA.approvalSent().length === 2, "botA task 2 asks again");
  assert.equal(botA.paseo.responds.some(r => r.requestId === "ra3"), false);
});

test("C-16 non-owner clicking allow_task gets forbidden toast with zero reply and zero auto-allow", async t => {
  const f = await setupLegacy(t);
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "npm test")]);
  await f.emit("m-c16");
  await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "open", "r1 open");
  const ap = (await f.savedState()).approvals[0];

  const resp = await f.click(
    { fb: 1, a: ap.id, n: ap.nonce, c: "allow_task" },
    { openId: "stranger", chatId: "chat", messageId: ap.messageId! },
  );
  assert.deepEqual(resp, { toast: { type: "error", content: zhCN.approvalForbidden } });
  assert.equal(f.paseo.responds.length, 0);
  const current = (await f.savedState()).approvals[0];
  assert.equal(current.state, "open");
  assert.equal(current.chosen, null);

  // Subsequent same-kind request must still ask.
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "npm test"), shellReq("r2", "npm run build")]);
  await f.advanceUntil(() => f.approvalSent().length === 2, "r2 still asks after forbidden click");
  assert.equal(f.paseo.responds.length, 0);
});

test("C-17 failed Paseo reply on allow_task does not record auto-allow and falls back to retry card", async t => {
  const f = await setupLegacy(t);
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "npm test")]);
  await f.emit("m-c17");
  await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "open", "r1 open");
  const ap = (await f.savedState()).approvals[0];

  // Fail all 3 attempts with transient error -> returns to open with retry note.
  f.paseo.respondResults.push(new Error("boom 1"), new Error("boom 2"), new Error("boom 3"));
  await f.click({ fb: 1, a: ap.id, n: ap.nonce, c: "allow_task" }, { openId: "owner", chatId: "chat", messageId: ap.messageId! });
  await f.advanceUntil(async () => {
    const cur = (await f.savedState()).approvals[0];
    return cur?.state === "open" && cur.note === "retry";
  }, "reverted to open with retry");

  assert.equal(f.lark.patched.some(p => JSON.stringify(p.card).includes("已允许，这次不再问")), false);
  // Subsequent same-kind request must NOT auto-allow!
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "npm test"), shellReq("r2", "npm run build")]);
  await f.advanceUntil(() => f.approvalSent().length === 2, "r2 must still send card");
  assert.equal(f.paseo.responds.some(r => r.requestId === "r2"), false);
});

test("C-18 double-clicking allow_task only replies to Paseo once", async t => {
  const f = await setupLegacy(t);
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "npm test")]);
  await f.emit("m-c18");
  await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "open", "r1 open");
  const ap = (await f.savedState()).approvals[0];

  const gate = Promise.withResolvers<unknown>();
  f.paseo.respondResults.push(gate.promise);
  const val = { fb: 1, a: ap.id, n: ap.nonce, c: "allow_task" };
  const opts = { openId: "owner", chatId: "chat", messageId: ap.messageId! };
  const [first, second] = await Promise.all([f.click(val, opts), f.click(val, opts)]);
  assert.ok((first as CardNode).card);
  assert.ok((second as CardNode).card);

  gate.resolve({ accepted: true });
  await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "answered", "r1 answered");
  assert.equal(f.paseo.responds.length, 1);
});

test("C-19 provider suggestions and allow_always actions are never forwarded in allow_task or auto-allow replies", async t => {
  const f = await setupLegacy(t);
  const withSuggestions = {
    ...shellReq("r1", "npm test"),
    suggestions: [{ type: "addRules", destination: "userSettings", rules: [{ toolName: "Bash" }] }],
    actions: [
      { id: "allow_once", label: "Allow once", behavior: "allow" },
      { id: "allow_always", label: "Allow always", behavior: "allow" },
      { id: "reject_once", label: "Deny", behavior: "deny" },
    ],
  };
  f.paseo.pendingPermissionsByAgent.set("agent", [withSuggestions]);
  await f.emit("m-c19");
  await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "open", "r1 open");
  const ap = (await f.savedState()).approvals[0];

  await f.click({ fb: 1, a: ap.id, n: ap.nonce, c: "allow_task" }, { openId: "owner", chatId: "chat", messageId: ap.messageId! });
  await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "answered", "r1 answered");
  assert.deepEqual(f.paseo.responds[0].response, { behavior: "allow" });

  f.paseo.pendingPermissionsByAgent.set("agent", [{ ...withSuggestions, id: "r2", detail: { type: "shell", command: "npm run build", cwd: "D:\\Work\\daily" } }]);
  await f.advanceUntil(() => f.paseo.responds.length === 2, "r2 auto-allowed");
  assert.deepEqual(f.paseo.responds[1].response, { behavior: "allow" });
});

test("C-20 end-to-end English locale approval card and allowed-task result card", async t => {
  const f = await setupLegacy(t, { locale: "en", cwd: "D:\\Work\\daily" });
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "npm test")]);
  await f.emit("m-c20");
  await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "open", "en card open");

  const card = f.approvalSent()[0].card as CardNode;
  assert.equal(card.header.title.content, en.approvalTitleTool);
  assert.equal(card.body.elements[0].content, "**Run a command** <text_tag color='orange'>Medium risk</text_tag>");
  assert.equal(card.body.elements[2].text.content, "Running in “daily”");
  assert.equal(card.body.elements[4].text.content, "Allow for this task");
  assert.equal(card.body.elements[5].text.content, "Similar actions in this task won’t ask again");

  const ap = (await f.savedState()).approvals[0];
  await f.click({ fb: 1, a: ap.id, n: ap.nonce, c: "allow_task" }, { openId: "owner", chatId: "chat", messageId: ap.messageId! });
  await f.advanceUntil(async () => {
    const st = await f.savedState();
    return st.approvals[0]?.state === "answered" &&
      f.lark.patched.some(p => p.messageId === ap.messageId && (p.card as CardNode).header?.title?.content === "Allowed for this task");
  }, "en allowed-task patched");
});
