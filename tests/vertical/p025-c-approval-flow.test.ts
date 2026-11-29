// P025-C: vertical end-to-end tests for "allow for this task" (F) and confirmation cards (7) across both runtimes.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test, { after, before, type TestContext } from "node:test";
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
import { readJsonIfPresent } from "../helpers/wait.ts";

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

let defaultShellRoot = "";
let defaultShellCwd = "";
before(async () => {
  defaultShellRoot = await mkdtemp(join(tmpdir(), "p025c-daily-"));
  defaultShellCwd = join(defaultShellRoot, "daily");
  await mkdir(defaultShellCwd);
});
after(async () => {
  if (defaultShellRoot) await rm(defaultShellRoot, { recursive: true, force: true });
});

function shellReq(id: string, command: string, cwd = defaultShellCwd, extra: Record<string, unknown> = {}) {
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

async function setupLegacy(t: TestContext, opts: { locale?: "zh-CN" | "en"; cwd?: string | null; isLocal?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "p025c-legacy-"));
  const clock = new FakeClock();
  const paseo = new FakePaseo(clock);
  const botCwd = "cwd" in opts ? opts.cwd : defaultShellCwd;
  let stopBusy = true;
  let activeTurnId: string | null = null;
  (paseo as any).agentInfo = async () => ({ archived: false, cwd: botCwd, ...(opts.isLocal === undefined ? {} : { isLocal: opts.isLocal }) });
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
    while (performance.now() < end) {
      if (await cond()) return;
      clock.advance(0);
      await delay(20);
    }
    assert.ok(await cond(), label);
  }
  async function advanceUntil(cond: () => boolean | Promise<boolean>, label: string, maxSteps = 40) {
    for (let i = 0; i < maxSteps; i++) {
      if (await cond()) return;
      clock.advance(1000);
      await delay(20);
    }
    assert.ok(await cond(), label);
  }
  const statePath = join(root, "state.json");
  const savedState = async () => JSON.parse(await readFile(statePath, "utf8")) as PluginState;
  const savedStateIfPresent = () => readJsonIfPresent<PluginState>(statePath);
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
    root, clock, paseo, lark, until, advanceUntil, savedState, savedStateIfPresent, approvalSent, replySent, emit, click,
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
  await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "open", "card open");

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
    const st = await f.savedStateIfPresent();
    return st?.approvals[0]?.state === "answered" &&
      f.lark.patched.some(p => p.messageId === ap.messageId && (p.card as CardNode).header?.title?.content === "已允许，这次不再问");
  }, "patched to 已允许，这次不再问");
  assert.deepEqual(f.paseo.responds, [{ agentId: "agent", requestId: "r1", response: { behavior: "allow" }, via: "wait" }]);

  // STOP-02: clicking allow_task on a settled/expired card returns settled card with zero extra replies.
  const late = await f.click(allowTaskVal, { openId: "owner", chatId: "chat", messageId: ap.messageId! }) as CardNode;
  assert.equal(late.card?.data?.header?.title?.content, "已允许，这次不再问");
  assert.equal(f.paseo.responds.length, 1);
});

test("C-11 same task auto-allows exact matching command with diagnostic log and asks for different command", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const f = await setupLegacy(t);
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "npm test -- --token=xyz")]);
  await f.emit("m-c11");
  await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "open", "r1 open");
  const ap1 = (await f.savedState()).approvals[0];

  await f.click({ fb: 1, a: ap1.id, n: ap1.nonce, c: "allow_task" }, { openId: "owner", chatId: "chat", messageId: ap1.messageId! });
  await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "answered", "r1 answered");
  assert.equal(f.approvalSent().length, 1);

  // Next request in same task: exact same command -> auto-allowed without sending card!
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r2", "npm test -- --token=xyz")]);
  await f.advanceUntil(() => f.paseo.responds.some(r => r.requestId === "r2"), "r2 auto-allowed");
  assert.equal(f.approvalSent().length, 1, "must not send card for auto-allowed exact npm test");
  assert.deepEqual(f.paseo.responds.find(r => r.requestId === "r2")?.response, { behavior: "allow" });
  const diag = warn.mock.calls.filter(c => (c.arguments[2] as Record<string, unknown>)?.operation === "approval.autoAllow");
  assert.equal(diag.length, 1);
  assert.equal((diag[0].arguments[2] as Record<string, unknown>).jobId, "m-c11");
  assert.equal((diag[0].arguments[2] as Record<string, unknown>).actionType, "shell");
  assert.equal((diag[0].arguments[2] as Record<string, unknown>).target, "npm");
  assert.equal(JSON.stringify(diag[0].arguments).includes("token=xyz"), false);

  // Different args or program in same task -> sends confirmation card!
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r3", "npm test -- --watch")]);
  await f.advanceUntil(() => f.approvalSent().length === 2, "different npm args card sent");
  assert.equal(f.paseo.responds.some(r => r.requestId === "r3"), false);
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r4", "curl https://example.com")]);
  await f.advanceUntil(() => f.approvalSent().length === 3, "curl card sent");
  assert.equal(f.paseo.responds.some(r => r.requestId === "r4"), false);
});

test("C-12 high-risk command still sends confirmation card even after allow_task in same task", async t => {
  const f = await setupLegacy(t);
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "git status")]);
  await f.emit("m-c12");
  await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "open", "r1 open");
  const ap1 = (await f.savedState()).approvals[0];

  await f.click({ fb: 1, a: ap1.id, n: ap1.nonce, c: "allow_task" }, { openId: "owner", chatId: "chat", messageId: ap1.messageId! });
  await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "answered", "r1 answered");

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
  const fixtureRoot = await mkdtemp(join(tmpdir(), "p025c-c13-"));
  t.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  const cwd = join(fixtureRoot, "daily");
  const outside = join(fixtureRoot, "other");
  await mkdir(cwd);
  await mkdir(outside);
  const f = await setupLegacy(t, { cwd });
  f.paseo.pendingPermissionsByAgent.set("agent", [editReq("e1", join(cwd, "src", "a.ts"), "edit")]);
  await f.emit("m-c13");
  await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "open", "e1 open");
  const ap1 = (await f.savedState()).approvals[0];

  await f.click({ fb: 1, a: ap1.id, n: ap1.nonce, c: "allow_task" }, { openId: "owner", chatId: "chat", messageId: ap1.messageId! });
  await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "answered", "e1 answered");

  // Another edit inside cwd (long path > 80 chars to verify 80-char diagnostic truncation) -> auto-allowed!
  const longPath = join(cwd, ...Array.from({ length: 20 }, (_, i) => "sub" + i), "b.ts");
  f.paseo.pendingPermissionsByAgent.set("agent", [editReq("e2", longPath, "edit")]);
  await f.advanceUntil(() => f.paseo.responds.some(r => r.requestId === "e2"), "e2 auto-allowed");
  assert.equal(f.approvalSent().length, 1);
  const diag = warn.mock.calls.filter(c => (c.arguments[2] as Record<string, unknown>)?.operation === "approval.autoAllow");
  assert.equal(diag.length, 1);
  const loggedTarget = String((diag[0].arguments[2] as Record<string, unknown>).target);
  assert.equal(loggedTarget.includes("b.ts"), false, "long target path must be truncated in diagnostic log");
  // Raw target is capped at 80 chars; logDiagnostic redacts the OS username to "[redacted]", which may widen slightly.
  assert.ok(loggedTarget.replace("[redacted]", "u").length <= 80);

  // Edit outside cwd -> sends high-risk confirmation card!
  f.paseo.pendingPermissionsByAgent.set("agent", [editReq("e3", join(outside, "c.ts"), "edit")]);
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
    await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "open", "r1 open");
    const ap1 = (await f.savedState()).approvals[0];
    await f.click({ fb: 1, a: ap1.id, n: ap1.nonce, c: "allow_task" }, { openId: "owner", chatId: "chat", messageId: ap1.messageId! });
    await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "answered", "r1 answered");

    f.paseo.append("agent", "m-end-1", { type: "assistant_message", text: "Finished 1" });
    f.paseo.finish = "idle";
    await f.advanceUntil(() => f.replySent("m-end-1").length === 1, "task 1 finished");

    f.paseo.finish = "permission";
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r2", "npm test")]);
    await f.emit("m-end-2");
    await f.advanceUntil(() => f.approvalSent().length === 2, "task 2 must send confirmation card");
    assert.equal(f.paseo.responds.some(r => r.requestId === "r2"), false);
  });

  await t.test("C-14b task stopped -> next task asks again", async st => {
    const f = await setupLegacy(st);
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "npm test")]);
    await f.emit("m-stop-1");
    await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "open", "r1 open");
    const ap1 = (await f.savedState()).approvals[0];
    await f.click({ fb: 1, a: ap1.id, n: ap1.nonce, c: "allow_task" }, { openId: "owner", chatId: "chat", messageId: ap1.messageId! });
    await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "answered", "r1 answered");

    // User sends stop command "停止"
    await f.lark.invoke(wireEvent({
      sender: { sender_id: { open_id: "owner" }, sender_type: "user" },
      message: { message_id: "m-stop-cmd", chat_id: "chat", chat_type: "group", message_type: "text",
        create_time: String(Date.parse(f.clock.now())), content: JSON.stringify({ text: "停止" }) },
    }));
    await f.advanceUntil(async () => !!(await f.savedStateIfPresent())?.jobs.find(j => j.id === "m-stop-1")?.stoppedAt, "job 1 stopped");

    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r2", "npm test")]);
    await f.emit("m-stop-2");
    await f.advanceUntil(() => f.approvalSent().length === 2, "after stop, next task asks again");
    assert.equal(f.paseo.responds.some(r => r.requestId === "r2"), false);
  });

  await t.test("C-14c task errors -> next task asks again", async st => {
    const f = await setupLegacy(st);
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "npm test")]);
    await f.emit("m-err-1");
    await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "open", "r1 open");
    const ap1 = (await f.savedState()).approvals[0];
    await f.click({ fb: 1, a: ap1.id, n: ap1.nonce, c: "allow_task" }, { openId: "owner", chatId: "chat", messageId: ap1.messageId! });
    await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "answered", "r1 answered");

    f.paseo.finish = "error";
    await f.advanceUntil(() => f.replySent("m-err-1").length === 1, "task 1 errored out");

    f.paseo.finish = "permission";
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r2", "npm test")]);
    await f.emit("m-err-2");
    await f.advanceUntil(() => f.approvalSent().length === 2, "after error, next task asks again");
    assert.equal(f.paseo.responds.some(r => r.requestId === "r2"), false);
  });

  await t.test("C-14d chat rebind -> subsequent request asks again", async st => {
    const f = await setupLegacy(st);
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "npm test")]);
    await f.emit("m-rebind-1");
    await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "open", "r1 open");
    const ap1 = (await f.savedState()).approvals[0];
    await f.click({ fb: 1, a: ap1.id, n: ap1.nonce, c: "allow_task" }, { openId: "owner", chatId: "chat", messageId: ap1.messageId! });
    await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "answered", "r1 answered");

    // Unbind chat via pairing.remove, then re-bind (simulating rebind).
    await f.runtime.pairing.remove("chat");
    const { pairCode } = await f.runtime.pairing.create("agent");
    await f.lark.invoke(wireEvent({
      sender: { sender_id: { open_id: "owner" }, sender_type: "user" },
      message: { message_id: "m-pair", chat_id: "chat", chat_type: "group", message_type: "text",
        create_time: "1700000002000", content: JSON.stringify({ text: pairCode }) },
    }));
    await f.advanceUntil(async () => (await f.savedStateIfPresent())?.bindings.some(b => b.chatId === "chat") ?? false, "rebound");

    // Advance clock: old job must NOT auto-allow r2 after rebind; then start a new task on the new binding.
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r2", "npm test")]);
    await f.advanceUntil(() => f.replySent("m-rebind-1").length === 1, "old job ends via attention fallback after rebind");
    assert.equal(f.paseo.responds.some(r => r.requestId === "r2"), false);

    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r3", "npm test")]);
    await f.emit("m-rebind-2", "after rebind");
    await f.advanceUntil(() => f.approvalSent().length === 2, "after rebind, npm test asks again");
    assert.equal(f.paseo.responds.some(r => r.requestId === "r3"), false);
  });

  await t.test("C-14e plugin restart clears in-memory auto-allow and degrades gracefully", async st => {
    const f = await setupLegacy(st);
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "npm test")]);
    await f.emit("m-restart-1");
    await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "open", "r1 open");
    const ap1 = (await f.savedState()).approvals[0];
    await f.click({ fb: 1, a: ap1.id, n: ap1.nonce, c: "allow_task" }, { openId: "owner", chatId: "chat", messageId: ap1.messageId! });
    await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "answered", "r1 answered");

    await f.restart();
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r2", "npm test")]);
    await f.advanceUntil(() => f.approvalSent().length === 2, "after restart, npm test asks again");
    assert.equal(f.paseo.responds.some(r => r.requestId === "r2"), false);
  });
});

test("C-15 two role bots and two tasks of the same bot do not leak auto-allow to each other", async t => {
  const dirRoot = await mkdtemp(join(tmpdir(), "p025c-c15-"));
  t.after(() => rm(dirRoot, { recursive: true, force: true }));
  const cwdA = join(dirRoot, "a");
  const cwdB = join(dirRoot, "b");
  await mkdir(cwdA);
  await mkdir(cwdB);
  const botA = await setupRoleBot(t, { appId: "cli_0000000000000101", agentId: "agent-a", cwd: cwdA });
  const botB = await setupRoleBot(t, { appId: "cli_0000000000000102", agentId: "agent-b", cwd: cwdB });

  botA.paseo.pendingPermissionsByAgent.set("agent-a", [shellReq("ra1", "npm test", cwdA)]);
  await botA.sendMsg("msg-a1");
  await botA.advanceUntil(() => botA.approvalSent().length === 1 && botA.storage.state.get().approvals[0]?.state === "open", "botA card open");
  const apA = botA.storage.state.get().approvals[0];

  await botA.click({ fb: 1, a: apA.id, n: apA.nonce, c: "allow_task" }, apA.messageId!);
  await botA.advanceUntil(() => botA.storage.state.get().approvals[0]?.state === "answered", "botA answered");

  // Bot B receives npm test -> must still send confirmation card!
  botB.paseo.pendingPermissionsByAgent.set("agent-b", [shellReq("rb1", "npm test", cwdB)]);
  await botB.sendMsg("msg-b1");
  await botB.advanceUntil(() => botB.approvalSent().length === 1, "botB must still ask");
  assert.equal(botB.paseo.responds.length, 0);

  // Bot A receives exact npm test in same task -> auto-allowed!
  botA.paseo.pendingPermissionsByAgent.set("agent-a", [shellReq("ra2", "npm test", cwdA)]);
  await botA.advanceUntil(() => botA.paseo.responds.some(r => r.requestId === "ra2"), "botA auto-allowed in same task");
  assert.equal(botA.approvalSent().length, 1);

  // Bot A finishes task 1 and starts task 2 -> npm test asks again!
  botA.paseo.append("agent-a", botA.storage.state.get().jobs[0].requestKey!, { type: "assistant_message", text: "Done A1" });
  botA.paseo.finish = "idle";
  await botA.advanceUntil(() => botA.storage.state.get().jobs[0].reply?.state === "sent", "botA task 1 done");

  botA.paseo.finish = "permission";
  botA.paseo.pendingPermissionsByAgent.set("agent-a", [shellReq("ra3", "npm test", cwdA)]);
  await botA.sendMsg("msg-a2", "second task");
  await botA.advanceUntil(() => botA.approvalSent().length === 2, "botA task 2 asks again");
  assert.equal(botA.paseo.responds.some(r => r.requestId === "ra3"), false);
});

test("C-16 non-owner clicking allow_task gets forbidden toast with zero reply and zero auto-allow", async t => {
  const f = await setupLegacy(t);
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "npm test")]);
  await f.emit("m-c16");
  await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "open", "r1 open");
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
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "npm test"), shellReq("r2", "npm test")]);
  await f.advanceUntil(() => f.approvalSent().length === 2, "r2 still asks after forbidden click");
  assert.equal(f.paseo.responds.length, 0);
});

test("C-17 failed Paseo reply on allow_task does not record auto-allow and falls back to retry card", async t => {
  const f = await setupLegacy(t);
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "npm test")]);
  await f.emit("m-c17");
  await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "open", "r1 open");
  const ap = (await f.savedState()).approvals[0];

  // Fail all 3 attempts with transient error -> returns to open with retry note.
  f.paseo.respondResults.push(new Error("boom 1"), new Error("boom 2"), new Error("boom 3"));
  await f.click({ fb: 1, a: ap.id, n: ap.nonce, c: "allow_task" }, { openId: "owner", chatId: "chat", messageId: ap.messageId! });
  await f.advanceUntil(async () => {
    const cur = (await f.savedStateIfPresent())?.approvals[0];
    return cur?.state === "open" && cur.note === "retry";
  }, "reverted to open with retry");

  assert.equal(f.lark.patched.some(p => JSON.stringify(p.card).includes("已允许，这次不再问")), false);
  // Subsequent same-kind request must NOT auto-allow!
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "npm test"), shellReq("r2", "npm test")]);
  await f.advanceUntil(() => f.approvalSent().length === 2, "r2 must still send card");
  assert.equal(f.paseo.responds.some(r => r.requestId === "r2"), false);
});

test("C-18 double-clicking allow_task only replies to Paseo once", async t => {
  const f = await setupLegacy(t);
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "npm test")]);
  await f.emit("m-c18");
  await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "open", "r1 open");
  const ap = (await f.savedState()).approvals[0];

  const gate = Promise.withResolvers<unknown>();
  f.paseo.respondResults.push(gate.promise);
  const val = { fb: 1, a: ap.id, n: ap.nonce, c: "allow_task" };
  const opts = { openId: "owner", chatId: "chat", messageId: ap.messageId! };
  const [first, second] = await Promise.all([f.click(val, opts), f.click(val, opts)]);
  assert.ok((first as CardNode).card);
  assert.ok((second as CardNode).card);

  gate.resolve({ accepted: true });
  await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "answered", "r1 answered");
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
  await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "open", "r1 open");
  const ap = (await f.savedState()).approvals[0];

  await f.click({ fb: 1, a: ap.id, n: ap.nonce, c: "allow_task" }, { openId: "owner", chatId: "chat", messageId: ap.messageId! });
  await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "answered", "r1 answered");
  assert.deepEqual(f.paseo.responds[0].response, { behavior: "allow" });

  f.paseo.pendingPermissionsByAgent.set("agent", [{ ...withSuggestions, id: "r2", detail: { type: "shell", command: "npm test", cwd: defaultShellCwd } }]);
  await f.advanceUntil(() => f.paseo.responds.length === 2, "r2 auto-allowed");
  assert.deepEqual(f.paseo.responds[1].response, { behavior: "allow" });
});

test("C-20 end-to-end English locale approval card and allowed-task result card", async t => {
  const f = await setupLegacy(t, { locale: "en", cwd: defaultShellCwd });
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r1", "npm test")]);
  await f.emit("m-c20");
  await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "open", "en card open");

  const card = f.approvalSent()[0].card as CardNode;
  assert.equal(card.header.title.content, en.approvalTitleTool);
  assert.equal(card.body.elements[0].content, "**Run a command** <text_tag color='orange'>Medium risk</text_tag>");
  assert.equal(card.body.elements[2].text.content, "Running in “daily”");
  assert.equal(card.body.elements[4].text.content, "Skip for identical command");
  assert.equal(card.body.elements[5].text.content, "Won’t ask again for this exact command in this folder during this task");

  const ap = (await f.savedState()).approvals[0];
  await f.click({ fb: 1, a: ap.id, n: ap.nonce, c: "allow_task" }, { openId: "owner", chatId: "chat", messageId: ap.messageId! });
  await f.advanceUntil(async () => {
    const st = await f.savedStateIfPresent();
    return st?.approvals[0]?.state === "answered" &&
      f.lark.patched.some(p => p.messageId === ap.messageId && (p.card as CardNode).header?.title?.content === "Allowed for this task");
  }, "en allowed-task patched");
});

async function rwGrant(f: Awaited<ReturnType<typeof setupLegacy>>, request: Record<string, unknown>, jobId: string) {
  f.paseo.pendingPermissionsByAgent.set("agent", [request]);
  await f.emit(jobId);
  await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals.some(a => a.requestId === request.id && a.state === "open") ?? false, "grant card open");
  const row = (await f.savedState()).approvals.find(a => a.requestId === request.id)!;
  const card = f.approvalSent().find(s => s.uuid === "ap:" + row.id)?.card as CardNode;
  const val = callbacks(card).find(v => v.c === "allow_task");
  assert.ok(val, "grant card must have allow_task");
  await f.click(val, { openId: "owner", chatId: "chat", messageId: row.messageId! });
  await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals.some(a => a.id === row.id && a.state === "answered") ?? false, "grant answered");
  return { row, val };
}

async function rwObserve(f: Awaited<ReturnType<typeof setupLegacy>>, requestId: string) {
  await f.advanceUntil(
    async () => f.paseo.responds.some(r => r.requestId === requestId) ||
      ((await f.savedStateIfPresent())?.approvals.some(a => a.requestId === requestId && a.state === "open") ?? false),
    "observe " + requestId,
  );
  const row = (await f.savedState()).approvals.find(a => a.requestId === requestId);
  const card = f.approvalSent().find(s => s.uuid === "ap:" + row?.id)?.card as CardNode | undefined;
  return {
    card: !!card,
    color: card?.body.elements[0].content.match(/color='([a-z]+)'/)?.[1] ?? null,
    allowTask: callbacks(card).some(v => v.c === "allow_task"),
    replies: f.paseo.responds.filter(r => r.requestId === requestId).map(r => r.response),
  };
}

test("P025-C-R1 vertical: PowerShell alias ri is high-risk with no allow_task and non-simple/runner commands never auto-allow", async t => {
  await t.test("ri -WhatIf is red high-risk with no allow_task", async st => {
    const f = await setupLegacy(st);
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("ri-whatif", "ri -WhatIf .\\p025-fixture.txt")]);
    await f.emit("m-rw1-r1-a");
    const whatIf = await rwObserve(f, "ri-whatif");
    assert.deepEqual(whatIf, { card: true, color: "red", allowTask: false, replies: [] });
  });

  await t.test("after granting npm test, ri and compound/redirection/runner commands never auto-allow", async st => {
    const f2 = await setupLegacy(st);
    await rwGrant(f2, shellReq("grant-npm", "npm test"), "m-rw1-r1-b");
    for (const [id, cmd, expectedColor, expectedAllowTask] of [
      ["ri-del", "ri .\\p025-fixture.txt", "red", false],
      ["npm-redirect", "npm test > out.txt", "orange", true],
      ["npm-semi", "npm test ; npm run build", "orange", true],
      ["runner-cmd", "C:\\Windows\\System32\\cmd.exe /c echo hi", "orange", true],
      ["runner-npx", "npx --version", "orange", true],
      ["runner-node", "node -e \"console.log(1)\"", "orange", true],
    ] as const) {
      f2.paseo.pendingPermissionsByAgent.set("agent", [shellReq(id, cmd)]);
      const observed = await rwObserve(f2, id);
      assert.deepEqual(observed, { card: true, color: expectedColor, allowTask: expectedAllowTask, replies: [] }, cmd);
    }
  });
});

test("P025-C-R2 vertical: junction symlink escape, nonexistent cwd, and non-local agent are marked high-risk and never auto-allow", async t => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "p025c-r2-fixture-"));
  t.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  const cwd = join(fixtureRoot, "workspace");
  const outside = join(fixtureRoot, "outside");
  await mkdir(cwd);
  await mkdir(outside);
  await symlink(outside, join(cwd, "fixture-link"), "junction");
  assert.equal(relative(cwd, await realpath(join(cwd, "fixture-link"))), join("..", "outside"));

  await t.test("junction escape targets are red high-risk while real inside-cwd new files still auto-allow", async st => {
    const f = await setupLegacy(st, { cwd });
    await rwGrant(f, editReq("grant-inside", join(cwd, "file.txt")), "m-rw1-r2");

    f.paseo.pendingPermissionsByAgent.set("agent", [editReq("linked-edit", join(cwd, "fixture-link", "file.txt"))]);
    assert.deepEqual(await rwObserve(f, "linked-edit"), { card: true, color: "red", allowTask: false, replies: [] });

    f.paseo.pendingPermissionsByAgent.set("agent", [editReq("linked-deep", join(cwd, "fixture-link", "newdir", "nested.txt"))]);
    assert.deepEqual(await rwObserve(f, "linked-deep"), { card: true, color: "red", allowTask: false, replies: [] });

    f.paseo.pendingPermissionsByAgent.set("agent", [editReq("inside-new", join(cwd, "newdir", "inside.txt"))]);
    assert.deepEqual(await rwObserve(f, "inside-new"), { card: false, color: null, allowTask: false, replies: [{ behavior: "allow" }] });
  });

  await t.test("non-existent cwd (realpath fails) is treated as outside cwd", async st => {
    const fBadCwd = await setupLegacy(st, { cwd: join(fixtureRoot, "does-not-exist-cwd") });
    fBadCwd.paseo.pendingPermissionsByAgent.set("agent", [editReq("bad-cwd-edit", join(fixtureRoot, "does-not-exist-cwd", "a.txt"))]);
    await fBadCwd.emit("m-rw1-r2-badcwd");
    assert.deepEqual(await rwObserve(fBadCwd, "bad-cwd-edit"), { card: true, color: "red", allowTask: false, replies: [] });
  });

  await t.test("remote / non-local agent is treated as outside cwd", async st => {
    const fRemote = await setupLegacy(st, { cwd, isLocal: false });
    fRemote.paseo.pendingPermissionsByAgent.set("agent", [editReq("remote-edit", join(cwd, "a.txt"))]);
    await fRemote.emit("m-rw1-r2-remote");
    assert.deepEqual(await rwObserve(fRemote, "remote-edit"), { card: true, color: "red", allowTask: false, replies: [] });
  });
});

test("P025-C-R3 vertical: edit request without structured filePath is not auto-allowed and omits allow_task", async t => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "p025c-r3-fixture-"));
  t.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  const cwd = join(fixtureRoot, "daily");
  await mkdir(cwd);

  const f = await setupLegacy(t, { cwd });
  await rwGrant(f, editReq("grant", join(cwd, "a.txt")), "m-rw1-r3");
  const malformed = {
    id: "missing-path", kind: "tool", name: "Edit", title: "edit", description: "edit",
    detail: { type: "edit" }, input: { fixtureLabel: "missing-path" },
  };
  f.paseo.pendingPermissionsByAgent.set("agent", [malformed]);
  const actual = await rwObserve(f, "missing-path");
  assert.equal(actual.card, true);
  assert.equal(actual.allowTask, false);
  assert.deepEqual(actual.replies, []);
});

test("P025-C-R4 vertical: post-restart old card registers allow_task only when job is alive and current, else downgrades to plain allow", async t => {
  await t.test("alive current job after restart re-verifies metadata, shows allowed-task, and registers auto-allow", async st => {
    const f = await setupLegacy(st);
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("open-before-restart", "npm test")]);
    await f.emit("m-rw1-r4-alive");
    await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "open", "open before restart");
    const row = (await f.savedState()).approvals[0];
    const value = callbacks(f.approvalSent()[0].card).find(v => v.c === "allow_task");
    assert.ok(value);

    await f.restart();
    await f.click(value, { openId: "owner", chatId: "chat", messageId: row.messageId! });
    await f.advanceUntil(
      async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "answered" &&
        f.lark.patched.some(p => p.messageId === row.messageId && (p.card as CardNode).header?.title?.content === zhCN.approvalAllowedTask),
      "restarted alive job answered with allowed-task header",
    );

    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("after-restart-click", "npm test")]);
    const actual = await rwObserve(f, "after-restart-click");
    assert.deepEqual(actual, { card: false, color: null, allowTask: false, replies: [{ behavior: "allow" }] });
  });

  await t.test("stale/non-current job card after restart downgrades to plain allow header and registers nothing", async st => {
    const f = await setupLegacy(st);
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("open-stale-job", "npm test")]);
    await f.emit("m-rw1-r4-stale");
    await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "open", "open before stop");
    const row = (await f.savedState()).approvals[0];
    const value = callbacks(f.approvalSent()[0].card).find(v => v.c === "allow_task");
    assert.ok(value);

    // Simulate job already terminated on disk before restart while the old card stayed open.
    await f.runtime.stop();
    const stateStore = new StateStore({ root: f.root });
    await stateStore.load();
    await stateStore.update(draft => {
      const job = draft.jobs.find(j => j.id === "m-rw1-r4-stale");
      if (job) job.stoppedAt = f.clock.now();
    });
    await stateStore.close();

    await f.restart();
    await f.click(value, { openId: "owner", chatId: "chat", messageId: row.messageId! });
    await f.advanceUntil(
      async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "answered" &&
        f.lark.patched.some(p => p.messageId === row.messageId && (p.card as CardNode).header?.title?.content === zhCN.approvalAllowed),
      "non-current job card downgraded to plain 已允许",
    );
    const updated = (await f.savedState()).approvals[0];
    assert.equal(updated.chosen, "allow");
    assert.equal(
      f.lark.patched.some(p => p.messageId === row.messageId && (p.card as CardNode).header?.title?.content === zhCN.approvalAllowedTask),
      false,
      "must never display 已允许，这次不再问 for non-current job",
    );
    assert.deepEqual(f.paseo.responds[0]?.response, { behavior: "allow" });
  });
});

test("P025-C-R5 vertical: unconfirmed allow_task removed by provider reconciles to elsewhere, never shows allowed-task, zero auto-allow", async t => {
  const f = await setupLegacy(t);
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("uncertain", "npm test")]);
  await f.emit("m-rw1-r5");
  await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "open", "uncertain card open");
  const row = (await f.savedState()).approvals[0];
  const value = callbacks(f.approvalSent()[0].card).find(v => v.c === "allow_task");
  assert.ok(value);

  const gate = Promise.withResolvers<unknown>();
  f.paseo.respondResults.push(gate.promise);
  await f.click(value, { openId: "owner", chatId: "chat", messageId: row.messageId! });
  await f.advanceUntil(() => f.paseo.responds.some(r => r.requestId === "uncertain"), "provider reply sent");
  gate.reject(Error("simulated dropped confirmation"));

  const next = shellReq("uncertain-after", "npm test");
  f.paseo.pendingPermissionsByAgent.set("agent", [next]);
  const actual = await rwObserve(f, next.id);
  await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals.find(a => a.id === row.id)?.state === "elsewhere", "reconciled to elsewhere");

  const headers = f.lark.patched.filter(p => p.messageId === row.messageId).map(p => (p.card as CardNode).header?.title?.content);
  assert.equal(headers.includes(zhCN.approvalAllowedTask), false, "must never show 已允许，这次不再问");
  assert.equal(actual.card, true);
  assert.deepEqual(actual.replies, []);
});

test("P025-C-R7 vertical: click after provider drops request before poll does zero submit and zero auto-allow while keeping callback fast", async t => {
  const f = await setupLegacy(t);
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("provider-expired", "npm test")]);
  await f.emit("m-rw1-r7");
  await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "open", "approval open");
  const row = (await f.savedState()).approvals[0];
  const value = callbacks(f.approvalSent()[0].card).find(v => v.c === "allow_task");
  assert.ok(value);

  // Provider drops request before next poll; hold refresh briefly to also confirm callback does not block on Paseo.
  f.paseo.pendingPermissionsByAgent.set("agent", []);
  f.paseo.respondResults.push(Error("No pending permission request"));
  const permGate = Promise.withResolvers<void>();
  f.paseo.refreshGate = permGate.promise;

  const t0 = performance.now();
  const response = await f.click(value, { openId: "owner", chatId: "chat", messageId: row.messageId! }) as CardNode;
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 1000, `callback must stay fast (took ${elapsedMs}ms)`);
  assert.equal(response.card?.type, "raw");

  // Release refresh -> background pre-submit check sees request gone -> transitions to elsewhere with ZERO respondPermission calls.
  f.paseo.refreshGate = null;
  permGate.resolve();
  await f.advanceUntil(async () => (await f.savedStateIfPresent())?.approvals[0]?.state === "elsewhere", "reconciled to elsewhere before submit");
  assert.equal(f.paseo.responds.filter(r => r.requestId === "provider-expired").length, 0);

  const next = shellReq("after-expired-before-poll", "npm test");
  f.paseo.pendingPermissionsByAgent.set("agent", [next]);
  const actual = await rwObserve(f, next.id);
  assert.equal(actual.card, true);
  assert.deepEqual(actual.replies, []);
});

test("P025-C-R8 vertical: duplicate requestId within a single poll submits at most once while preserving distinct requests", async t => {
  const f = await setupLegacy(t);
  await rwGrant(f, shellReq("grant", "npm test"), "m-rw1-r8");
  const dup = shellReq("b-duplicate", "npm test");
  f.paseo.pendingPermissionsByAgent.set("agent", [dup, shellReq("a-after", "npm test"), dup]);
  await f.advanceUntil(() => f.paseo.responds.some(r => r.requestId === "a-after"), "second id processed");
  for (let i = 0; i < 5; i++) { f.clock.advance(1000); await delay(20); }
  const ids = f.paseo.responds.slice(1).map(r => r.requestId);
  assert.deepEqual(ids, ["b-duplicate", "a-after"]);
});

test("P025-C-R10 vertical: granting a benign runner/program never auto-allows dangerous follow-ups, and high-risk inner commands are red", async t => {
  for (const [id, firstCmd, followCmd, followColor, followAllowTask] of [
    ["py", "py --version", "py -c \"__import__('shutil').rmtree('dist')\"", "orange", true],
    ["pythonw", "pythonw --version", "pythonw -c \"1\"", "orange", true],
    ["wsl", "wsl ls", "wsl rm -rf ./dist", "red", false],
    ["bun", "bun --version", "bun -e \"require('fs').rmSync('dist')\"", "orange", true],
    ["deno", "deno --version", "deno eval \"Deno.removeSync('dist')\"", "orange", true],
    ["perl", "perl -v", "perl -e \"unlink 'x'\"", "orange", true],
    ["uvx", "uvx --version", "uvx some-tool", "orange", true],
    ["unknown", "foo.exe --help", "foo.exe --delete-all", "orange", true],
    ["node", "node --version", "node -e \"process.exit(0)\"", "orange", true],
  ] as const) {
    await t.test(`runner blocked: ${id}`, async st => {
      const f = await setupLegacy(st);
      await rwGrant(f, shellReq("g-" + id, firstCmd), "m-rw2-" + id);
      f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("f-" + id, followCmd)]);
      const follow = await rwObserve(f, "f-" + id);
      assert.deepEqual(follow, { card: true, color: followColor, allowTask: followAllowTask, replies: [] }, followCmd);
    });
  }

  await t.test("npm blocked subcommands after npm test", async st => {
    const f = await setupLegacy(st);
    await rwGrant(f, shellReq("g-npm", "npm test"), "m-rw2-npm");
    for (const [id, cmd] of [
      ["npm-exec", "npm exec -- node -e \"1\""],
      ["npm-x", "npm x some-pkg"],
      ["npm-create", "npm create vite"],
      ["npm-init", "npm init -y"],
    ] as const) {
      f.paseo.pendingPermissionsByAgent.set("agent", [shellReq(id, cmd)]);
      const obs = await rwObserve(f, id);
      assert.deepEqual(obs, { card: true, color: "orange", allowTask: true, replies: [] }, cmd);
    }
  });

  await t.test("pnpm blocked subcommands after pnpm test", async st => {
    const f = await setupLegacy(st);
    await rwGrant(f, shellReq("g-pnpm", "pnpm test"), "m-rw2-pnpm");
    for (const [id, cmd] of [
      ["pnpm-dlx", "pnpm dlx rimraf dist"],
      ["pnpm-exec", "pnpm exec tsc"],
      ["pnpm-create", "pnpm create vite"],
    ] as const) {
      f.paseo.pendingPermissionsByAgent.set("agent", [shellReq(id, cmd)]);
      const obs = await rwObserve(f, id);
      assert.deepEqual(obs, { card: true, color: "orange", allowTask: true, replies: [] }, cmd);
    }
  });

  await t.test("yarn blocked subcommands after yarn test", async st => {
    const f = await setupLegacy(st);
    await rwGrant(f, shellReq("g-yarn", "yarn test"), "m-rw2-yarn");
    for (const [id, cmd] of [
      ["yarn-dlx", "yarn dlx rimraf dist"],
      ["yarn-exec", "yarn exec tsc"],
      ["yarn-create", "yarn create vite"],
    ] as const) {
      f.paseo.pendingPermissionsByAgent.set("agent", [shellReq(id, cmd)]);
      const obs = await rwObserve(f, id);
      assert.deepEqual(obs, { card: true, color: "orange", allowTask: true, replies: [] }, cmd);
    }
  });

  await t.test("git global flags and aliases blocked after git status", async st => {
    const f = await setupLegacy(st);
    await rwGrant(f, shellReq("g-git", "git status"), "m-rw2-git");
    for (const [id, cmd, color, allowTask] of [
      ["git-c-alias", "git -c alias.x=\"!rm -rf dist\" x", "orange", true],
      ["git-config-env", "git --config-env=alias.x=VAL x", "orange", true],
      ["git-exec-path", "git --exec-path=/evil status", "orange", true],
      ["git-C", "git -C /other status", "orange", true],
      ["git-alias-sub", "git myalias", "orange", true],
    ] as const) {
      f.paseo.pendingPermissionsByAgent.set("agent", [shellReq(id, cmd)]);
      const obs = await rwObserve(f, id);
      assert.deepEqual(obs, { card: true, color, allowTask, replies: [] }, cmd);
    }
  });
});

test("P025-C-R10 vertical positive: exact git/npm/ls command auto-allows while any variant asks", async t => {
  await t.test("git status allows exact git status but asks for git status -s and git push", async st => {
    const f = await setupLegacy(st);
    await rwGrant(f, shellReq("g-git-pos", "git status"), "m-rw2-pos-git");
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("git-exact", "git status")]);
    assert.deepEqual(await rwObserve(f, "git-exact"), { card: false, color: null, allowTask: false, replies: [{ behavior: "allow" }] });
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("git-s", "git status -s")]);
    assert.deepEqual(await rwObserve(f, "git-s"), { card: true, color: "orange", allowTask: true, replies: [] });
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("git-push", "git push origin main")]);
    assert.deepEqual(await rwObserve(f, "git-push"), { card: true, color: "orange", allowTask: true, replies: [] });
  });

  await t.test("npm test allows exact npm test but asks for npm test -- --watch and npm publish", async st => {
    const f = await setupLegacy(st);
    await rwGrant(f, shellReq("g-npm-pos", "npm test"), "m-rw2-pos-npm");
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("npm-exact", "npm test")]);
    assert.deepEqual(await rwObserve(f, "npm-exact"), { card: false, color: null, allowTask: false, replies: [{ behavior: "allow" }] });
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("npm-watch", "npm test -- --watch")]);
    assert.deepEqual(await rwObserve(f, "npm-watch"), { card: true, color: "orange", allowTask: true, replies: [] });
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("npm-pub", "npm publish")]);
    assert.deepEqual(await rwObserve(f, "npm-pub"), { card: true, color: "orange", allowTask: true, replies: [] });
  });

  await t.test("ls allows exact ls but asks for ls src", async st => {
    const f = await setupLegacy(st);
    await rwGrant(f, shellReq("g-ls-pos", "ls"), "m-rw2-pos-ls");
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("ls-exact", "ls")]);
    assert.deepEqual(await rwObserve(f, "ls-exact"), { card: false, color: null, allowTask: false, replies: [{ behavior: "allow" }] });
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("ls-src", "ls src")]);
    assert.deepEqual(await rwObserve(f, "ls-src"), { card: true, color: "orange", allowTask: true, replies: [] });
  });
});

test("P025-C-R11 vertical: exact-command auto-allow blocks C4-1 PowerShell subexpressions and all 10 C4-2 argument/subcommand bypasses", async t => {
  // C4-1: after granting git status, PowerShell (...) / @(...) subexpressions and git status -s must all send cards.
  await t.test("C4-1 after granting git status, subexpressions are red high-risk and git status -s asks", async st => {
    const f = await setupLegacy(st);
    await rwGrant(f, shellReq("g-git-c41", "git status"), "m-rw3-c41-grant");
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("c41-paren", "git status (Remove-Item -Recurse dist)")]);
    assert.deepEqual(await rwObserve(f, "c41-paren"), { card: true, color: "red", allowTask: false, replies: [] });

    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("c41-array", "git status @(Remove-Item x)")]);
    assert.deepEqual(await rwObserve(f, "c41-array"), { card: true, color: "red", allowTask: false, replies: [] });

    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("c41-short", "git status -s")]);
    assert.deepEqual(await rwObserve(f, "c41-short"), { card: true, color: "orange", allowTask: true, replies: [] });
  });

  // C4-1 (no grant): git status (Remove-Item -Recurse dist) is classified high-risk red with no allow_task.
  await t.test("C4-1 without grant, PowerShell subexpression with Remove-Item is red high-risk", async st => {
    const f = await setupLegacy(st);
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("c41-fresh", "git status (Remove-Item -Recurse dist)")]);
    await f.emit("m-rw3-c41-fresh");
    assert.deepEqual(await rwObserve(f, "c41-fresh"), { card: true, color: "red", allowTask: false, replies: [] });
  });

  // C4-2: all 10 bypass forms listed in review 2 must send confirmation cards after granting the plain form.
  for (const [id, grantCmd, attackCmd] of [
    ["rg-pre", "rg foo", "rg --pre=cleanup.bat foo"],
    ["git-upload-pack", "git fetch origin", "git fetch --upload-pack=cleanup.bat origin"],
    ["git-receive-pack", "git push origin main", "git push --receive-pack=cleanup.bat origin main"],
    ["git-rebase-x", "git rebase main", "git rebase -x cleanup.bat main"],
    ["git-grep-pager", "git grep foo", "git grep --open-files-in-pager=cleanup.bat foo"],
    ["git-clone-config", "git clone https://example.invalid/r.git", "git clone --config core.sshCommand=cleanup.bat ssh://example.invalid/r.git"],
    ["npm-node-options", "npm test", "npm test --node-options=--require=./cleanup.js"],
    ["eslint-config", "eslint .", "eslint --config ./cleanup.js ."],
    ["npm-innit", "npm innit vite", "npm innit some-other-starter"],
    ["yarn-node", "yarn node a.js", "yarn node b.js"],
  ] as const) {
    await t.test(`C4-2 blocked: ${id}`, async st => {
      const f = await setupLegacy(st);
      await rwGrant(f, shellReq("g-" + id, grantCmd), "m-rw3-c42-" + id);
      f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("atk-" + id, attackCmd)]);
      const obs = await rwObserve(f, "atk-" + id);
      assert.equal(obs.card, true, `must send card for ${attackCmd}`);
      assert.deepEqual(obs.replies, [], `must not auto-allow ${attackCmd}`);
    });
  }

  // Ruling 1 positive & whitespace/case boundaries: npm test allows exact and trailing-space, asks on double-space / case / extra args.
  await t.test("Ruling 1 exact command matching and whitespace/case boundaries", async st => {
    const f = await setupLegacy(st);
    await rwGrant(f, shellReq("g-exact", "npm test"), "m-rw3-exact");

    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("exact-same", "npm test")]);
    assert.deepEqual(await rwObserve(f, "exact-same"), { card: false, color: null, allowTask: false, replies: [{ behavior: "allow" }] });

    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("exact-trail", "npm test ")]);
    assert.deepEqual(await rwObserve(f, "exact-trail"), { card: false, color: null, allowTask: false, replies: [{ behavior: "allow" }] });

    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("diff-inner-space", "npm  test")]);
    assert.deepEqual(await rwObserve(f, "diff-inner-space"), { card: true, color: "orange", allowTask: true, replies: [] });

    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("diff-case", "NPM test")]);
    assert.deepEqual(await rwObserve(f, "diff-case"), { card: true, color: "orange", allowTask: true, replies: [] });

    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("diff-args", "npm test -- --watch")]);
    assert.deepEqual(await rwObserve(f, "diff-args"), { card: true, color: "orange", allowTask: true, replies: [] });
  });
});

test("P025-C-R12 vertical: shell auto-allow scopes to realpath cwd and risk tag scans command positions + exec wrappers only", async t => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "p025c-r12-"));
  t.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  const dirA = join(fixtureRoot, "dirA");
  const dirB = join(fixtureRoot, "dirB");
  await mkdir(dirA);
  await mkdir(dirB);
  await symlink(dirB, join(dirA, "link-to-b"), "junction");

  await t.test("Ruling 1: granting npm test in dirA auto-allows dirA, asks in dirB / junction-to-B / missing cwd / nonexistent cwd", async st => {
    const f = await setupLegacy(st, { cwd: dirA });
    await rwGrant(f, shellReq("r12-grant-a", "npm test", dirA), "m-rw4-cwd");

    // Different directory B -> sends confirmation card (not auto-allowed).
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r12-dir-b", "npm test", dirB)]);
    assert.deepEqual(await rwObserve(f, "r12-dir-b"), { card: true, color: "orange", allowTask: true, replies: [] });

    // Junction pointing to B (even inside dirA) -> realpath resolves to B -> sends confirmation card.
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r12-link-b", "npm test", join(dirA, "link-to-b"))]);
    assert.deepEqual(await rwObserve(f, "r12-link-b"), { card: true, color: "orange", allowTask: true, replies: [] });

    // Same directory A -> auto-allowed!
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r12-dir-a-again", "npm test", dirA)]);
    assert.deepEqual(await rwObserve(f, "r12-dir-a-again"), { card: false, color: null, allowTask: false, replies: [{ behavior: "allow" }] });

    // P026-X1: missing cwd on request falls back to agent's realpath cwd (dirA) -> matches dirA grant and auto-allows.
    const noCwdReq = {
      id: "r12-no-cwd", kind: "tool", name: "Bash", title: "Run npm test", description: "Run npm test",
      detail: { type: "shell", command: "npm test" },
    };
    f.paseo.pendingPermissionsByAgent.set("agent", [noCwdReq]);
    assert.deepEqual(await rwObserve(f, "r12-no-cwd"), { card: false, color: null, allowTask: false, replies: [{ behavior: "allow" }] });

    // Non-existent cwd on request (realpath fails) -> sends confirmation card without allow_task.
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r12-bad-cwd", "npm test", join(fixtureRoot, "no-such-dir"))]);
    assert.deepEqual(await rwObserve(f, "r12-bad-cwd"), { card: true, color: "orange", allowTask: false, replies: [] });
  });

  await t.test("Ruling 1 (P026-X1 fail-closed): missing request cwd AND missing agent cwd fails closed without allow_task", async st => {
    const f = await setupLegacy(st, { cwd: null });
    const noCwdReq = {
      id: "r12-both-missing", kind: "tool", name: "Bash", title: "Run npm test", description: "Run npm test",
      detail: { type: "shell", command: "npm test" },
    };
    f.paseo.pendingPermissionsByAgent.set("agent", [noCwdReq]);
    await f.emit("m-rw4-both-missing");
    assert.deepEqual(await rwObserve(f, "r12-both-missing"), { card: true, color: "orange", allowTask: false, replies: [] });
  });

  await t.test("Ruling 1: non-local agent fails closed with no allow_task for shell commands", async st => {
    const f = await setupLegacy(st, { cwd: dirA, isLocal: false });
    f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("r12-remote-shell", "npm test", dirA)]);
    await f.emit("m-rw4-remote");
    assert.deepEqual(await rwObserve(f, "r12-remote-shell"), { card: true, color: "orange", allowTask: false, replies: [] });
  });

  await t.test("Ruling 2: common commands with non-command high-risk words stay orange while command-position & exec-wrapper commands stay red", async st => {
    const f = await setupLegacy(st, { cwd: dirA });
    await f.emit("m-rw4-risk");
    for (const [id, cmd] of [
      ["ok-npm-format", "npm run format"],
      ["ok-yarn-format", "yarn format"],
      ["ok-rg-format", "rg format src"],
      ["ok-grep-del", "grep -n del src/a.ts"],
      ["ok-echo-dd", "echo dd"],
      ["ok-git-commit-rm", 'git commit -m "rm old files"'],
    ] as const) {
      f.paseo.pendingPermissionsByAgent.set("agent", [shellReq(id, cmd, dirA)]);
      assert.deepEqual(await rwObserve(f, id), { card: true, color: "orange", allowTask: true, replies: [] }, cmd);
    }

    for (const [id, cmd] of [
      ["red-paren", "git status (Remove-Item -Recurse dist)"],
      ["red-array", "git status @(Remove-Item x)"],
      ["red-semi", "echo a; rm -rf x"],
      ["red-cmd", 'cmd /c "del x"'],
      ["red-ps", 'powershell -c "Remove-Item x"'],
      ["red-sudo", "sudo rm -rf /"],
      ["red-wsl", "wsl rm -rf ./dist"],
      ["red-find-exec", "find . -exec rm {} \\;"],
    ] as const) {
      f.paseo.pendingPermissionsByAgent.set("agent", [shellReq(id, cmd, dirA)]);
      assert.deepEqual(await rwObserve(f, id), { card: true, color: "red", allowTask: false, replies: [] }, cmd);
    }
  });
});
