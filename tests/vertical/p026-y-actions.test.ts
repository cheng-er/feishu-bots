import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createApprovalLane } from "../../server/cards/approval-lane.ts";
import { CARD_ACTION_BUDGET_MS, cardActionHandler } from "../../server/channel/feishu/card-action.ts";
import * as core from "../../server/core/index.ts";
import type { PermissionRequest } from "../../server/core/types.ts";
import { createMediaAgentTool } from "../../server/media/agent-tool.ts";
import { createMediaCapabilities } from "../../server/media/capabilities.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { wireCardAction } from "../fakes/fake-lark.ts";
import { appId, declaration, FakeMediaLarkHttp, installDeclaration, tempHome, TEXT } from "../g/media/media-support.ts";
import { FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import type { UploadedFileRef } from "../../shared/state.ts";
import { waitUntil } from "../helpers/wait.ts";

const now = "2026-01-01T00:00:00.000Z";
const owner = "ou_owner";
const agentId = "agent-y";
const chatId = "oc_y";
const binding = { agentId, chatId, boundAt: now, ownerOpenId: owner };

async function approvalFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "p026-y-read-"));
  const cwd = join(root, "work");
  const uploads = join(root, "uploads");
  await mkdir(cwd);
  await mkdir(uploads);
  for (const file of ["mine.txt", "another.txt", "untracked.txt"]) await writeFile(join(uploads, file), "data");
  const mine = await realpath(join(uploads, "mine.txt"));
  const other = await realpath(join(uploads, "another.txt"));
  const store = new StateStore({ root });
  await store.load();
  const job = (id: string, path: string) => ({
    id, chatId, agentId, ownerOpenId: owner, boundAt: now, appId, text: "inspect", createdAt: now,
    dispatch: "sent" as const, after: { epoch: "e1", seq: 0 }, reply: null, card: null,
    media: {
      kind: "file" as const, fileKey: "file_key", fileName: "original.txt", appId, binding, stage: "uploaded" as const,
      path: "media/files/" + id + ".txt", savedAt: now, mimeType: "text/plain",
      upload: { id: "uf_" + id, fileName: "original.txt", mimeType: "text/plain", size: 4, path },
    },
  });
  const current = job("current", mine);
  await store.update(state => { state.jobs.push(current, job("other", other)); });
  const responses: { requestId: string; reply: unknown }[] = [];
  const memoryUploads = new Map<string, UploadedFileRef[]>();
  const cards: object[] = [];
  const clock = new FakeClock(now);
  const lane = createApprovalLane({
    store, clock, gate: { wait: async () => {} }, isActive: () => true,
    isJobCurrent: id => id === current.id,
    taskUploads: id => memoryUploads.get(id),
    channel: {
      sendCard: async (_chat, card) => { cards.push(card); return { kind: "sent", messageId: "sent" }; },
      patchCard: async () => ({ kind: "sent", messageId: "sent" }),
    },
    port: {
      respondPermission: async (_agent, requestId, reply) => { responses.push({ requestId, reply }); return { kind: "resolved" }; },
    },
    logic: {
      render: (approval, meta) => core.renderApprovalCard(approval, zhCN, meta),
      applyRespond: core.applyRespond, markAnswering: core.markAnswering, markSent: core.markApprovalSent,
      reconcile: core.reconcileApprovals, staleText: () => zhCN.approvalStale,
    },
  });
  t.after(async () => { await lane.stop(); await store.close(); await rm(root, { recursive: true, force: true }); });
  const read = (path: string, fields: Partial<PermissionRequest> = {}): PermissionRequest => ({
    requestId: "permission", kind: "tool", name: "read", detailType: "read", targetPath: path,
    title: null, description: null, detail: path, actions: [{ id: "allow", label: "Allow", behavior: "allow" }],
    planText: null, questions: [], ...fields,
  });
  return { root, cwd, uploads, mine, other, lane, store, clock, current, responses, cards, read, memoryUploads };
}

test("P026-Y-13 本任务附件的结构化读自动允许并记录文件名", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const f = await approvalFixture(t);
  assert.deepEqual(await f.lane.filterAutoAllow(f.current, [f.read(f.mine)], f.cwd), { remaining: [], autoAllowedIds: ["permission"] });
  assert.deepEqual(f.responses, [{ requestId: "permission", reply: { behavior: "allow" } }]);
  assert.deepEqual(f.cards, []);
  assert.ok(warn.mock.calls.some(call => JSON.stringify(call.arguments).includes("读你发来的文件：original.txt")));
});

test("P026-Y-13 当前任务仅在内存里的群附件也直接允许并记诊断", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const f = await approvalFixture(t);
  await f.store.update(draft => { delete draft.jobs[0].media; });
  f.memoryUploads.set(f.current.id, [f.current.media.upload]);
  assert.deepEqual(await f.lane.filterAutoAllow(f.current, [f.read(f.mine)], f.cwd), { remaining: [], autoAllowedIds: ["permission"] });
  assert.deepEqual(f.responses, [{ requestId: "permission", reply: { behavior: "allow" } }]);
  assert.deepEqual(f.cards, []);
  assert.ok(warn.mock.calls.some(call => JSON.stringify(call.arguments).includes("读你发来的文件：original.txt")));
});

test("P026-Y-14 其他附件、上传目录邻居和 shell 进入人工确认", async t => {
  const f = await approvalFixture(t);
  const requests = [
    f.read(f.other, { requestId: "other-task" }),
    f.read(join(f.uploads, "untracked.txt"), { requestId: "neighbor" }),
    f.read(f.mine, { requestId: "shell", detailType: "shell", command: "cat " + f.mine, cwd: f.cwd }),
    f.read(f.mine, { requestId: "unstructured", targetPath: null }),
  ];
  assert.deepEqual(await f.lane.filterAutoAllow(f.current, requests, f.cwd), { remaining: requests, autoAllowedIds: [] });
  assert.deepEqual(f.responses, []);
  const approvals = requests.map(request => core.newApproval(f.current, request, zhCN, now, () => randomBytes(16).toString("hex"), { cwd: f.cwd }));
  await f.store.update(state => { state.approvals.push(...approvals); });
  for (const approval of approvals) f.lane.kick(approval.id);
  await waitUntil(() => { f.clock.advance(1000); return f.cards.length === requests.length; }, "approval cards");
});

test("P026-Y-15 真实路径相同才允许链接和 ..", async t => {
  const f = await approvalFixture(t);
  const alias = join(f.root, "alias");
  await symlink(f.uploads, alias, "junction");
  for (const path of [join(alias, "mine.txt"), f.cwd + sep + ".." + sep + "uploads" + sep + "mine.txt"]) {
    assert.equal(await f.lane.tryAutoAllow(f.current, f.read(path), f.cwd), true);
  }
  assert.equal(await f.lane.tryAutoAllow(f.current, f.read(join(alias, "another.txt")), f.cwd), false);
  assert.equal(await f.lane.tryAutoAllow(f.current, f.read(f.mine), f.cwd, { isLocal: false }), false);
  assert.equal(f.responses.length, 2);
});

test("P026-Y-16 发文件确认、拒绝和不确定提示，未确认不重复出站", async t => {
  const { home, root } = await tempHome(t);
  const lark = new FakeMediaLarkHttp();
  const channel = new FeishuChannel({ appId, appSecret: "fixture" }, await lark.installMedia(t));
  await channel.start(async () => {});
  t.after(() => channel.stop());
  await installDeclaration(root, declaration(agentId, chatId, now));
  await writeFile(join(home, "note.txt"), TEXT);
  const capabilities = createMediaCapabilities(root);
  await capabilities.load();
  const tool = createMediaAgentTool(root, capabilities, () => ({
    kind: "ready", appId, generation: 1, source: channel, bindings: [binding],
    snapshot: async () => ({ archived: false, cwd: home }),
  }), () => "zh-CN", () => now);
  t.after(() => tool.stop());
  await waitUntil(() => tool.approved(agentId), "media tool available");
  const context = {
    agent: { id: agentId }, signal: new AbortController().signal,
  } as Parameters<typeof tool.tool.execute>[1];
  const base = "12345678-9abc-4def-8abc-123456789ab";
  const results = [
    ["confirmed", { body: { code: 0, data: { message_id: "om_sent" } } }, "附件已发送"],
    ["rejected", { body: { code: 230001 } }, "文件已生成，但附件没发出去：飞书拒绝了请求，请检查应用权限和发布状态。"],
    ["uncertain", new Error("ACK unavailable"), "文件已生成，但暂时确认不了附件是否送到，请先看一下聊天记录，再决定要不要重发。"],
  ] as const;
  for (const [index, [status, wire, text]] of results.entries()) {
    lark.mediaResults.push(wire);
    const input = { requestId: base + index, relativePath: "note.txt" };
    const result = await tool.tool.execute(input, context);
    assert.equal((result.structuredContent as { status: string }).status, status);
    assert.equal(result.text, text);
    assert.equal(lark.mediaMessages.length, index + 1);
    const notifications = () => lark.sent.filter(row => row.uuid?.endsWith(":ack"));
    assert.equal(notifications().length, index + 1);
    assert.equal(notifications()[index].chatId, chatId);
    assert.ok(JSON.stringify(notifications()[index].card).includes(text));
    if (status === "uncertain") {
      assert.deepEqual(await tool.tool.execute(input, context), result);
      assert.equal(lark.mediaMessages.length, index + 1);
      assert.equal(notifications().length, index + 1);
    }
  }
});

test("P026-Y-18 慢按钮先回 toast，同次投递只执行一次，后台继续更新", async () => {
  const clock = new FakeClock(now);
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const updated: string[] = [];
  const handle = cardActionHandler(async action => {
    calls++;
    await release.promise;
    updated.push(action.messageId);
    return {};
  }, { clock });
  const wire = wireCardAction({ action: "update" }, { eventId: "ev_click", messageId: "om_card", chatId, openId: owner });
  const reply = handle(wire);
  let done = false;
  void reply.then(() => { done = true; });
  clock.advance(CARD_ACTION_BUDGET_MS - 1);
  await tick();
  assert.equal(done, false);
  clock.advance(1);
  const toast = { toast: { type: "info", content: "正在处理，请稍候…" } };
  assert.deepEqual(await reply, toast);
  assert.deepEqual(await handle(wire), toast);
  assert.equal(clock.pending, 0);
  assert.deepEqual(updated, []);
  release.resolve();
  await tick();
  assert.deepEqual(await handle(wire), toast);
  assert.equal(calls, 1);
  assert.deepEqual(updated, ["om_card"]);
});
