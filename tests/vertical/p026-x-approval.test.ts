// P026-X (X1 & X2): approval shell cwd fallback, exact-command auto-allow, button/hint clarity, and legacy card compatibility.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { verifyApprovalPath } from "../../server/cards/approval-lane.ts";
import {
  approvalAutoAllowKey,
  approvalViewMeta,
  newApproval,
  renderApprovalCard,
} from "../../server/core/approval.ts";
import { createJob } from "../../server/core/jobs.ts";
import type { PermissionRequest } from "../../server/core/types.ts";
import { createAgentPort } from "../../server/paseo/agents.ts";
import { createRoleRuntime, createRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import { preferences } from "../../shared/settings.ts";
import type { Approval, PluginState } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark, wireCardAction, wireEvent } from "../fakes/fake-lark.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";
import { readJsonIfPresent } from "../helpers/wait.ts";

const NOW = "2026-11-29T04:00:00.000Z";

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

const buttonsOf = (card: unknown) => nodes(card).filter(n => n.tag === "button");
const buttonLabels = (card: unknown) => buttonsOf(card).map(b => String(b.text?.content ?? ""));
const plainTexts = (card: unknown) => nodes(card).filter(n => n.tag === "plain_text").map(n => String(n.content));
const callbacks = (card: unknown) =>
  nodes(card).flatMap(n => (n.behaviors ?? []).filter((b: CardNode) => b.type === "callback").map((b: CardNode) => b.value));

function shellReq(id: string, command: string, cwd?: string | null) {
  return {
    id,
    kind: "tool",
    name: "Bash",
    title: `Run ${command}`,
    description: `Run ${command}`,
    detail: cwd === undefined ? { type: "shell", command } : { type: "shell", command, cwd },
  };
}

function makePermissionRequest(patch: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    requestId: "req1",
    kind: "tool",
    name: "Bash",
    title: null,
    description: null,
    detail: "git status",
    detailType: "shell",
    toolName: "Bash",
    command: "git status",
    targetPath: null,
    cwd: null,
    planText: null,
    actions: [],
    questions: [],
    ...patch,
  };
}

function normalizePathForKey(p: string): string {
  const slash = p.replaceAll("\\", "/");
  const drive = /^([A-Za-z]):\/(.*)$/.exec(slash);
  if (drive) return `${drive[1].toLowerCase()}:/${drive[2].toLowerCase()}`;
  return slash;
}

async function setupLegacy(
  t: TestContext,
  opts: { cwd?: string | null; isLocal?: boolean; locale?: "zh-CN" | "en" } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "p026x-legacy-"));
  const clock = new FakeClock();
  const paseo = new FakePaseo(clock);
  const botCwd = opts.cwd === undefined ? root : opts.cwd;
  (paseo as any).agentInfo = async () => ({
    archived: false,
    cwd: botCwd,
    ...(opts.isLocal === undefined ? {} : { isLocal: opts.isLocal }),
  });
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
  await writeAppSecret(root, { appId: "cli_0000000000000261", appSecret: "fixture" });

  let seq = 0;
  const random = () => (++seq).toString(16).padStart(24, "0") + "a0b0c0d0";
  const make = () =>
    createRuntime({
      home: root,
      root,
      clock,
      connect: async () => paseo,
      feishu,
      preferences: settings.registerSettings(preferences),
      timeZone: "Asia/Shanghai",
      statusCards: false,
      approvals: true,
      random,
    });

  let runtime = make();
  t.after(async () => {
    await runtime.stop();
    await rm(root, { recursive: true, force: true });
  });
  await runtime.start();

  const statePath = join(root, "state.json");
  const savedState = async () => JSON.parse(await readFile(statePath, "utf8")) as PluginState;
  const savedStateIfPresent = () => readJsonIfPresent<PluginState>(statePath);
  const approvalSent = () => lark.sent.filter(s => s.uuid.startsWith("ap:"));
  const replySent = (id: string) => lark.sent.filter(s => s.uuid === id + ":0");

  async function until(cond: () => boolean | Promise<boolean>, label: string) {
    const end = performance.now() + 8000;
    while (performance.now() < end) {
      if (await cond()) return;
      clock.advance(0);
      await delay(15);
    }
    assert.ok(await cond(), label);
  }

  async function advanceUntil(cond: () => boolean | Promise<boolean>, label: string, maxSteps = 50) {
    for (let i = 0; i < maxSteps; i++) {
      if (await cond()) return;
      clock.advance(1000);
      await delay(15);
    }
    assert.ok(await cond(), label);
  }

  async function emit(id: string, text = "do work") {
    await lark.invoke(
      wireEvent({
        sender: { sender_id: { open_id: "owner" }, sender_type: "user" },
        message: {
          message_id: id,
          chat_id: "chat",
          chat_type: "group",
          message_type: "text",
          create_time: String(Date.parse(clock.now())),
          content: JSON.stringify({ text }),
        },
      }),
    );
    await until(() => paseo.received.has(id), "job dispatched: " + id);
  }

  const click = (value: unknown, clickOpts?: { openId?: string; chatId?: string; messageId?: string }) =>
    lark.invoke(wireCardAction(value, clickOpts));

  async function observe(requestId: string) {
    await advanceUntil(
      async () =>
        paseo.responds.some(r => r.requestId === requestId) ||
        ((await savedStateIfPresent())?.approvals.some(a => a.requestId === requestId && a.state === "open") ?? false),
      "observe " + requestId,
    );
    const row = (await savedState()).approvals.find(a => a.requestId === requestId);
    const card = approvalSent().find(s => s.uuid === "ap:" + row?.id)?.card as CardNode | undefined;
    return {
      row,
      card,
      labels: card ? buttonLabels(card) : [],
      texts: card ? plainTexts(card) : [],
      hasAllowTask: card ? callbacks(card).some(v => v.c === "allow_task") : false,
      replies: paseo.responds.filter(r => r.requestId === requestId).map(r => r.response),
    };
  }

  return {
    root,
    clock,
    paseo,
    lark,
    savedState,
    savedStateIfPresent,
    approvalSent,
    replySent,
    until,
    advanceUntil,
    emit,
    click,
    observe,
    async restart(mutate?: (state: PluginState) => void) {
      await runtime.stop();
      if (mutate) {
        const state = JSON.parse(await readFile(statePath, "utf8")) as PluginState;
        mutate(state);
        await writeFile(statePath, JSON.stringify(state, null, 2), "utf8");
      }
      runtime = make();
      await runtime.start();
    },
  };
}

test("P026-X-01 shell request without request.cwd falls back to existing agent cwd with exact realpath key and button", async t => {
  const dirRoot = await mkdtemp(join(tmpdir(), "p026x-01-"));
  t.after(() => rm(dirRoot, { recursive: true, force: true }));
  const agentDir = join(dirRoot, "feishu-test-agent");
  await mkdir(agentDir);
  const agentReal = await realpath(agentDir);

  // Unit check: verifyApprovalPath + approvalAutoAllowKey produce shell:<realpath>\ngit status
  const req = makePermissionRequest({ command: "git status", detail: "git status", cwd: null });
  const pathCheck = await verifyApprovalPath(req, agentDir);
  assert.equal(pathCheck?.resolvedCwd, agentReal);
  const key = approvalAutoAllowKey(req, agentDir, pathCheck);
  assert.equal(key, `shell:${normalizePathForKey(agentReal)}\ngit status`);

  // End-to-end card check: card displays agent dir and renders「相同命令免问」button
  const f = await setupLegacy(t, { cwd: agentDir });
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("x01-r1", "git status")]);
  await f.emit("m-x01");
  const obs = await f.observe("x01-r1");
  assert.ok(obs.card, "confirmation card must be sent");
  assert.equal(obs.hasAllowTask, true, "allow_task callback button must be present");
  assert.deepEqual(obs.labels, ["允许一次", "拒绝", "相同命令免问"]);
  assert.ok(obs.texts.includes("在「feishu-test-agent」目录里运行"));
  assert.ok(obs.texts.includes("这次任务里，同一目录下一字不差的这条命令不再问你"));
});

test("P026-X-02 clicking skip-for-identical-command auto-allows exact repeat without request.cwd in same task", async t => {
  const dirRoot = await mkdtemp(join(tmpdir(), "p026x-02-"));
  t.after(() => rm(dirRoot, { recursive: true, force: true }));
  const agentDir = join(dirRoot, "feishu-test-agent");
  await mkdir(agentDir);

  const f = await setupLegacy(t, { cwd: agentDir });
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("x02-r1", "git status")]);
  await f.emit("m-x02");
  const first = await f.observe("x02-r1");
  assert.ok(first.row?.messageId);
  assert.equal(first.hasAllowTask, true);

  const val = callbacks(first.card).find(v => v.c === "allow_task");
  assert.ok(val, "allow_task callback must exist");
  await f.click(val, { openId: "owner", chatId: "chat", messageId: first.row.messageId });
  await f.advanceUntil(
    async () => (await f.savedStateIfPresent())?.approvals.find(a => a.id === first.row!.id)?.state === "answered",
    "x02-r1 answered",
  );
  assert.equal(f.approvalSent().length, 1);

  // Exact same command without request.cwd in same task -> auto-allowed with zero new cards.
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("x02-r2", "git status")]);
  const second = await f.observe("x02-r2");
  assert.equal(second.card, undefined, "must not send card for exact repeat");
  assert.deepEqual(second.replies, [{ behavior: "allow" }]);
  assert.equal(f.approvalSent().length, 1);
});

test("P026-X-03 after X-01 grant: trailing space follows existing trim rule; git log and different request.cwd still send cards", async t => {
  const dirRoot = await mkdtemp(join(tmpdir(), "p026x-03-"));
  t.after(() => rm(dirRoot, { recursive: true, force: true }));
  const agentDir = join(dirRoot, "agent-repo");
  const otherDir = join(dirRoot, "other-repo");
  await mkdir(agentDir);
  await mkdir(otherDir);

  const f = await setupLegacy(t, { cwd: agentDir });
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("x03-grant", "git status")]);
  await f.emit("m-x03");
  const grant = await f.observe("x03-grant");
  assert.equal(grant.hasAllowTask, true);
  await f.click(
    { fb: 1, a: grant.row!.id, n: grant.row!.nonce, c: "allow_task" },
    { openId: "owner", chatId: "chat", messageId: grant.row!.messageId! },
  );
  await f.advanceUntil(
    async () => (await f.savedStateIfPresent())?.approvals.find(a => a.id === grant.row!.id)?.state === "answered",
    "x03-grant answered",
  );

  // 1) Trailing space: existing trim() rule matches "git status" -> auto-allowed.
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("x03-space", "git status ")]);
  const spaceObs = await f.observe("x03-space");
  assert.equal(spaceObs.card, undefined, "trailing space matches existing trim rule and auto-allows");
  assert.deepEqual(spaceObs.replies, [{ behavior: "allow" }]);

  // 2) Different command "git log" without cwd -> sends confirmation card.
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("x03-log", "git log")]);
  const logObs = await f.observe("x03-log");
  assert.ok(logObs.card, "git log must send confirmation card");
  assert.deepEqual(logObs.replies, []);
  assert.equal(logObs.hasAllowTask, true);

  // 3) Same command "git status" but with a different request.cwd -> sends confirmation card.
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("x03-other-cwd", "git status", otherDir)]);
  const otherObs = await f.observe("x03-other-cwd");
  assert.ok(otherObs.card, "same command with different request.cwd must send confirmation card");
  assert.deepEqual(otherObs.replies, []);
  assert.equal(otherObs.hasAllowTask, true);
});

test("P026-X-04 after X-01 grant: new task with the exact same command without cwd asks again", async t => {
  const dirRoot = await mkdtemp(join(tmpdir(), "p026x-04-"));
  t.after(() => rm(dirRoot, { recursive: true, force: true }));
  const agentDir = join(dirRoot, "agent-repo");
  await mkdir(agentDir);

  const f = await setupLegacy(t, { cwd: agentDir });
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("x04-r1", "git status")]);
  await f.emit("m-x04-1");
  const first = await f.observe("x04-r1");
  await f.click(
    { fb: 1, a: first.row!.id, n: first.row!.nonce, c: "allow_task" },
    { openId: "owner", chatId: "chat", messageId: first.row!.messageId! },
  );
  await f.advanceUntil(
    async () => (await f.savedStateIfPresent())?.approvals.find(a => a.id === first.row!.id)?.state === "answered",
    "x04-r1 answered",
  );

  // Complete task 1.
  f.paseo.append("agent", "m-x04-1", { type: "assistant_message", text: "Done 1" });
  f.paseo.finish = "idle";
  await f.advanceUntil(() => f.replySent("m-x04-1").length === 1, "task 1 finished");

  // Start task 2 with exact same command without cwd -> must send card.
  f.paseo.finish = "permission";
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("x04-r2", "git status")]);
  await f.emit("m-x04-2", "second question");
  const second = await f.observe("x04-r2");
  assert.ok(second.card, "new task must send confirmation card");
  assert.deepEqual(second.replies, []);
  assert.equal(second.hasAllowTask, true);
});

test("P026-X-05 missing request.cwd with nonexistent/missing/non-local agent cwd fails closed with no 3rd button and zero auto-allow", async t => {
  const dirRoot = await mkdtemp(join(tmpdir(), "p026x-05-"));
  t.after(() => rm(dirRoot, { recursive: true, force: true }));
  const missingDir = join(dirRoot, "does-not-exist");
  const validDir = join(dirRoot, "exists");
  await mkdir(validDir);

  // Nonexistent agent cwd -> verifyApprovalPath returns resolvedCwd: null -> key null -> no 3rd button.
  const req = makePermissionRequest({ command: "git status", detail: "git status", cwd: null });
  const badCheck = await verifyApprovalPath(req, missingDir);
  assert.deepEqual(badCheck, { resolvedCwd: null });
  assert.equal(approvalAutoAllowKey(req, missingDir, badCheck), null);

  // Non-local agent with existing cwd -> fail closed.
  const remoteCheck = await verifyApprovalPath(req, validDir, { isLocal: false });
  assert.deepEqual(remoteCheck, { resolvedCwd: null });
  assert.equal(approvalAutoAllowKey(req, validDir, remoteCheck), null);

  // Vertical runtime check: nonexistent agent cwd -> card has only 允许一次 + 拒绝, no allow_task.
  const fBad = await setupLegacy(t, { cwd: missingDir });
  fBad.paseo.pendingPermissionsByAgent.set("agent", [shellReq("x05-bad", "git status")]);
  await fBad.emit("m-x05-bad");
  const obsBad = await fBad.observe("x05-bad");
  assert.ok(obsBad.card);
  assert.equal(obsBad.hasAllowTask, false);
  assert.deepEqual(obsBad.labels, ["允许一次", "拒绝"]);
  assert.deepEqual(obsBad.replies, []);

  // Vertical check: even if an earlier request WITH a valid explicit request.cwd granted allow_task,
  // a later request WITHOUT request.cwd when agent cwd does not exist must NOT auto-allow.
  fBad.paseo.pendingPermissionsByAgent.set("agent", [shellReq("x05-explicit", "git status", validDir)]);
  const explicitObs = await fBad.observe("x05-explicit");
  assert.equal(explicitObs.hasAllowTask, true);
  await fBad.click(
    { fb: 1, a: explicitObs.row!.id, n: explicitObs.row!.nonce, c: "allow_task" },
    { openId: "owner", chatId: "chat", messageId: explicitObs.row!.messageId! },
  );
  await fBad.advanceUntil(
    async () => (await fBad.savedStateIfPresent())?.approvals.find(a => a.id === explicitObs.row!.id)?.state === "answered",
    "x05-explicit answered",
  );
  fBad.paseo.pendingPermissionsByAgent.set("agent", [shellReq("x05-after", "git status")]);
  const afterObs = await fBad.observe("x05-after");
  assert.ok(afterObs.card, "unresolvable fallback cwd must not auto-allow");
  assert.equal(afterObs.hasAllowTask, false);
  assert.deepEqual(afterObs.replies, []);
});

test("P026-X-06 high-risk shell command without request.cwd still omits 3rd button and renders high-risk tag", async t => {
  const dirRoot = await mkdtemp(join(tmpdir(), "p026x-06-"));
  t.after(() => rm(dirRoot, { recursive: true, force: true }));
  const agentDir = join(dirRoot, "agent-repo");
  await mkdir(agentDir);

  const f = await setupLegacy(t, { cwd: agentDir });
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("x06-rm", "rm -rf dist")]);
  await f.emit("m-x06");
  const obs = await f.observe("x06-rm");
  assert.ok(obs.card);
  assert.equal(obs.hasAllowTask, false);
  assert.deepEqual(obs.labels, ["允许一次", "拒绝"]);
  assert.ok(obs.card.body.elements[0].content.includes("<text_tag color='red'>高风险</text_tag>"));
});

test("P026-X-07 shell request with explicit request.cwd preserves exact realpath key and button behavior", async t => {
  const dirRoot = await mkdtemp(join(tmpdir(), "p026x-07-"));
  t.after(() => rm(dirRoot, { recursive: true, force: true }));
  const agentDir = join(dirRoot, "agent-repo");
  const explicitDir = join(dirRoot, "explicit-repo");
  await mkdir(agentDir);
  await mkdir(explicitDir);
  const explicitReal = await realpath(explicitDir);

  const req = makePermissionRequest({ command: "npm test", detail: "npm test", cwd: explicitDir });
  const pathCheck = await verifyApprovalPath(req, agentDir);
  assert.equal(pathCheck?.resolvedCwd, explicitReal);
  assert.equal(
    approvalAutoAllowKey(req, agentDir, pathCheck),
    `shell:${normalizePathForKey(explicitReal)}\nnpm test`,
  );

  // Explicit non-existent request.cwd MUST still fail closed (must NOT fall back to existing agentDir).
  const badExplicit = makePermissionRequest({
    command: "npm test",
    detail: "npm test",
    cwd: join(dirRoot, "no-such-explicit"),
  });
  const badCheck = await verifyApprovalPath(badExplicit, agentDir);
  assert.deepEqual(badCheck, { resolvedCwd: null });
  assert.equal(approvalAutoAllowKey(badExplicit, agentDir, badCheck), null);

  // Role bot without request.cwd also uses target.cwd fallback cleanly.
  const roleRoot = await mkdtemp(join(tmpdir(), "p026x-07-role-"));
  const roleAppId = "cli_0000000000000267";
  const storage = assembleStorage(roleRoot, roleAppId);
  const roleLark = new FakeLark();
  const roleClock = new FakeClock();
  const rolePaseo = new FakePaseo(roleClock);
  rolePaseo.finish = "permission";
  rolePaseo.responseItems = [];
  const port = createAgentPort(
    {
      api: rolePaseo.api,
      receiptsSupported: () => true,
      respondAndWait: (agentId, requestId, response) => (rolePaseo as any).respond(agentId, requestId, response, "wait"),
    },
    { clock: roleClock },
  );
  const roleRuntime = createRoleRuntime(
    {
      appId: roleAppId,
      name: "RoleX",
      description: "",
      origin: "import",
      enabled: true,
      managedBy: { appId: roleAppId, openId: "owner" },
      target: { agentId: "ag-role", ownerOpenId: "owner", boundAt: NOW, cwd: agentDir },
    },
    storage,
    {
      home: roleRoot,
      clock: roleClock,
      mediaLocale: () => "zh-CN",
      statusCards: false,
      claimApplication: async () => async () => {},
      feishuForApp: async () => roleLark.deps,
      connectRole: async () => ({
        connected: () => true,
        async close() {},
        agent: {
          ...port,
          agentInfo: async () => ({ archived: false, cwd: agentDir }),
          cancelAgent: async () => {},
        },
      }),
    },
  );
  t.after(async () => {
    await roleRuntime.dispose();
    await rm(roleRoot, { recursive: true, force: true });
  });
  await storage.secrets.write({ appId: roleAppId, appSecret: "fixture" });
  await storage.state.update(state => {
    state.f6AppId = roleAppId;
    state.verifiedFeishuIdentity = { appId: roleAppId, openId: "owner", verifiedAt: NOW };
  });
  await roleRuntime.start();

  rolePaseo.pendingPermissionsByAgent.set("ag-role", [shellReq("rx-1", "git status")]);
  await roleLark.emit(
    wireEvent({
      sender: { sender_id: { open_id: "owner" }, sender_type: "user" },
      message: {
        message_id: "m-rx-1",
        chat_id: "private",
        chat_type: "p2p",
        create_time: String(Date.parse(roleClock.now())),
        message_type: "text",
        content: JSON.stringify({ text: "run git status" }),
      },
    }),
  );
  for (let i = 0; i < 40 && !roleLark.sent.some(s => s.uuid.startsWith("ap:")); i++) {
    roleClock.advance(1000);
    await delay(15);
  }
  const roleCard = roleLark.sent.find(s => s.uuid.startsWith("ap:"))?.card;
  assert.ok(roleCard, "role approval card must be sent");
  assert.deepEqual(buttonLabels(roleCard), ["允许一次", "拒绝", "相同命令免问"]);
});

test("P026-X-08 all three auto-allow key categories render exact X2 button labels and grey hints in zh-CN and en", async t => {
  const dirRoot = await mkdtemp(join(tmpdir(), "p026x-08-"));
  t.after(() => rm(dirRoot, { recursive: true, force: true }));
  const cwd = join(dirRoot, "daily");
  await mkdir(cwd);
  const job = createJob(
    {
      messageId: "m-x08",
      text: "check",
      mentions: [],
      chatId: "oc_1",
      senderType: "user",
      senderOpenId: "ou_1",
      chatType: "p2p",
      createdAt: NOW,
    },
    "ag_1",
    NOW,
  );
  let seq = 0;
  const random = () => (++seq).toString(16).padStart(32, "b");

  const zhCases: Array<{ name: string; req: PermissionRequest; expectedButtons: string[]; expectedHint: string }> = [
    {
      name: "shell",
      req: makePermissionRequest({ detailType: "shell", detail: "git status", command: "git status", cwd }),
      expectedButtons: ["允许一次", "拒绝", "相同命令免问"],
      expectedHint: "这次任务里，同一目录下一字不差的这条命令不再问你",
    },
    {
      name: "edit",
      req: makePermissionRequest({
        name: "Edit",
        toolName: "Edit",
        detailType: "edit",
        detail: join(cwd, "a.ts"),
        targetPath: join(cwd, "a.ts"),
        command: null,
        cwd: null,
      }),
      expectedButtons: ["允许一次", "拒绝", "这次同类免问"],
      expectedHint: "这次任务里，「daily」目录里的改文件不再问你",
    },
    {
      name: "write",
      req: makePermissionRequest({
        name: "Write",
        toolName: "Write",
        detailType: "write",
        detail: join(cwd, "b.ts"),
        targetPath: join(cwd, "b.ts"),
        command: null,
        cwd: null,
      }),
      expectedButtons: ["允许一次", "拒绝", "这次同类免问"],
      expectedHint: "这次任务里，「daily」目录里的新建文件不再问你",
    },
    {
      name: "read",
      req: makePermissionRequest({
        name: "Read",
        toolName: "Read",
        detailType: "read",
        detail: join(cwd, "README.md"),
        targetPath: join(cwd, "README.md"),
        command: null,
        cwd: null,
      }),
      expectedButtons: ["允许一次", "拒绝", "这次同类免问"],
      expectedHint: "这次任务里的读文件不再问你",
    },
    {
      name: "search",
      req: makePermissionRequest({
        name: "Grep",
        toolName: "Grep",
        detailType: "search",
        detail: "approval",
        targetPath: null,
        command: null,
        cwd: null,
      }),
      expectedButtons: ["允许一次", "拒绝", "这次同类免问"],
      expectedHint: "这次任务里的搜索不再问你",
    },
    {
      name: "fetch",
      req: makePermissionRequest({
        name: "WebFetch",
        toolName: "WebFetch",
        detailType: "fetch",
        detail: "https://example.com",
        targetPath: null,
        command: null,
        cwd: null,
      }),
      expectedButtons: ["允许一次", "拒绝", "这次同类免问"],
      expectedHint: "这次任务里的联网查询不再问你",
    },
  ];

  for (const tc of zhCases) {
    const pathCheck = await verifyApprovalPath(tc.req, cwd);
    const ap: Approval = {
      ...newApproval(job, tc.req, zhCN, NOW, random, { cwd, pathCheck }),
      state: "open",
      messageId: "om_x08_" + tc.name,
    };
    const meta = approvalViewMeta(tc.req, cwd, pathCheck);
    const card = renderApprovalCard(ap, zhCN, meta);
    assert.deepEqual(buttonLabels(card), tc.expectedButtons, `zh buttons for ${tc.name}`);
    assert.ok(plainTexts(card).includes(tc.expectedHint), `zh hint for ${tc.name}: got ${JSON.stringify(plainTexts(card))}`);
    assert.ok(callbacks(card).some(v => v.c === "allow_task"), `allow_task callback kept for ${tc.name}`);
  }

  // English labels check: Allow once / Deny / Skip for identical command / Skip similar this task.
  for (const [name, req, expectedThird] of [
    ["shell", zhCases[0].req, "Skip for identical command"],
    ["edit", zhCases[1].req, "Skip similar this task"],
    ["read", zhCases[3].req, "Skip similar this task"],
  ] as const) {
    const pathCheck = await verifyApprovalPath(req, cwd);
    const ap: Approval = {
      ...newApproval(job, req, en, NOW, random, { cwd, pathCheck }),
      state: "open",
      messageId: "om_x08_en_" + name,
    };
    const meta = approvalViewMeta(req, cwd, pathCheck);
    const card = renderApprovalCard(ap, en, meta);
    assert.deepEqual(buttonLabels(card), ["Allow once", "Deny", expectedThird], `en buttons for ${name}`);
  }
});

test("P026-X-09 legacy P025 approval cards keep identical callback values and still work end-to-end without error", async t => {
  const dirRoot = await mkdtemp(join(tmpdir(), "p026x-09-"));
  t.after(() => rm(dirRoot, { recursive: true, force: true }));
  const agentDir = join(dirRoot, "daily");
  await mkdir(agentDir);

  const f = await setupLegacy(t, { cwd: agentDir });
  f.paseo.pendingPermissionsByAgent.set("agent", [shellReq("legacy-r1", "git status", agentDir)]);
  await f.emit("m-x09");
  const obs = await f.observe("legacy-r1");
  assert.ok(obs.row?.messageId);

  // Stop runtime and rewrite the persisted approval choices with exact P025 labels ("允许" / "拒绝" / "这次都允许").
  await f.restart(state => {
    const legacy = state.approvals.find(a => a.requestId === "legacy-r1");
    if (legacy) {
      legacy.choices = [
        { id: "allow", label: "允许", reply: { behavior: "allow" } },
        { id: "deny", label: "拒绝", reply: { behavior: "deny", message: "已在飞书拒绝" } },
        { id: "allow_task", label: "这次都允许", reply: { behavior: "allow" } },
      ];
    }
  });
  const stateBefore = await f.savedState();
  const ap = stateBefore.approvals.find(a => a.requestId === "legacy-r1")!;
  assert.ok(ap);
  assert.deepEqual(ap.choices.map(c => c.label), ["允许", "拒绝", "这次都允许"]);
  // Callback values remain { fb: 1, a, n, c: "allow" | "deny" | "allow_task" }.
  assert.deepEqual(
    callbacks(obs.card),
    [
      { fb: 1, a: ap.id, n: ap.nonce, c: "allow" },
      { fb: 1, a: ap.id, n: ap.nonce, c: "deny" },
      { fb: 1, a: ap.id, n: ap.nonce, c: "allow_task" },
    ],
  );

  // Clicking the legacy callback payload after restart succeeds cleanly and registers auto-allow.
  const resp = (await f.click(
    { fb: 1, a: ap.id, n: ap.nonce, c: "allow_task" },
    { openId: "owner", chatId: "chat", messageId: ap.messageId! },
  )) as CardNode;
  assert.equal(resp?.card?.type, "raw");
  await f.advanceUntil(
    async () => (await f.savedStateIfPresent())?.approvals.find(a => a.id === ap.id)?.state === "answered",
    "legacy allow_task answered",
  );
  assert.deepEqual(f.paseo.responds[0]?.response, { behavior: "allow" });
});
