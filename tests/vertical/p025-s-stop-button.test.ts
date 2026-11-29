import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { afterEach, beforeEach, type TestContext } from "node:test";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import { resetPanelFallbackForTest } from "../../server/cards/status-lane.ts";
import { renderStatusCard, statusCardUuid } from "../../server/core/status-card.ts";
import type { AgentProgress, RespondResult, TurnRead } from "../../server/core/types.ts";
import type { StopSnapshot } from "../../server/commands/stop.ts";
import type { AgentPort } from "../../server/paseo/agents.ts";
import { createRoleRuntime, createRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import { preferences } from "../../shared/settings.ts";
import type { Binding, PluginState } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark, wireCardAction, wireEvent, type CardkitCall } from "../fakes/fake-lark.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";
import { readJsonIfPresent } from "../helpers/wait.ts";

const APP_ID = "cli_00000000000000a9";
const ROLE_APP_ID = "cli_00000000000000b9";
const OWNER = "ou_owner_p025s";
const OTHER = "ou_other_p025s";
const CHAT = "oc_group_p025s";
const AGENT = "agent_p025s";
const TZ = "Asia/Shanghai";

beforeEach(() => resetPanelFallbackForTest());
afterEach(() => resetPanelFallbackForTest());

type CardNode = Record<string, unknown>;

function collectNodes(value: unknown, out: CardNode[] = []): CardNode[] {
  if (Array.isArray(value)) {
    for (const item of value) collectNodes(item, out);
  } else if (value && typeof value === "object") {
    const rec = value as CardNode;
    if (typeof rec.tag === "string") out.push(rec);
    for (const child of Object.values(rec)) collectNodes(child, out);
  }
  return out;
}

function buttonsOf(card: unknown): CardNode[] {
  return collectNodes(card).filter(node => node.tag === "button");
}

function callbackValuesOf(card: unknown): unknown[] {
  return buttonsOf(card).flatMap(btn =>
    Array.isArray(btn.behaviors)
      ? btn.behaviors.filter((b: CardNode) => b.type === "callback").map((b: CardNode) => b.value)
      : [],
  );
}

function bodyElementOf(card: unknown): { content: string } | undefined {
  return collectNodes(card).find(node => node.element_id === "body") as { content: string } | undefined;
}

function streamingModeOf(call: CardkitCall): boolean | undefined {
  return call.op === "settings" ? JSON.parse(call.body.settings).config.streaming_mode : undefined;
}

function deferred<T = void>() {
  return Promise.withResolvers<T>();
}

class StopCapablePort implements AgentPort {
  online = true;
  connected = () => this.online;
  busy = false;
  activeTurnId: string | null = "turn-1";
  turnIdByKey = new Map<string, string | null>();
  snapshotCalls: string[] = [];
  turnOfCalls: { agentId: string; after: { epoch: string; seq: number }; requestId: string }[] = [];
  cancelCalls: string[] = [];
  sends: { agentId: string; text: string; key: string }[] = [];
  snapshotGate?: Promise<void>;
  dispatchSnapshotGate?: Promise<void>;
  cancelGate?: Promise<void>;
  cancelError?: Error;
  cancelClearsBusy = true;
  finalReplyResult: { kind: "pending" } | { kind: "reply"; text: string } | { kind: "attention"; reason: "interrupted" | "error" } = { kind: "pending" };
  turnItems: Array<{ kind: "assistant"; messageId: string | null; text: string } | { kind: "break" }> = [];
  private readSeq = 0;

  async receiptsSupported() { return true; }
  async snapshot() {
    if (this.dispatchSnapshotGate) await this.dispatchSnapshotGate;
    return { archived: false, busy: this.busy };
  }
  async agentInfo() { return { archived: false, cwd: "/work" }; }
  async tail() { return { epoch: "e", seq: 1 }; }
  async submitted() { return "found" as const; }
  async send(agentId: string, text: string, requestKey: string) {
    this.busy = true;
    this.activeTurnId ??= "turn-1";
    this.sends.push({ agentId, text, key: requestKey });
    if (!this.turnIdByKey.has(requestKey)) this.turnIdByKey.set(requestKey, this.activeTurnId);
    return "accepted" as const;
  }
  async progress(): Promise<AgentProgress> {
    return { turnFound: true, phase: "writing", waiting: false };
  }
  async readTurn(_agentId: string, cursor: { epoch: string; seq: number; turnId: string | null }): Promise<TurnRead> {
    if (this.readSeq >= this.turnItems.length) {
      return { kind: "items", cursor: { ...cursor, turnId: this.activeTurnId ?? "turn-1" }, items: [], more: false };
    }
    const items = this.turnItems.slice(this.readSeq);
    this.readSeq = this.turnItems.length;
    return {
      kind: "items",
      cursor: { epoch: cursor.epoch, seq: cursor.seq + items.length, turnId: this.activeTurnId ?? "turn-1" },
      items,
      more: false,
    };
  }
  async permissions() { return []; }
  async respondPermission(): Promise<RespondResult> { return { kind: "uncertain" }; }
  async finalReply() { return this.finalReplyResult; }
  async stopSnapshot(agentId: string): Promise<StopSnapshot | null> {
    this.snapshotCalls.push(agentId);
    if (this.snapshotGate) await this.snapshotGate;
    return { archived: false, busy: this.busy, activeTurnId: this.busy ? this.activeTurnId : null };
  }
  async turnOf(agentId: string, after: { epoch: string; seq: number }, requestId: string) {
    this.turnOfCalls.push({ agentId, after, requestId });
    return this.turnIdByKey.get(requestId) ?? this.activeTurnId;
  }
  async cancelAgent(agentId: string) {
    this.cancelCalls.push(agentId);
    if (this.cancelGate) await this.cancelGate;
    if (this.cancelError) throw this.cancelError;
    if (this.cancelClearsBusy) {
      this.busy = false;
      this.activeTurnId = null;
    }
  }
  async close() {}
}

async function setupSingleApp(t: TestContext, opts: {
  locale?: "zh-CN" | "en";
  streaming?: boolean;
  approvals?: boolean;
} = {}) {
  const home = await mkdtemp(join(tmpdir(), "feishu-p025s-a-"));
  const root = join(home, "plugin-data", "feishu-bots");
  const clock = new FakeClock();
  clock.advance(Date.UTC(2026, 10, 28, 4, 34) - Date.UTC(2026, 0, 1));
  const port = new StopCapablePort();
  const lark = new FakeLarkHttp();
  const feishu = await lark.install(t);
  lark.chat = () => ({ body: { code: 0, data: { chat_mode: "group", name: "Group" } } });
  const settings = new FakeSettings(opts.locale ?? "zh-CN");

  await writeAppSecret(root, { appId: APP_ID, appSecret: "fixture" });
  const seed = new StateStore({ root });
  await seed.load();
  await seed.update(draft => {
    const binding: Binding = { chatId: CHAT, agentId: AGENT, ownerOpenId: OWNER, boundAt: "2026-11-28T04:00:00.000Z" };
    draft.bindings.push(binding);
  });
  await seed.close();

  const make = () => createRuntime({
    root,
    home: dirname(dirname(root)),
    preferences: settings.registerSettings(preferences),
    connect: async () => port,
    feishu,
    clock,
    timeZone: TZ,
    statusCards: true,
    streaming: opts.streaming === true,
    approvals: opts.approvals ?? false,
  });
  let runtime = make();
  t.after(async () => {
    await runtime.stop();
    await rm(home, { recursive: true, force: true });
  });
  await runtime.start();

  const statePath = join(root, "state.json");
  const state = async () => JSON.parse(await readFile(statePath, "utf8")) as PluginState;
  const savedJob = async (id: string) => (await state()).jobs.find(j => j.id === id);
  const stateIfPresent = () => readJsonIfPresent<PluginState>(statePath);
  const savedJobIfPresent = async (id: string) => (await stateIfPresent())?.jobs.find(j => j.id === id);

  async function until(cond: () => boolean | Promise<boolean>, label: string, stepMs = 0) {
    const end = performance.now() + 20_000;
    while (performance.now() < end) {
      if (await cond()) return;
      clock.advance(stepMs);
      await delay(15);
    }
    assert.ok(await cond(), label);
  }

  async function sendText(id: string, text: string, sender = OWNER) {
    await lark.invoke(wireEvent({
      sender: { sender_id: { open_id: sender }, sender_type: "user" },
      message: {
        message_id: id,
        chat_id: CHAT,
        chat_type: "group",
        message_type: "text",
        create_time: String(Date.parse(clock.now())),
        content: JSON.stringify({ text }),
        mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
      },
    }));
  }

  async function clickStop(value: unknown, optsClick: { openId?: string; chatId?: string; messageId: string; eventId?: string }) {
    return lark.invoke(wireCardAction(value, {
      openId: optsClick.openId ?? OWNER,
      chatId: optsClick.chatId ?? CHAT,
      messageId: optsClick.messageId,
      eventId: optsClick.eventId ?? "evt-" + Math.random().toString(16).slice(2, 10),
    })) as Promise<{ toast?: { type: string; content: string }; card?: unknown } | undefined>;
  }

  async function startJobAndCard(id: string, text = "@_bot please help") {
    await sendText(id, text);
    let found: PluginState["jobs"][number] | undefined;
    await until(async () => {
      const j = await savedJobIfPresent(id);
      if (j?.dispatch === "sent" && Boolean(j.card?.messageId)) {
        found = j;
        return true;
      }
      return false;
    }, "job dispatched and status card created", 100);
    assert.ok(found, "job dispatched and status card created");
    return { job: found, messageId: found.card!.messageId!, cardId: found.card!.cardId ?? null };
  }

  return {
    clock, port, lark, state, savedJob, stateIfPresent, savedJobIfPresent, until, sendText, clickStop, startJobAndCard,
    get runtime() { return runtime; },
    async restart() {
      await runtime.stop();
      runtime = make();
      await runtime.start();
    },
  };
}

// ---------- A01: 卡片结构（5 种非终态有按钮，4 种终态无按钮，对照 A-running / A-stopped / A-done） ----------

test("P025-S-A01-01 non-final status cards render top-right Stop button matching A-running.json; final cards omit buttons matching A-stopped.json and A-done.json", () => {
  const sampleBody = "正在逐个检查 `server/bots` 下的文件……\n\n- setup-cards.ts：新建表单与确认卡\n- management-cards.ts：我的机器人列表";
  const runningCard = renderStatusCard(
    { kind: "writing", endedAt: null },
    { texts: zhCN, entity: true, body: sampleBody, jobId: "job_sample" } as Parameters<typeof renderStatusCard>[1],
  );
  assert.deepEqual(runningCard, {
    schema: "2.0",
    config: { update_multi: true, width_mode: "compact" },
    body: {
      elements: [
        {
          tag: "column_set",
          flex_mode: "none",
          horizontal_spacing: "8px",
          columns: [
            {
              tag: "column",
              width: "weighted",
              weight: 1,
              vertical_align: "center",
              elements: [
                {
                  tag: "markdown",
                  text_size: "notation",
                  content: "<text_tag color='blue'>正在写回复</text_tag>",
                  element_id: "st",
                },
              ],
            },
            {
              tag: "column",
              width: "auto",
              vertical_align: "center",
              elements: [
                {
                  tag: "button",
                  text: { tag: "plain_text", content: "停止" },
                  type: "default",
                  behaviors: [{ type: "callback", value: { action: "stop_job", jobId: "job_sample" } }],
                  size: "small",
                  icon: { tag: "standard_icon", token: "pause_filled" },
                },
              ],
            },
          ],
        },
        {
          tag: "markdown",
          element_id: "body",
          text_size: "normal",
          content: sampleBody,
        },
      ],
    },
  });

  // All 5 non-final kinds carry the Stop button on the right of the top row (with and without spinner).
  for (const kind of ["queued", "thinking", "tool", "writing", "waiting"] as const) {
    for (const spinnerKey of [null, "img_spin"]) {
      const card = renderStatusCard(
        { kind, endedAt: null },
        { texts: zhCN, spinnerKey, jobId: "job_" + kind } as Parameters<typeof renderStatusCard>[1],
      ) as { body: { elements: CardNode[] } };
      const top = card.body.elements[0];
      assert.equal(top.tag, "column_set", `${kind} top row should be column_set`);
      const columns = top.columns as CardNode[];
      const rightCol = columns.at(-1)!;
      assert.equal(rightCol.width, "auto");
      const btns = buttonsOf(rightCol);
      assert.equal(btns.length, 1, `${kind} should have one Stop button in right column`);
      assert.deepEqual(callbackValuesOf(card), [{ action: "stop_job", jobId: "job_" + kind }]);
      assert.deepEqual(btns[0].icon, { tag: "standard_icon", token: "pause_filled" });
      assert.equal(btns[0].size, "small");
    }
  }

  // All 4 final kinds must have ZERO buttons even when jobId is supplied.
  const endedAt = "2026-11-28T04:34:00.000Z";
  for (const kind of ["done", "stopped", "cancelled", "failed"] as const) {
    const card = renderStatusCard(
      { kind, endedAt },
      { texts: zhCN, timeZone: TZ, entity: true, body: sampleBody, keepBody: true, jobId: "job_sample" } as Parameters<typeof renderStatusCard>[1],
    );
    assert.deepEqual(buttonsOf(card), [], `${kind} final card must have no buttons`);
    assert.deepEqual(callbackValuesOf(card), [], `${kind} final card must have no callbacks`);
  }

  // Exact match to A-stopped.json and A-done.json.
  assert.deepEqual(
    renderStatusCard(
      { kind: "cancelled", endedAt },
      { texts: zhCN, timeZone: TZ, entity: true, body: sampleBody, jobId: "job_sample" } as Parameters<typeof renderStatusCard>[1],
    ),
    {
      schema: "2.0",
      config: { update_multi: true, width_mode: "compact" },
      body: {
        padding: "8px 12px 8px 12px",
        elements: [
          {
            tag: "column_set",
            flex_mode: "none",
            horizontal_spacing: "8px",
            columns: [
              {
                tag: "column",
                width: "weighted",
                weight: 1,
                vertical_align: "center",
                elements: [
                  {
                    tag: "markdown",
                    icon: { tag: "standard_icon", token: "pause_filled", color: "grey" },
                    content: "**已停止**",
                  },
                ],
              },
              {
                tag: "column",
                width: "auto",
                vertical_align: "center",
                elements: [
                  {
                    tag: "div",
                    text: { tag: "plain_text", content: "12:34", text_size: "notation", text_color: "grey" },
                  },
                ],
              },
            ],
          },
          {
            tag: "div",
            text: { tag: "plain_text", content: "之前已经做完的操作不会撤销", text_size: "notation", text_color: "grey" },
          },
          { tag: "markdown", element_id: "body", text_size: "normal", content: sampleBody },
        ],
      },
    },
  );

  assert.deepEqual(
    renderStatusCard(
      { kind: "done", endedAt },
      { texts: zhCN, timeZone: TZ, entity: true, jobId: "job_sample" } as Parameters<typeof renderStatusCard>[1],
    ),
    {
      schema: "2.0",
      config: { update_multi: true, width_mode: "compact" },
      body: {
        padding: "8px 12px 8px 12px",
        elements: [
          {
            tag: "column_set",
            flex_mode: "none",
            horizontal_spacing: "8px",
            columns: [
              {
                tag: "column",
                width: "weighted",
                weight: 1,
                vertical_align: "center",
                elements: [
                  {
                    tag: "markdown",
                    icon: { tag: "standard_icon", token: "succeed_filled", color: "green" },
                    content: "**已回复**",
                  },
                ],
              },
              {
                tag: "column",
                width: "auto",
                vertical_align: "center",
                elements: [
                  {
                    tag: "div",
                    text: { tag: "plain_text", content: "12:34", text_size: "notation", text_color: "grey" },
                  },
                ],
              },
            ],
          },
        ],
      },
    },
  );
});

// ---------- A02: 主人点停止 → 立即返回「正在停止…」，后台走现有停止流程，终态「已停止 + 时间」无按钮 ----------

test("P025-S-A02-01 owner click returns stopping toast immediately, runs existing stop flow with same params as text stop, and patches final card without button", async t => {
  const f = await setupSingleApp(t, { locale: "zh-CN", streaming: false });
  const { messageId } = await f.startJobAndCard("m_a02");
  const initialCard = f.lark.sent.find(s => s.uuid === statusCardUuid("m_a02"))?.card;
  assert.deepEqual(callbackValuesOf(initialCard), [{ action: "stop_job", jobId: "m_a02" }]);

  // Hold cancelAgent so we prove the callback returns BEFORE stop finishes (well within 2500ms budget).
  const cancelGate = deferred<void>();
  t.after(() => cancelGate.resolve());
  f.port.cancelGate = cancelGate.promise;

  const response = await f.clickStop({ action: "stop_job", jobId: "m_a02" }, { messageId });
  assert.deepEqual(response, { toast: { type: "info", content: "正在停止…" } });
  await f.until(() => f.port.cancelCalls.length === 1, "cancelAgent reached in background");
  assert.deepEqual(f.port.cancelCalls, [AGENT]);
  assert.deepEqual(f.port.turnOfCalls, [{ agentId: AGENT, after: { epoch: "e", seq: 1 }, requestId: "m_a02" }]);

  cancelGate.resolve();
  await f.until(async () => Boolean((await f.savedJobIfPresent("m_a02"))?.stoppedAt), "job marked stopped", 100);
  await f.until(async () => (await f.savedJobIfPresent("m_a02"))?.card?.closed === true, "status card closed to cancelled", 1000);

  const finalPatch = f.lark.patched.findLast(p => p.messageId === messageId)!;
  assert.match(JSON.stringify(finalPatch.card), /\*\*已停止\*\*/);
  assert.match(JSON.stringify(finalPatch.card), /12:34/);
  assert.deepEqual(buttonsOf(finalPatch.card), []);
  assert.deepEqual(callbackValuesOf(finalPatch.card), []);

  // Compare with typing "停止" on a second job to prove identical stop-flow arguments.
  f.port.busy = false;
  f.port.activeTurnId = "turn-2";
  f.port.cancelGate = undefined;
  f.port.turnOfCalls.length = 0;
  f.port.cancelCalls.length = 0;
  await f.startJobAndCard("m_a02_text");
  await f.sendText("m_stop_cmd", "@_bot 停止");
  await f.until(async () => Boolean((await f.savedJobIfPresent("m_a02_text"))?.stoppedAt), "text stop settled", 100);
  assert.deepEqual(f.port.cancelCalls, [AGENT]);
  assert.deepEqual(f.port.turnOfCalls, [{ agentId: AGENT, after: { epoch: "e", seq: 1 }, requestId: "m_a02_text" }]);
});

test("P025-S-A02-02 clicking Stop on a queued (pending) status card cancels the queued job without cancelling Paseo", async t => {
  const f = await setupSingleApp(t, { locale: "zh-CN", streaming: false });
  const gate = deferred<void>();
  t.after(() => gate.resolve());
  f.port.dispatchSnapshotGate = gate.promise;
  await f.sendText("m_first", "@_bot first task");
  await f.sendText("m_queued", "@_bot queued task");
  await f.until(async () => Boolean((await f.savedJobIfPresent("m_queued"))?.card?.messageId), "queued status card sent", 100);
  const queuedJob = (await f.savedJob("m_queued"))!;
  assert.equal(queuedJob.dispatch, "pending");
  assert.equal(queuedJob.card?.shown?.kind, "queued");
  const messageId = queuedJob.card!.messageId!;
  const sent = f.lark.sent.find(s => s.uuid === statusCardUuid("m_queued"))!;
  assert.ok(JSON.stringify(sent.card).includes(zhCN.cardQueued), "must render queued label");
  assert.deepEqual(callbackValuesOf(sent.card), [{ action: "stop_job", jobId: "m_queued" }]);

  const resp = await f.clickStop({ action: "stop_job", jobId: "m_queued" }, { messageId });
  assert.deepEqual(resp, { toast: { type: "info", content: "正在停止…" } });
  await f.until(async () => (await f.savedJobIfPresent("m_queued"))?.card?.closed === true, "queued card patched closed", 1000);
  assert.ok((await f.savedJob("m_queued"))?.stoppedAt, "queued job marked stopped");
  assert.equal((await f.savedJob("m_first"))?.stoppedAt, undefined, "earlier job must remain unaffected");
  assert.equal(f.port.cancelCalls.length, 0);
  const patch = f.lark.patched.findLast(p => p.messageId === messageId)!;
  assert.match(JSON.stringify(patch.card), /\*\*已停止\*\*/);
  assert.deepEqual(buttonsOf(patch.card), []);

  // Releasing dispatch runs m_first only; the stopped queued job must never be dispatched.
  gate.resolve();
  await f.until(() => f.port.sends.length === 1, "only first job dispatched", 100);
  assert.deepEqual(f.port.sends.map(s => s.key), ["m_first"]);
});

// ---------- A03: 非主人在群里点 → 无权限 toast，停止流程未调用，零副作用 ----------

test("P025-S-A03-01 non-owner click in group returns forbidden toast with zero stop calls and zero side effects", async t => {
  const f = await setupSingleApp(t, { locale: "zh-CN", streaming: false });
  const { messageId } = await f.startJobAndCard("m_a03");

  const response = await f.clickStop({ action: "stop_job", jobId: "m_a03" }, { messageId, openId: OTHER });
  assert.deepEqual(response, { toast: { type: "error", content: zhCN.approvalForbidden } });
  await delay(50);

  assert.deepEqual(f.port.snapshotCalls, []);
  assert.deepEqual(f.port.turnOfCalls, []);
  assert.deepEqual(f.port.cancelCalls, []);
  assert.equal((await f.savedJob("m_a03"))?.stoppedAt, undefined);
  assert.equal(f.lark.sent.filter(s => s.uuid.startsWith("stop:")).length, 0);
});

// ---------- A04: 点晚了（4 个子场景：已结束 / jobId 不存在 / 卡片对不上 / 插件重启后点旧卡） ----------

test("P025-S-A04-01 clicking Stop on an already finished job returns ended toast with zero stop calls", async t => {
  const f = await setupSingleApp(t, { locale: "zh-CN", streaming: false });
  const { messageId } = await f.startJobAndCard("m_a04_done");
  f.port.finalReplyResult = { kind: "reply", text: "all done" };
  await f.until(async () => (await f.savedJobIfPresent("m_a04_done"))?.reply?.state === "sent", "reply delivered", 1000);

  const response = await f.clickStop({ action: "stop_job", jobId: "m_a04_done" }, { messageId });
  assert.deepEqual(response, { toast: { type: "info", content: "这次回答已经结束" } });
  await delay(50);
  assert.deepEqual(f.port.cancelCalls, []);
  assert.deepEqual(f.port.snapshotCalls, []);
});

test("P025-S-A04-02 clicking Stop for a nonexistent jobId returns ended toast with zero stop calls", async t => {
  const f = await setupSingleApp(t, { locale: "zh-CN", streaming: false });
  const { messageId } = await f.startJobAndCard("m_a04_real");

  const response = await f.clickStop({ action: "stop_job", jobId: "m_does_not_exist" }, { messageId });
  assert.deepEqual(response, { toast: { type: "info", content: "这次回答已经结束" } });
  await delay(50);
  assert.deepEqual(f.port.cancelCalls, []);
  assert.deepEqual(f.port.snapshotCalls, []);
});

test("P025-S-A04-03 clicking Stop when messageId or chatId mismatches the job returns ended toast with zero stop calls", async t => {
  const f = await setupSingleApp(t, { locale: "zh-CN", streaming: false });
  const { messageId } = await f.startJobAndCard("m_a04_mismatch");

  const wrongMsg = await f.clickStop({ action: "stop_job", jobId: "m_a04_mismatch" }, { messageId: "om_wrong_card" });
  assert.deepEqual(wrongMsg, { toast: { type: "info", content: "这次回答已经结束" } });

  const wrongChat = await f.clickStop({ action: "stop_job", jobId: "m_a04_mismatch" }, { messageId, chatId: "oc_wrong_chat" });
  assert.deepEqual(wrongChat, { toast: { type: "info", content: "这次回答已经结束" } });

  await delay(50);
  assert.deepEqual(f.port.cancelCalls, []);
  assert.deepEqual(f.port.snapshotCalls, []);
});

test("P025-S-A04-04 clicking an old status card after plugin restart returns ended toast with no error and zero stop calls", async t => {
  const f = await setupSingleApp(t, { locale: "zh-CN", streaming: false });
  const { messageId } = await f.startJobAndCard("m_a04_restart");

  await f.restart();

  const response = await f.clickStop({ action: "stop_job", jobId: "m_a04_restart" }, { messageId });
  assert.deepEqual(response, { toast: { type: "info", content: "这次回答已经结束" } });
  await delay(50);
  assert.deepEqual(f.port.cancelCalls, []);
  assert.deepEqual(f.port.snapshotCalls, []);
  assert.equal((await f.savedJob("m_a04_restart"))?.stoppedAt, undefined);
});

// ---------- A05: 连点两次 → 停止流程只触发一次 ----------

test("P025-S-A05-01 rapid double click invokes the stop flow only once", async t => {
  const f = await setupSingleApp(t, { locale: "zh-CN", streaming: false });
  const { messageId } = await f.startJobAndCard("m_a05");

  const snapGate = deferred<void>();
  t.after(() => snapGate.resolve());
  f.port.snapshotGate = snapGate.promise;

  const first = await f.clickStop({ action: "stop_job", jobId: "m_a05" }, { messageId, eventId: "evt-a05-1" });
  const second = await f.clickStop({ action: "stop_job", jobId: "m_a05" }, { messageId, eventId: "evt-a05-2" });
  assert.deepEqual(first, { toast: { type: "info", content: "正在停止…" } });
  assert.ok(
    second?.toast?.content === "正在停止…" || second?.toast?.content === "这次回答已经结束",
    "unexpected second click toast: " + JSON.stringify(second),
  );

  snapGate.resolve();
  await f.until(async () => Boolean((await f.savedJobIfPresent("m_a05"))?.stoppedAt), "stopped once", 100);
  await delay(50);

  assert.equal(f.port.cancelCalls.length, 1);
  assert.equal(f.port.turnOfCalls.length, 1);
  assert.equal(f.lark.sent.filter(s => s.uuid.startsWith("stop:")).length, 0);
});

// ---------- A06: 停止流程失败或超时 → 回调已返回，无 unhandledRejection，卡片不卡住 ----------

test("P025-S-A06-01 stop failure and timeout leave no unhandled rejection and card finishes normally without getting stuck", async t => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
    assert.deepEqual(unhandled, [], "no unhandled promise rejections allowed");
  });

  await t.test("cancelAgent rejects", async st => {
    const f = await setupSingleApp(st, { locale: "zh-CN", streaming: false });
    const { messageId } = await f.startJobAndCard("m_a06_err");
    f.port.cancelError = new Error("host cancel failure");

    const response = await f.clickStop({ action: "stop_job", jobId: "m_a06_err" }, { messageId });
    assert.deepEqual(response, { toast: { type: "info", content: "正在停止…" } });
    await f.until(
      () => f.lark.patched.some(p => p.messageId === messageId && JSON.stringify(p.card).includes(zhCN.cardStopUncertain)),
      "uncertain status card patched",
      500,
    );
    assert.equal(f.port.cancelCalls.length, 1);
    const uncertainPatch = f.lark.patched.findLast(p => p.messageId === messageId)!;
    assert.ok(JSON.stringify(uncertainPatch.card).includes(zhCN.cardStopUncertainDetail), "must show Paseo hint");
    assert.equal(f.lark.sent.filter(s => s.uuid.startsWith("stop:")).length, 0, "button click must not send extra notice");
    assert.equal((await f.savedJob("m_a06_err"))?.stoppedAt, undefined);

    // Turn later finishes naturally; card must not be stuck and must transition to done without button.
    f.port.finalReplyResult = { kind: "reply", text: "finished anyway" };
    await f.until(async () => (await f.savedJobIfPresent("m_a06_err"))?.card?.closed === true, "card closed as done", 1000);
    const lastPatch = f.lark.patched.findLast(p => p.messageId === messageId)!;
    assert.match(JSON.stringify(lastPatch.card), /\*\*已回复\*\*/);
    assert.deepEqual(buttonsOf(lastPatch.card), []);
  });

  await t.test("cancelAgent hangs past 15s timeout", async st => {
    const f = await setupSingleApp(st, { locale: "zh-CN", streaming: false });
    const { messageId } = await f.startJobAndCard("m_a06_timeout");
    const hang = deferred<void>();
    st.after(() => hang.resolve());
    f.port.cancelGate = hang.promise;

    const response = await f.clickStop({ action: "stop_job", jobId: "m_a06_timeout" }, { messageId });
    assert.deepEqual(response, { toast: { type: "info", content: "正在停止…" } });
    await f.until(() => f.port.cancelCalls.length === 1, "cancel started");

    // Advance past 15s STOP_CANCEL_TIMEOUT_MS -> settles as stopUncertain on status card without rejection or extra notice.
    await f.until(
      () => f.lark.patched.some(p => p.messageId === messageId && JSON.stringify(p.card).includes(zhCN.cardStopUncertain)),
      "timeout uncertain status card patched",
      2000,
    );
    assert.equal(f.lark.sent.filter(s => s.uuid.startsWith("stop:")).length, 0, "button click must not send extra notice");
    assert.equal((await f.savedJob("m_a06_timeout"))?.stoppedAt, undefined);
    f.port.finalReplyResult = { kind: "reply", text: "completed after timeout" };
    await f.until(async () => (await f.savedJobIfPresent("m_a06_timeout"))?.card?.closed === true, "card still closes cleanly", 1000);
    assert.deepEqual(buttonsOf(f.lark.patched.findLast(p => p.messageId === messageId)!.card), []);
  });
});

// ---------- A07: 终态撤按钮（流式 keepsPreview 与正常回复 + 非流式四种终态） ----------

test("P025-S-A07-01 streaming keepsPreview terminals (cancelled and stopped) disable streaming then full-update to remove button while keeping body; done collapses body and removes button", async t => {
  await t.test("streaming cancelled via Stop button", async st => {
    const f = await setupSingleApp(st, { locale: "zh-CN", streaming: true });
    const { messageId } = await f.startJobAndCard("m_a07_cancel");
    const createdCard = JSON.parse(f.lark.cardkitCalls.find(c => c.op === "create")!.body.data);
    assert.deepEqual(callbackValuesOf(createdCard), [{ action: "stop_job", jobId: "m_a07_cancel" }]);

    // Stream two chunks so streaming_mode is turned ON and body has accepted preview text.
    f.port.turnItems.push({ kind: "assistant", messageId: "am1", text: "第一句预览" });
    await f.until(() => f.lark.cardkitCalls.some(c => c.op === "update" && bodyElementOf(JSON.parse(c.body.card.data))?.content === "第一句预览"),
      "initial body put", 500);
    f.port.turnItems.push({ kind: "assistant", messageId: "am1", text: "，继续输出" });
    await f.until(() => f.lark.cardkitCalls.some(c => c.op === "content" && c.elementId === "body" && c.body.content.includes("继续输出")),
      "streaming body pushed", 500);

    const beforeStop = f.lark.cardkitCalls.length;
    const res = await f.clickStop({ action: "stop_job", jobId: "m_a07_cancel" }, { messageId });
    assert.deepEqual(res, { toast: { type: "info", content: "正在停止…" } });
    await f.until(async () => (await f.savedJobIfPresent("m_a07_cancel"))?.card?.closed === true, "cancelled card closed", 1000);

    const terminal = f.lark.cardkitCalls.slice(beforeStop);
    const offIdx = terminal.findIndex(c => streamingModeOf(c) === false);
    assert.ok(offIdx >= 0, "must disable streaming_mode before full update: " + terminal.map(c => c.op).join(","));
    const finalUpdate = terminal.slice(offIdx + 1).find(c => c.op === "update");
    assert.ok(finalUpdate, "must perform updateCardEntity after disabling streaming");
    const finalCard = JSON.parse(finalUpdate.body.card.data);
    assert.match(JSON.stringify(finalCard), /\*\*已停止\*\*/);
    assert.deepEqual(buttonsOf(finalCard), [], "Stop button must be removed on cancelled card");
    assert.equal(bodyElementOf(finalCard)?.content, "第一句预览，继续输出", "preview body must be preserved");
  });

  await t.test("streaming stopped (interrupted)", async st => {
    const f = await setupSingleApp(st, { locale: "zh-CN", streaming: true });
    await f.startJobAndCard("m_a07_int");
    f.port.turnItems.push({ kind: "assistant", messageId: "am1", text: "中断前正文" });
    await f.until(() => f.lark.cardkitCalls.some(c => c.op === "update" && bodyElementOf(JSON.parse(c.body.card.data))?.content === "中断前正文"),
      "initial body put", 500);
    f.port.turnItems.push({ kind: "assistant", messageId: "am1", text: "更多内容" });
    await f.until(() => f.lark.cardkitCalls.some(c => c.op === "content" && c.elementId === "body"),
      "streaming body pushed", 500);

    const beforeEnd = f.lark.cardkitCalls.length;
    f.port.finalReplyResult = { kind: "attention", reason: "interrupted" };
    await f.until(async () => (await f.savedJobIfPresent("m_a07_int"))?.card?.closed === true, "interrupted card closed", 1000);

    const terminal = f.lark.cardkitCalls.slice(beforeEnd);
    const offIdx = terminal.findIndex(c => streamingModeOf(c) === false);
    assert.ok(offIdx >= 0, "must disable streaming before full update");
    const finalUpdate = terminal.slice(offIdx + 1).find(c => c.op === "update");
    assert.ok(finalUpdate, "must perform updateCardEntity on interrupted card");
    const finalCard = JSON.parse(finalUpdate.body.card.data);
    assert.match(JSON.stringify(finalCard), /\*\*已中断\*\*/);
    assert.deepEqual(buttonsOf(finalCard), []);
    assert.equal(bodyElementOf(finalCard)?.content, "中断前正文更多内容");
  });

  await t.test("streaming done removes button and collapses body", async st => {
    const f = await setupSingleApp(st, { locale: "zh-CN", streaming: true });
    await f.startJobAndCard("m_a07_done");
    const created = f.lark.cardkitCalls.find(c => c.op === "create");
    assert.ok(created, "streaming card entity created");
    assert.deepEqual(callbackValuesOf(JSON.parse(created.body.data)), [{ action: "stop_job", jobId: "m_a07_done" }]);
    f.port.turnItems.push({ kind: "assistant", messageId: "am1", text: "草稿正文" });
    await f.until(() => f.lark.cardkitCalls.some(c => c.op === "update" && bodyElementOf(JSON.parse(c.body.card.data))?.content === "草稿正文"),
      "initial body put", 500);
    f.port.turnItems.push({ kind: "assistant", messageId: "am1", text: "补完" });
    await f.until(() => f.lark.cardkitCalls.some(c => c.op === "content" && c.elementId === "body"),
      "streaming on", 500);

    const beforeEnd = f.lark.cardkitCalls.length;
    f.port.finalReplyResult = { kind: "reply", text: "正式答复" };
    await f.until(async () => (await f.savedJobIfPresent("m_a07_done"))?.previewCollapsed === true, "done card collapsed", 1000);

    const terminal = f.lark.cardkitCalls.slice(beforeEnd);
    const offIdx = terminal.findIndex(c => streamingModeOf(c) === false);
    assert.ok(offIdx >= 0);
    const finalUpdate = terminal.slice(offIdx + 1).find(c => c.op === "update");
    assert.ok(finalUpdate);
    const finalCard = JSON.parse(finalUpdate.body.card.data);
    assert.match(JSON.stringify(finalCard), /\*\*已回复\*\*/);
    assert.deepEqual(buttonsOf(finalCard), []);
    assert.equal(bodyElementOf(finalCard), undefined);
  });
});

test("P025-S-A07-02 non-streaming production path removes Stop button on done, stopped, cancelled, and failed cards", async t => {
  for (const scenario of ["done", "stopped", "failed"] as const) {
    await t.test(scenario, async st => {
      const f = await setupSingleApp(st, { locale: "zh-CN", streaming: false });
      const id = "m_ns_" + scenario;
      const { messageId } = await f.startJobAndCard(id);
      const sent = f.lark.sent.find(s => s.uuid === statusCardUuid(id))!;
      assert.equal(buttonsOf(sent.card).length, 1);

      f.port.finalReplyResult = scenario === "done"
        ? { kind: "reply", text: "ok" }
        : scenario === "stopped"
        ? { kind: "attention", reason: "interrupted" }
        : { kind: "attention", reason: "error" };
      await f.until(async () => (await f.savedJobIfPresent(id))?.card?.closed === true, `${scenario} closed`, 1000);
      const patch = f.lark.patched.findLast(p => p.messageId === messageId)!;
      assert.deepEqual(buttonsOf(patch.card), [], `${scenario} non-streaming patch must remove button`);
    });
  }
});

// ---------- A08: 单应用路径 + 多机器人角色路径 ----------

test("P025-S-A08-01 multi-bot role runtime handles owner Stop click, rejects non-owner, and patches card without button", async t => {
  const root = await mkdtemp(join(tmpdir(), "feishu-p025s-role-"));
  const clock = new FakeClock();
  clock.advance(Date.UTC(2026, 10, 28, 4, 34) - Date.UTC(2026, 0, 1));
  const storage = assembleStorage(root, ROLE_APP_ID);
  await storage.secrets.write({ appId: ROLE_APP_ID, appSecret: "role-secret" });
  await storage.state.load();
  await storage.state.update(draft => {
    draft.f6AppId = ROLE_APP_ID;
    draft.verifiedFeishuIdentity = { appId: ROLE_APP_ID, openId: OWNER, verifiedAt: "2026-11-28T04:00:00.000Z" };
    draft.bindings.push({ chatId: CHAT, agentId: AGENT, ownerOpenId: OWNER, boundAt: "2026-11-28T04:00:00.000Z" });
  });
  await storage.close();

  const roleLark = new FakeLark();
  const port = new StopCapablePort();
  const role = {
    appId: ROLE_APP_ID,
    name: "RoleBot",
    description: "",
    origin: "register" as const,
    enabled: true,
    managedBy: { appId: APP_ID, openId: OWNER },
    target: { agentId: AGENT, cwd: root, ownerOpenId: OWNER, boundAt: "2026-11-28T04:00:00.000Z" },
  };
  const roleStorage = assembleStorage(root, ROLE_APP_ID);
  const runtime = createRoleRuntime(role, roleStorage, {
    home: root,
    clock,
    claimApplication: async () => async () => {},
    feishuForApp: async () => roleLark.deps,
    connectRole: async () => ({ connected: () => true, close: async () => {}, agent: port }),
    mediaLocale: () => "zh-CN",
  });
  t.after(async () => {
    await runtime.stop();
    await rm(root, { recursive: true, force: true });
  });
  await runtime.start();
  assert.equal(runtime.status().connection, "ready", "role runtime must reach ready");

  async function until(cond: () => boolean, label: string, stepMs = 0) {
    const end = performance.now() + 20_000;
    while (!cond() && performance.now() < end) {
      clock.advance(stepMs);
      await delay(15);
    }
    assert.ok(cond(), label);
  }

  // Send a message in the bound group to start a role job and its status card.
  const roleMsg = wireEvent({
    sender: { sender_id: { open_id: OWNER }, sender_type: "user" },
    message: {
      message_id: "m_role_1",
      chat_id: CHAT,
      chat_type: "group",
      message_type: "text",
      create_time: String(Date.parse(clock.now())),
      content: JSON.stringify({ text: "@_bot do work" }),
      mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
    },
  });
  (roleMsg.header as Record<string, unknown>).app_id = ROLE_APP_ID;
  await roleLark.invoke(roleMsg);
  await until(() => {
    const j = roleStorage.state.get().jobs.find(row => row.id === "m_role_1");
    return port.sends.length === 1 && Boolean(j?.card?.messageId);
  }, "role job dispatched and status card sent", 100);

  const sentStatus = roleLark.sent.find(s => s.uuid === statusCardUuid("m_role_1"))!;
  assert.deepEqual(callbackValuesOf(sentStatus.card), [{ action: "stop_job", jobId: "m_role_1" }]);
  const statusMsgId = roleStorage.state.get().jobs.find(row => row.id === "m_role_1")!.card!.messageId!;

  // Non-owner in group must be rejected with zero stop calls.
  const denyAction = wireCardAction(
    { action: "stop_job", jobId: "m_role_1" },
    { openId: OTHER, chatId: CHAT, messageId: statusMsgId, eventId: "evt-role-deny" },
  );
  (denyAction.header as Record<string, unknown>).app_id = ROLE_APP_ID;
  const denied = await roleLark.invoke(denyAction) as { toast?: { type: string; content: string } };
  assert.deepEqual(denied, { toast: { type: "error", content: zhCN.approvalForbidden } });
  assert.equal(port.cancelCalls.length, 0);

  // Owner clicks Stop -> immediate toast, existing role stop flow runs with role requestKey, card patches without button.
  const okAction = wireCardAction(
    { action: "stop_job", jobId: "m_role_1" },
    { openId: OWNER, chatId: CHAT, messageId: statusMsgId, eventId: "evt-role-ok" },
  );
  (okAction.header as Record<string, unknown>).app_id = ROLE_APP_ID;
  const accepted = await roleLark.invoke(okAction) as { toast?: { type: string; content: string } };
  assert.deepEqual(accepted, { toast: { type: "info", content: "正在停止…" } });

  await until(() => port.cancelCalls.length === 1 &&
    roleStorage.state.get().jobs.find(j => j.id === "m_role_1")?.card?.closed === true,
    "role cancel executed and card closed", 1000);
  assert.deepEqual(port.cancelCalls, [AGENT]);
  assert.equal(port.turnOfCalls.length, 1);
  assert.ok(port.turnOfCalls[0].requestId.startsWith("fb-role:"), "role stop must use job.requestKey");

  const patched = roleLark.patched.findLast(p => p.messageId === statusMsgId)!;
  assert.match(JSON.stringify(patched.card), /\*\*已停止\*\*/);
  assert.deepEqual(buttonsOf(patched.card), []);
});

// ---------- A09: 英文界面按钮和 toast ----------

test("P025-S-A09-01 English locale renders Stop button and English toasts", async t => {
  const card = renderStatusCard(
    { kind: "thinking", endedAt: null },
    { texts: en, jobId: "job_en" } as Parameters<typeof renderStatusCard>[1],
  );
  const btns = buttonsOf(card);
  assert.equal(btns.length, 1);
  assert.deepEqual(btns[0].text, { tag: "plain_text", content: "Stop" });

  const f = await setupSingleApp(t, { locale: "en", streaming: false });
  const { messageId } = await f.startJobAndCard("m_a09");
  const initial = f.lark.sent.find(s => s.uuid === statusCardUuid("m_a09"))!.card;
  assert.deepEqual(buttonsOf(initial)[0]?.text, { tag: "plain_text", content: "Stop" });

  const denied = await f.clickStop({ action: "stop_job", jobId: "m_a09" }, { messageId, openId: OTHER });
  assert.deepEqual(denied, { toast: { type: "error", content: en.approvalForbidden } });

  const stopping = await f.clickStop({ action: "stop_job", jobId: "m_a09" }, { messageId });
  assert.deepEqual(stopping, { toast: { type: "info", content: "Stopping…" } });
  await f.until(async () => Boolean((await f.savedJobIfPresent("m_a09"))?.stoppedAt), "en job stopped", 100);

  const ended = await f.clickStop({ action: "stop_job", jobId: "m_a09" }, { messageId });
  assert.deepEqual(ended, { toast: { type: "info", content: "This reply has already ended" } });
  await tick();
});
