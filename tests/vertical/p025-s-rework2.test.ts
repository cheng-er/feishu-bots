import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { afterEach, beforeEach, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { roleBindingGeneration, stopRoleTasks } from "../../server/bots/role-stop.ts";
import * as statusLaneMod from "../../server/cards/status-lane.ts";
import { renderStatusCard } from "../../server/core/status-card.ts";
import type { AgentProgress, ProgressStep, RespondResult, SendResult, TurnRead } from "../../server/core/types.ts";
import type { StopSnapshot } from "../../server/commands/stop.ts";
import { createSharedCardBudget, type SharedCardBudget } from "../../server/extensions/budget.ts";
import { createAgentPort, type AgentPort } from "../../server/paseo/agents.ts";
import { createRoleRuntime, createRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import { preferences } from "../../shared/settings.ts";
import type { Binding, Job, PluginState } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark, wireCardAction, wireEvent } from "../fakes/fake-lark.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";
import { readJsonIfPresent } from "../helpers/wait.ts";

const APP_ID = "cli_00000000000000e1";
const ROLE_APP_ID = "cli_00000000000000f1";
const OWNER = "ou_owner_rw2";
const CHAT = "oc_group_rw2";
const AGENT = "agent_rw2";
const TZ = "Asia/Shanghai";
const NOW = "2026-11-28T04:34:00.000Z";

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

function panelsOf(card: unknown): CardNode[] {
  return collectNodes(card).filter(n => n.tag === "collapsible_panel");
}

function buttonsOf(card: unknown): CardNode[] {
  return collectNodes(card).filter(n => n.tag === "button");
}

function panelTitleOf(panel: CardNode): string {
  const header = panel.header as { title?: { content?: string } } | undefined;
  return header?.title?.content ?? "";
}

function panelLinesOf(panel: CardNode): string[] {
  const els = panel.elements as Array<{ content?: string }> | undefined;
  const raw = (els?.[0]?.content ?? "")
    .replace(/^<font color='grey'>/, "")
    .replace(/<\/font>$/, "");
  return raw ? raw.split("\n") : [];
}

function decodeEntities(line: string): string {
  return line.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

function resetPanelFallbackIfPresent() {
  const fn = (statusLaneMod as Record<string, unknown>).resetPanelFallbackForTest;
  if (typeof fn === "function") (fn as () => void)();
}

beforeEach(() => resetPanelFallbackIfPresent());
afterEach(() => resetPanelFallbackIfPresent());

function deferred<T = void>() {
  return Promise.withResolvers<T>();
}

function clockAt(iso: string) {
  const c = new FakeClock();
  c.advance(Date.parse(iso) - Date.parse(c.now()));
  return c;
}

function makeTimelinePort(itemsByTurn: Array<{ turnId?: string; item: Record<string, unknown> }>) {
  const entries = itemsByTurn.map((row, idx) => ({
    seqStart: idx + 1,
    seqEnd: idx + 1,
    turnId: row.turnId,
    item: row.item,
  }));
  return createAgentPort({
    receiptsSupported: () => true,
    api: {
      agents: {
        ref: () => ({
          refresh: async () => ({ agent: { archivedAt: null, status: "running", pendingPermissions: [] } }),
          waitForFinish: async () => ({ status: "idle" }),
          timeline: {
            refetch: async ({ direction, cursor }: { direction: string; cursor?: { epoch?: string; seq: number } }) => {
              if (direction === "tail") {
                return { epoch: "e", window: { maxSeq: entries.length }, entries: entries.slice(-1), hasNewer: false };
              }
              const start = cursor?.seq ?? 0;
              const slice = entries.filter(e => e.seqStart > start);
              return {
                epoch: "e",
                entries: slice,
                hasNewer: false,
                endCursor: slice.length ? { epoch: "e", seq: slice.at(-1)!.seqEnd } : cursor,
              };
            },
          },
        }),
      },
    } as unknown as Parameters<typeof createAgentPort>[0]["api"],
  });
}

async function setupLane(t: TestContext, opts: { cardBudget?: SharedCardBudget; appId?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), "feishu-p025s-rw2-lane-"));
  const clock = clockAt(NOW);
  const store = new StateStore({ root });
  await store.load();
  const progressMap = new Map<string, AgentProgress>();
  const sent: Array<{ chatId: string; card: CardNode; uuid: string }> = [];
  const patched: Array<{ messageId: string; card: CardNode }> = [];
  const sendQueue: SendResult[] = [];
  const patchQueue: SendResult[] = [];
  let inFlight = 0;
  const rawUpdate = store.update.bind(store);
  store.update = (async (...args: Parameters<StateStore["update"]>) => {
    inFlight++;
    try {
      return await rawUpdate(...args);
    } finally {
      inFlight--;
    }
  }) as StateStore["update"];

  const lane = statusLaneMod.createStatusLane({
    store,
    clock,
    texts: () => zhCN,
    progressOf: id => progressMap.get(id) ?? null,
    isActive: () => true,
    timeZone: TZ,
    ...(opts.cardBudget ? { cardBudget: opts.cardBudget, appId: opts.appId ?? APP_ID } : {}),
    channel: {
      sendCard: async (chatId, card, uuid) => {
        inFlight++;
        try {
          sent.push({ chatId, card: card as CardNode, uuid });
          return sendQueue.shift() ?? { kind: "sent", messageId: "om_" + sent.length };
        } finally {
          inFlight--;
        }
      },
      patchCard: async (messageId, card) => {
        inFlight++;
        try {
          patched.push({ messageId, card: card as CardNode });
          return patchQueue.shift() ?? { kind: "sent", messageId };
        } finally {
          inFlight--;
        }
      },
      uploadImage: async () => {
        inFlight++;
        try {
          return "img_spin";
        } finally {
          inFlight--;
        }
      },
    },
  } as Parameters<typeof statusLaneMod.createStatusLane>[0]);
  t.after(async () => {
    await lane.stop();
    await store.close();
    await rm(root, { recursive: true, force: true });
  });

  async function addJob(id: string) {
    await store.update(draft => {
      draft.jobs.push({
        id, chatId: CHAT, agentId: AGENT, ownerOpenId: OWNER, text: "hi",
        createdAt: clock.now(), dispatch: "sent", after: { epoch: "e", seq: 0 }, reply: null, card: null,
      });
    });
  }

  async function flush(advanceMs = 0) {
    if (advanceMs > 0) clock.advance(advanceMs);
    const end = performance.now() + 20_000;
    let quiet = 0;
    while (performance.now() < end) {
      if (clock.hasTimerAt(Date.parse(clock.now()))) {
        clock.advance(0);
        quiet = 0;
      } else if (inFlight > 0) {
        quiet = 0;
      } else {
        quiet++;
        if (quiet >= 4) return;
      }
      await delay(5);
    }
    throw new Error(`setupLane.flush(${advanceMs}) timed out (inFlight=${inFlight})`);
  }

  async function until(cond: () => boolean | Promise<boolean>, label = "lane condition", stepMs = 0) {
    const end = performance.now() + 20_000;
    while (!(await cond()) && performance.now() < end) {
      clock.advance(stepMs);
      await delay(5);
    }
    assert.ok(await cond(), label);
  }

  return { store, clock, lane, progressMap, sent, patched, sendQueue, patchQueue, addJob, flush, until };
}

class StopRacePort implements AgentPort {
  online = true;
  connected = () => this.online;
  busy = false;
  activeTurnId: string | null = "turn-race";
  sends: string[] = [];
  cancelCalls: string[] = [];
  turnOfCalls: string[] = [];
  dispatchSnapshotGate?: Promise<void>;
  finalReplyResult: { kind: "pending" } | { kind: "reply"; text: string } = { kind: "pending" };
  progressPhase: AgentProgress["phase"] = "writing";

  async receiptsSupported() { return true; }
  async snapshot() {
    if (this.dispatchSnapshotGate) await this.dispatchSnapshotGate;
    return { archived: false, busy: this.busy };
  }
  async agentInfo() { return { archived: false, cwd: "/work" }; }
  async tail() { return { epoch: "e", seq: 1 }; }
  async submitted() { return "found" as const; }
  async send(_agentId: string, _text: string, key: string) {
    this.busy = true;
    this.sends.push(key);
    return "accepted" as const;
  }
  async progress(): Promise<AgentProgress> {
    return { turnFound: true, phase: this.progressPhase, waiting: false };
  }
  async readTurn(_agentId: string, cursor: { epoch: string; seq: number; turnId: string | null }): Promise<TurnRead> {
    return { kind: "items", cursor: { ...cursor, turnId: this.activeTurnId }, items: [], more: false };
  }
  async permissions() { return []; }
  async respondPermission(): Promise<RespondResult> { return { kind: "uncertain" }; }
  async finalReply() { return this.finalReplyResult; }
  async stopSnapshot(): Promise<StopSnapshot | null> {
    return { archived: false, busy: this.busy, activeTurnId: this.busy ? this.activeTurnId : null };
  }
  async turnOf(_agentId: string, _after: { epoch: string; seq: number }, requestId: string) {
    this.turnOfCalls.push(requestId);
    return this.activeTurnId;
  }
  async cancelAgent(agentId: string) {
    this.cancelCalls.push(agentId);
    this.busy = false;
    this.activeTurnId = null;
  }
  async close() {}
}

// ---------- P025-S-R5 (T-R2-01): 最后一段文字绝不进面板（含文字→工具→结束、文字→工具→文字→结束） ----------

test("P025-S-R5 assistant narration enters panel only when followed by later assistant text and never duplicates formal reply", async t => {
  await t.test("text -> tool -> end excludes final answer from panel while keeping tool step", async () => {
    const answer = "FINAL_MARKER_ROUND_TWO";
    const port = makeTimelinePort([
      { turnId: "t1", item: { type: "user_message", messageId: "req", text: "request" } },
      { turnId: "t1", item: { type: "assistant_message", messageId: "m-final", text: answer } },
      { turnId: "t1", item: { type: "tool_call", callId: "tail", name: "Read", detail: { type: "read", filePath: "tail.ts" }, status: "completed", error: null } },
      { turnId: "t1", item: { type: "reasoning", text: "REASONING_MARKER" } },
    ]);
    const after = { epoch: "e", seq: 0 };
    const formal = await port.finalReply(AGENT, after, "req", 50);
    assert.deepEqual(formal, { kind: "reply", text: answer });

    const progress = await port.progress(AGENT, after, "req");
    assert.equal(progress.steps?.length, 1, "only tool step enters panel; text that became formal reply is excluded");
    assert.equal(progress.steps?.[0]?.kind, "tool");

    for (const view of [{ kind: "tool", endedAt: null }, { kind: "done", endedAt: NOW }] as const) {
      const card = renderStatusCard(view, { texts: zhCN, timeZone: TZ, jobId: "req", steps: progress.steps });
      const panel = panelsOf(card)[0];
      assert.ok(panel, "panel present for tool step");
      const decoded = panelLinesOf(panel).map(decodeEntities);
      assert.deepEqual(decoded, ["1. 读文件：tail.ts"]);
      assert.ok(!decoded.join("\n").includes(answer), "final answer must never appear in panel");
      assert.ok(!JSON.stringify(card).includes("REASONING_MARKER"));
    }
  });

  await t.test("text -> tool -> text -> end includes earlier narration in panel and excludes final text", async () => {
    const port = makeTimelinePort([
      { turnId: "t2", item: { type: "user_message", messageId: "req2", text: "check" } },
      { turnId: "t2", item: { type: "assistant_message", messageId: "m1", text: "先查一下配置\n次行忽略" } },
      { turnId: "t2", item: { type: "tool_call", callId: "c1", name: "Read", detail: { type: "read", filePath: "config.ts" }, status: "completed", error: null } },
      { turnId: "t2", item: { type: "assistant_message", messageId: "m2", text: "FINAL_SECOND_ANSWER" } },
    ]);
    const after = { epoch: "e", seq: 0 };
    const formal = await port.finalReply(AGENT, after, "req2", 50);
    assert.deepEqual(formal, { kind: "reply", text: "FINAL_SECOND_ANSWER" });

    const progress = await port.progress(AGENT, after, "req2");
    assert.equal(progress.steps?.length, 2);
    const card = renderStatusCard({ kind: "done", endedAt: NOW }, { texts: zhCN, timeZone: TZ, steps: progress.steps });
    const lines = panelLinesOf(panelsOf(card)[0]).map(decodeEntities);
    assert.deepEqual(lines, ["1. 先查一下配置", "2. 读文件：config.ts"]);
    assert.ok(!JSON.stringify(card).includes("FINAL_SECOND_ANSWER"));
    assert.ok(!JSON.stringify(card).includes("次行忽略"));
  });

  await t.test("mid-turn narration waits until a later assistant text confirms it is not the final reply", async () => {
    const midRows = [
      { turnId: "t3", item: { type: "user_message", messageId: "req3", text: "go" } },
      { turnId: "t3", item: { type: "tool_call", callId: "c1", name: "read", detail: { type: "read", filePath: "a.ts" }, status: "completed", error: null } },
      { turnId: "t3", item: { type: "assistant_message", messageId: "m1", text: "我先跑测试" } },
      { turnId: "t3", item: { type: "tool_call", callId: "c2", name: "shell", detail: { type: "shell", command: "npm test" }, status: "completed", error: null } },
    ];
    const midPort = makeTimelinePort(midRows);
    const midProg = await midPort.progress(AGENT, { epoch: "e", seq: 0 }, "req3");
    assert.equal(midProg.steps?.length, 2, "mid-turn narration stays out of panel until later assistant text appears");
    const midCard = renderStatusCard({ kind: "tool", endedAt: null }, { texts: zhCN, jobId: "req3", steps: midProg.steps });
    assert.deepEqual(panelLinesOf(panelsOf(midCard)[0]).map(decodeEntities), [
      "1. 读文件：a.ts",
      "2. 运行命令：npm test",
    ]);

    const fullPort = makeTimelinePort([
      ...midRows,
      { turnId: "t3", item: { type: "assistant_message", messageId: "m2", text: "FINAL_T02_ANSWER" } },
    ]);
    const fullProg = await fullPort.progress(AGENT, { epoch: "e", seq: 0 }, "req3");
    assert.equal(fullProg.steps?.length, 3);
    const fullCard = renderStatusCard({ kind: "done", endedAt: NOW }, { texts: zhCN, timeZone: TZ, steps: fullProg.steps });
    assert.deepEqual(panelLinesOf(panelsOf(fullCard)[0]).map(decodeEntities), [
      "1. 读文件：a.ts",
      "2. 我先跑测试",
      "3. 运行命令：npm test",
    ]);
    assert.ok(!JSON.stringify(fullCard).includes("FINAL_T02_ANSWER"));
  });
});

// ---------- P025-S-R6 (T-R2-02): 拒收退路与首次诊断全进程跨车道共享 ----------

test("P025-S-R6 panel business rejection disables panels process-wide across separate lanes with one diagnostic, while rate limit does not", async t => {
  t.after(() => resetPanelFallbackIfPresent());
  resetPanelFallbackIfPresent();

  await t.test("business rejection on one lane disables another lane in the same process", async st => {
    st.after(() => resetPanelFallbackIfPresent());
    const warnings: unknown[][] = [];
    st.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });
    const first = await setupLane(st);
    const second = await setupLane(st);
    const step: ProgressStep[] = [{ kind: "tool", action: "read", name: "read", target: "fixture.ts" }];
    const progress: AgentProgress = { turnFound: true, phase: "tool", waiting: false, steps: step };

    await first.addJob("first-role");
    first.progressMap.set("first-role", progress);
    first.sendQueue.push({ kind: "rejected", code: "FEISHU_230099" });
    first.lane.kick("first-role");
    await first.flush();
    assert.deepEqual(first.sent.map(x => panelsOf(x.card).length), [1, 0]);
    assert.equal(warnings.length, 1);

    await second.addJob("second-role");
    second.progressMap.set("second-role", progress);
    second.lane.kick("second-role");
    await second.flush();
    assert.equal(second.sent.length, 1);
    assert.equal(panelsOf(second.sent[0].card).length, 0, "process-wide disable must apply to another lane");
    assert.equal(warnings.length, 1, "first diagnostic is shared process-wide");
  });

  await t.test("rate limit on one lane leaves panels enabled on both lanes", async st => {
    st.after(() => resetPanelFallbackIfPresent());
    resetPanelFallbackIfPresent();
    const first = await setupLane(st);
    const second = await setupLane(st);
    const step: ProgressStep[] = [{ kind: "tool", action: "search", name: "search", target: "q" }];
    const progress: AgentProgress = { turnFound: true, phase: "tool", waiting: false, steps: step };

    await first.addJob("rl-1");
    first.progressMap.set("rl-1", progress);
    first.sendQueue.push({ kind: "rate_limited", retryAfterMs: 5000 });
    first.lane.kick("rl-1");
    await first.flush();
    assert.equal(panelsOf(first.sent[0].card).length, 1);

    await second.addJob("rl-2");
    second.progressMap.set("rl-2", progress);
    second.lane.kick("rl-2");
    await second.flush();
    assert.equal(panelsOf(second.sent[0].card).length, 1, "rate limit must not disable panels on other lanes");
  });
});

// ---------- P025-S-R7 (T-R2-03): 面板发卡/更新/退回重发遵守同 App SharedCardBudget ----------

test("P025-S-R7 panel sends, updates, and fallback retries respect same-App SharedCardBudget and flush latest snapshot once released", async t => {
  await t.test("single-app panel patch defers while SharedCardBudget is busy and sends latest multi-step snapshot on release", async st => {
    const home = await mkdtemp(join(tmpdir(), "feishu-p025s-rw2-budget-"));
    const root = join(home, "plugin-data", "feishu-bots");
    const clock = clockAt(NOW);
    const paseo = new FakePaseo(clock);
    paseo.finish = "timeout";
    paseo.responseItems = [];
    const lark = new FakeLarkHttp();
    const feishu = await lark.install(st);
    lark.chat = () => ({ body: { code: 0, data: { chat_mode: "group", name: "Group" } } });
    const settings = new FakeSettings("zh-CN");
    const cardBudget = createSharedCardBudget();
    let observedSteps = 0;
    const origProgress = paseo.progress.bind(paseo);
    paseo.progress = async (...args) => {
      const res = await origProgress(...args);
      if (res.turnFound) observedSteps = Math.max(observedSteps, res.steps?.length ?? 0);
      return res;
    };
    let busyChecks = 0;
    const origAdmit = cardBudget.admit.bind(cardBudget);
    cardBudget.admit = (...args) => {
      const res = origAdmit(...args);
      if (res.kind === "busy") busyChecks++;
      return res;
    };

    await writeAppSecret(root, { appId: APP_ID, appSecret: "fixture" });
    const seed = new StateStore({ root });
    await seed.load();
    await seed.update(draft => {
      const binding: Binding = { chatId: CHAT, agentId: AGENT, ownerOpenId: OWNER, boundAt: "2026-11-28T04:00:00.000Z" };
      draft.bindings.push(binding);
    });
    await seed.close();

    const runtime = createRuntime({
      root, home: dirname(dirname(root)),
      preferences: settings.registerSettings(preferences),
      connect: async () => paseo, feishu, clock, timeZone: TZ,
      statusCards: true, streaming: false, approvals: false, cardBudget,
    });
    st.after(async () => {
      cardBudget.release(APP_ID);
      await runtime.stop();
      await rm(home, { recursive: true, force: true });
    });
    await runtime.start();

    async function until(cond: () => boolean | Promise<boolean>, label: string, stepMs = 0) {
      const end = performance.now() + 20_000;
      while (performance.now() < end) {
        if (await cond()) return;
        if (stepMs > 0) clock.advance(stepMs);
        await delay(15);
      }
      assert.ok(await cond(), label);
    }

    const jobId = "rw2_budget_job";
    await lark.invoke(wireEvent({
      sender: { sender_id: { open_id: OWNER }, sender_type: "user" },
      message: {
        message_id: jobId, chat_id: CHAT, chat_type: "group", message_type: "text",
        create_time: String(Date.parse(clock.now())), content: JSON.stringify({ text: "@_bot budget" }),
        mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
      },
    }));
    await until(async () => {
      const s = await readJsonIfPresent<PluginState>(join(root, "state.json"));
      const job = s?.jobs.find(j => j.id === jobId);
      return Boolean(job?.card?.messageId) && job?.dispatch === "sent" && paseo.waits >= 1;
    }, "initial non-streaming status card created and turn dispatched", 100);

    // Hold same-App in-flight budget slot.
    const now = Date.parse(clock.now());
    assert.equal(origAdmit(APP_ID, CHAT, now, { globalMs: 0, chatMs: 0 }).kind, "ok");
    assert.equal(origAdmit(APP_ID, CHAT, now, { globalMs: 0, chatMs: 0 }).kind, "busy");

    // Steps grow 1 -> 2 while budget is held; wait until BOTH progress snapshots are observed and deferred.
    paseo.append(AGENT, jobId, { type: "tool_call", callId: "b1", name: "read", detail: { type: "read", filePath: "budget.ts" }, status: "completed", error: null });
    await until(() => observedSteps >= 1 && busyChecks >= 1, "step 1 observed and deferred by busy budget", 1000);
    paseo.append(AGENT, jobId, { type: "tool_call", callId: "b2", name: "shell", detail: { type: "shell", command: "npm test" }, status: "completed", error: null });
    await until(() => observedSteps >= 2, "step 2 observed while budget is still held", 1000);
    const busyAfterStep2 = busyChecks;
    await until(() => busyChecks > busyAfterStep2, "status lane rechecked busy budget after step 2", 250);

    assert.equal(lark.patched.filter(p => panelsOf(p.card).length > 0).length, 0,
      "panel patch must not be sent while same-App SharedCardBudget slot is busy");

    // Release budget -> deferred patch must fire with the LATEST 2-step snapshot.
    cardBudget.release(APP_ID);
    await until(() => lark.patched.some(p => panelsOf(p.card).length > 0), "deferred panel patch sent after release", 250);
    const panelPatch = lark.patched.findLast(p => panelsOf(p.card).length > 0)!;
    assert.equal(panelTitleOf(panelsOf(panelPatch.card)[0]), "<font color='grey'>处理记录 · 2 步</font>");
  });

  await t.test("panel create and fallback retry obey SharedCardBudget cooldown windows", async st => {
    st.after(() => resetPanelFallbackIfPresent());
    resetPanelFallbackIfPresent();
    const cardBudget = createSharedCardBudget();
    const f = await setupLane(st, { cardBudget, appId: APP_ID });
    const step: ProgressStep[] = [{ kind: "tool", action: "read", name: "read", target: "a.ts" }];

    // Put a 5s global/chat cooldown on the shared budget.
    const startMs = Date.parse(f.clock.now());
    assert.equal(cardBudget.admit(APP_ID, CHAT, startMs, { globalMs: 5000, chatMs: 5000 }).kind, "ok");
    cardBudget.release(APP_ID);

    await f.addJob("j_cd");
    f.progressMap.set("j_cd", { turnFound: true, phase: "tool", waiting: false, steps: step });
    f.lane.kick("j_cd");
    await f.flush(2000);
    assert.equal(f.sent.length, 0, "panel create must wait out SharedCardBudget cooldown");

    // Once cooldown expires at 5000ms, panel create sends cleanly.
    await f.flush(3500);
    assert.equal(f.sent.length, 1);
    assert.equal(panelsOf(f.sent[0].card).length, 1);
  });

  await t.test("panel rejection fallback retry also defers while SharedCardBudget is busy and sends plain fallback on release", async st => {
    st.after(() => resetPanelFallbackIfPresent());
    resetPanelFallbackIfPresent();
    st.mock.method(console, "warn", () => {});
    const cardBudget = createSharedCardBudget();
    const f = await setupLane(st, { cardBudget, appId: APP_ID });
    st.after(() => cardBudget.release(APP_ID));
    const step: ProgressStep[] = [{ kind: "tool", action: "read", name: "read", target: "fallback.ts" }];

    // Hold budget right after the first rejected panel create returns, before fallback retry acquires budget.
    const origSend = f.sent;
    const origAdmit = cardBudget.admit.bind(cardBudget);
    let admitCount = 0;
    let holdAfterFirstRelease = false;
    cardBudget.admit = (appId, chatId, now, intervals) => {
      admitCount++;
      return origAdmit(appId, chatId, now, intervals);
    };
    const origRelease = cardBudget.release.bind(cardBudget);
    cardBudget.release = (appId) => {
      origRelease(appId);
      if (holdAfterFirstRelease) {
        holdAfterFirstRelease = false;
        assert.equal(origAdmit(appId, CHAT, Date.parse(f.clock.now()), { globalMs: 0, chatMs: 0 }).kind, "ok");
      }
    };

    await f.addJob("j_fb_budget");
    f.progressMap.set("j_fb_budget", { turnFound: true, phase: "tool", waiting: false, steps: step });
    f.sendQueue.push({ kind: "rejected", code: "FEISHU_230099" });
    holdAfterFirstRelease = true;
    f.lane.kick("j_fb_budget");
    await f.flush(1000);

    assert.equal(origSend.length, 1, "fallback retry must wait while SharedCardBudget is busy");
    assert.equal(panelsOf(origSend[0].card).length, 1);
    assert.ok(admitCount >= 2, "fallback retry must check SharedCardBudget");

    origRelease(APP_ID);
    await f.flush(500);
    assert.equal(origSend.length, 2, "deferred plain fallback retry sends once budget releases");
    assert.equal(panelsOf(origSend[1].card).length, 0);
  });

  await t.test("role runtime panel patch respects same-App SharedCardBudget and flushes latest snapshot on release", async st => {
    const root = await mkdtemp(join(tmpdir(), "feishu-p025s-rw2-rolebudget-"));
    const clock = clockAt(NOW);
    const seed = assembleStorage(root, ROLE_APP_ID);
    await seed.secrets.write({ appId: ROLE_APP_ID, appSecret: "role-secret" });
    await seed.state.load();
    await seed.state.update(draft => {
      draft.f6AppId = ROLE_APP_ID;
      draft.verifiedFeishuIdentity = { appId: ROLE_APP_ID, openId: OWNER, verifiedAt: "2026-11-28T04:00:00.000Z" };
      draft.bindings.push({ chatId: CHAT, agentId: AGENT, ownerOpenId: OWNER, boundAt: "2026-11-28T04:00:00.000Z" });
    });
    await seed.close();

    const roleLark = new FakeLark();
    const cardBudget = createSharedCardBudget();
    let busyChecks = 0;
    const origRoleAdmit = cardBudget.admit.bind(cardBudget);
    cardBudget.admit = (...args) => {
      const res = origRoleAdmit(...args);
      if (res.kind === "busy") busyChecks++;
      return res;
    };
    const steps: ProgressStep[] = [];
    let observedSteps = 0;
    const port = new StopRacePort();
    port.progress = async () => {
      observedSteps = Math.max(observedSteps, steps.length);
      return {
        turnFound: true,
        phase: steps.length ? "tool" : "thinking",
        waiting: false,
        ...(steps.length ? { steps: [...steps] } : {}),
      };
    };
    const roleStorage = assembleStorage(root, ROLE_APP_ID);
    const role = {
      appId: ROLE_APP_ID, name: "RoleBot", description: "", origin: "register" as const, enabled: true,
      managedBy: { appId: APP_ID, openId: OWNER },
      target: { agentId: AGENT, cwd: root, ownerOpenId: OWNER, boundAt: "2026-11-28T04:00:00.000Z" },
    };
    const runtime = createRoleRuntime(role, roleStorage, {
      home: root, clock, cardBudget, claimApplication: async () => async () => {},
      feishuForApp: async () => roleLark.deps,
      connectRole: async () => ({ connected: () => true, close: async () => {}, agent: port }),
      mediaLocale: () => "zh-CN",
    });
    st.after(async () => {
      cardBudget.release(ROLE_APP_ID);
      await runtime.stop();
      await rm(root, { recursive: true, force: true });
    });
    await runtime.start();

    async function until(cond: () => boolean, label: string, stepMs = 0) {
      const end = performance.now() + 20_000;
      while (!cond() && performance.now() < end) {
        if (stepMs > 0) clock.advance(stepMs);
        await delay(15);
      }
      assert.ok(cond(), label);
    }

    const msg = wireEvent({
      sender: { sender_id: { open_id: OWNER }, sender_type: "user" },
      message: {
        message_id: "m_role_budget", chat_id: CHAT, chat_type: "group", message_type: "text",
        create_time: String(Date.parse(clock.now())), content: JSON.stringify({ text: "@_bot role budget" }),
        mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
      },
    });
    (msg.header as Record<string, unknown>).app_id = ROLE_APP_ID;
    await roleLark.invoke(msg);
    await until(() => {
      const job = roleStorage.state.get().jobs.find(r => r.id === "m_role_budget");
      return Boolean(job?.card?.messageId) && job?.dispatch === "sent" && port.sends.length === 1;
    }, "role initial status card created and turn dispatched", 100);

    const now = Date.parse(clock.now());
    assert.equal(origRoleAdmit(ROLE_APP_ID, CHAT, now, { globalMs: 0, chatMs: 0 }).kind, "ok");
    steps.push({ kind: "tool", action: "read", name: "read", target: "role-a.ts" });
    await until(() => observedSteps >= 1 && busyChecks >= 1, "role step 1 observed and deferred by busy budget", 1000);
    steps.push({ kind: "tool", action: "shell", name: "shell", target: "npm test" });
    await until(() => observedSteps >= 2, "role step 2 observed while budget is still held", 1000);
    const busyAfterStep2 = busyChecks;
    await until(() => busyChecks > busyAfterStep2, "role lane rechecked busy budget after step 2", 250);

    assert.equal(roleLark.patched.filter(p => panelsOf(p.card).length > 0).length, 0,
      "role panel patch must wait while same-App SharedCardBudget is busy");

    cardBudget.release(ROLE_APP_ID);
    await until(() => roleLark.patched.some(p => panelsOf(p.card).length > 0), "role deferred panel patch sent", 250);
    const panelPatch = roleLark.patched.findLast(p => panelsOf(p.card).length > 0)!;
    assert.equal(panelTitleOf(panelsOf(panelPatch.card)[0]), "<font color='grey'>处理记录 · 2 步</font>");
  });
});

// ---------- P025-S-R8 (R-R2-01): 排队任务在停止瞬间完成派发，切宿主停止时重读最新任务并成功取消 ----------

test("P025-S-R8 card stop racing with queued-to-dispatched transition reloads latest job and cancels host turn", async t => {
  await t.test("single-app queued stop follows job into dispatched turn", async st => {
    const home = await mkdtemp(join(tmpdir(), "feishu-p025s-rw2-race-"));
    const root = join(home, "plugin-data", "feishu-bots");
    const clock = clockAt(NOW);
    const port = new StopRacePort();
    const lark = new FakeLarkHttp();
    const feishu = await lark.install(st);
    lark.chat = () => ({ body: { code: 0, data: { chat_mode: "group", name: "Group" } } });
    const settings = new FakeSettings("zh-CN");

    await writeAppSecret(root, { appId: APP_ID, appSecret: "fixture" });
    const seed = new StateStore({ root });
    await seed.load();
    await seed.update(draft => {
      draft.bindings.push({ chatId: CHAT, agentId: AGENT, ownerOpenId: OWNER, boundAt: "2026-11-28T04:00:00.000Z" });
    });
    await seed.close();

    const runtime = createRuntime({
      root, home: dirname(dirname(root)),
      preferences: settings.registerSettings(preferences),
      connect: async () => port, feishu, clock, timeZone: TZ,
      statusCards: true, streaming: false, approvals: false,
    });
    const gate = deferred<void>();
    st.after(async () => {
      gate.resolve();
      await runtime.stop();
      await rm(home, { recursive: true, force: true });
    });
    await runtime.start();

    const statePath = join(root, "state.json");
    const savedJob = async (id: string) =>
      (JSON.parse(await readFile(statePath, "utf8")) as PluginState).jobs.find(j => j.id === id);
    const savedJobIfPresent = async (id: string) =>
      (await readJsonIfPresent<PluginState>(statePath))?.jobs.find(j => j.id === id);
    async function until(cond: () => boolean | Promise<boolean>, label: string, stepMs = 0) {
      const end = performance.now() + 20_000;
      while (performance.now() < end) {
        if (await cond()) return;
        if (stepMs > 0) clock.advance(stepMs);
        await delay(15);
      }
      assert.ok(await cond(), label);
    }

    const origSnap = port.snapshot.bind(port);
    let blockedDispatch = false;
    port.snapshot = async () => { blockedDispatch = true; return origSnap(); };
    port.dispatchSnapshotGate = gate.promise;

    const id = "rw2_pending_race";
    await lark.invoke(wireEvent({
      sender: { sender_id: { open_id: OWNER }, sender_type: "user" },
      message: {
        message_id: id, chat_id: CHAT, chat_type: "group", message_type: "text",
        create_time: String(Date.parse(clock.now())), content: JSON.stringify({ text: "@_bot work" }),
        mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
      },
    }));
    await until(async () => {
      const j = await savedJobIfPresent(id);
      return blockedDispatch && j?.dispatch === "pending" && Boolean(j.card?.messageId);
    }, "queued card created before dispatch", 100);

    const origUpdate = StateStore.prototype.update;
    let crossedBoundary = false;
    st.mock.method(StateStore.prototype, "update", async function (this: StateStore, mutate: (draft: PluginState) => void, beforePublish?: () => void) {
      if (!crossedBoundary && mutate.toString().includes("racedToDispatched")) {
        crossedBoundary = true;
        gate.resolve();
        await until(async () => (await savedJobIfPresent(id))?.dispatch === "sent" && port.sends.length === 1,
          "same job finishes dispatch before stop transaction", 100);
      }
      return origUpdate.call(this, mutate, beforePublish);
    });

    const msgId = (await savedJob(id))!.card!.messageId!;
    const res = await lark.invoke(wireCardAction({ action: "stop_job", jobId: id }, {
      openId: OWNER, chatId: CHAT, messageId: msgId, eventId: "evt-rw2-race",
    })) as { toast?: { content: string } };
    assert.equal(res?.toast?.content, zhCN.cardStopping);

    await until(async () => (await savedJobIfPresent(id))?.card?.closed === true, "cancelled card closed", 250);
    const job = (await savedJob(id))!;
    assert.equal(crossedBoundary, true);
    assert.equal(job.dispatch, "sent");
    assert.equal(port.cancelCalls.length, 1, "stop must reload latest dispatched job and cancel host turn");
    assert.ok(job.stoppedAt, "job must be marked stopped");
    assert.equal(lark.sent.filter(s => s.uuid.startsWith("stop:")).length, 0, "button click must not send extra stop notice");
    const lastPatch = lark.patched.findLast(p => p.messageId === msgId)!;
    assert.ok(JSON.stringify(lastPatch.card).includes(zhCN.cardCancelled), "status card must show cancelled");
    assert.ok(JSON.stringify(lastPatch.card).includes(zhCN.cardCancelledDetail), "status card must show cancelled detail");
  });

  await t.test("role queued stop follows job into dispatched turn", async st => {
    const root = await mkdtemp(join(tmpdir(), "feishu-p025s-rw2-rolerace-"));
    const clock = clockAt(NOW);
    const seed = assembleStorage(root, ROLE_APP_ID);
    await seed.secrets.write({ appId: ROLE_APP_ID, appSecret: "role-secret" });
    await seed.state.load();
    await seed.state.update(draft => {
      draft.f6AppId = ROLE_APP_ID;
      draft.verifiedFeishuIdentity = { appId: ROLE_APP_ID, openId: OWNER, verifiedAt: "2026-11-28T04:00:00.000Z" };
      draft.bindings.push({ chatId: CHAT, agentId: AGENT, ownerOpenId: OWNER, boundAt: "2026-11-28T04:00:00.000Z" });
    });
    await seed.close();

    const roleLark = new FakeLark();
    const port = new StopRacePort();
    const gate = deferred<void>();
    const roleStorage = assembleStorage(root, ROLE_APP_ID);
    const role = {
      appId: ROLE_APP_ID, name: "RoleBot", description: "", origin: "register" as const, enabled: true,
      managedBy: { appId: APP_ID, openId: OWNER },
      target: { agentId: AGENT, cwd: root, ownerOpenId: OWNER, boundAt: "2026-11-28T04:00:00.000Z" },
    };
    const runtime = createRoleRuntime(role, roleStorage, {
      home: root, clock, claimApplication: async () => async () => {},
      feishuForApp: async () => roleLark.deps,
      connectRole: async () => ({ connected: () => true, close: async () => {}, agent: port }),
      mediaLocale: () => "zh-CN",
    });
    st.after(async () => {
      gate.resolve();
      await runtime.stop();
      await rm(root, { recursive: true, force: true });
    });
    await runtime.start();
    const origSnap = port.snapshot.bind(port);
    let blockedDispatch = false;
    port.snapshot = async () => { blockedDispatch = true; return origSnap(); };
    port.dispatchSnapshotGate = gate.promise;

    async function until(cond: () => boolean, label: string, stepMs = 0) {
      const end = performance.now() + 20_000;
      while (!cond() && performance.now() < end) {
        if (stepMs > 0) clock.advance(stepMs);
        await delay(15);
      }
      assert.ok(cond(), label);
    }

    const id = "rw2_role_pending_race";
    const msg = wireEvent({
      sender: { sender_id: { open_id: OWNER }, sender_type: "user" },
      message: {
        message_id: id, chat_id: CHAT, chat_type: "group", message_type: "text",
        create_time: String(Date.parse(clock.now())), content: JSON.stringify({ text: "@_bot role race" }),
        mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
      },
    });
    (msg.header as Record<string, unknown>).app_id = ROLE_APP_ID;
    await roleLark.invoke(msg);
    await until(() => {
      const j = roleStorage.state.get().jobs.find(r => r.id === id);
      return blockedDispatch && j?.dispatch === "pending" && Boolean(j.card?.messageId);
    }, "role queued card before dispatch", 100);

    const origUpdate = roleStorage.state.update.bind(roleStorage.state);
    let crossedBoundary = false;
    roleStorage.state.update = async (mutate, beforePublish) => {
      if (!crossedBoundary && mutate.toString().includes("racedToDispatched")) {
        crossedBoundary = true;
        gate.resolve();
        await until(() => roleStorage.state.get().jobs.find(r => r.id === id)?.dispatch === "sent" && port.sends.length === 1,
          "role job finishes dispatch before stop transaction", 100);
      }
      return origUpdate(mutate, beforePublish);
    };

    const msgId = roleStorage.state.get().jobs.find(r => r.id === id)!.card!.messageId!;
    const click = wireCardAction({ action: "stop_job", jobId: id }, {
      openId: OWNER, chatId: CHAT, messageId: msgId, eventId: "evt-rw2-rolerace",
    });
    (click.header as Record<string, unknown>).app_id = ROLE_APP_ID;
    const res = await roleLark.invoke(click) as { toast?: { content: string } };
    assert.equal(res?.toast?.content, zhCN.cardStopping);

    await until(() => roleStorage.state.get().jobs.find(r => r.id === id)?.card?.closed === true, "role cancelled card closed", 250);
    const job = roleStorage.state.get().jobs.find(r => r.id === id)!;
    assert.equal(crossedBoundary, true);
    assert.equal(port.cancelCalls.length, 1);
    assert.ok(port.turnOfCalls[0].startsWith("fb-role:"));
    assert.ok(job.stoppedAt);
    assert.equal(roleLark.sent.filter(s => s.uuid.startsWith("stop:")).length, 0, "role button click must not send extra stop notice");
  });
});

// ---------- P025-S-R9 (R-R2-02): 管理端 stopRoleTasks 传入已核对的当前群代次 ----------

test("P025-S-R9 management stopRoleTasks succeeds for live group generation and still rejects stale generation", async t => {
  const target = { agentId: "agent", ownerOpenId: "owner", boundAt: "2026-01-01T00:00:00.000Z", cwd: "/tmp" };

  await t.test("current live group generation cancels active turn", async st => {
    const root = await mkdtemp(join(tmpdir(), "feishu-p025s-rw2-c4-"));
    st.after(() => rm(root, { recursive: true, force: true }));
    const state = {
      version: 1 as const, seen: [], bindings: [], pairings: [], approvals: [], groupCreations: [], jobs: [] as Job[],
      roleSessions: [{ chatId: "group", generation: "live-session", active: true }],
    };
    const generation = roleBindingGeneration(state as PluginState, target.boundAt, "group");
    assert.ok(generation && generation !== target.boundAt, "live group generation differs from target.boundAt");
    const job: Job = {
      id: "m_live", requestKey: "fb-role:live", appId: "cli_123", agentId: "agent", ownerOpenId: "owner",
      chatId: "group", boundAt: generation, createdAt: "2026-01-02T00:00:00.000Z", text: "go",
      dispatch: "sent", after: { epoch: "e", seq: 0 }, reply: null, card: null,
    };
    state.jobs.push(job);
    const store = {
      get: () => structuredClone(state) as PluginState,
      update: async (fn: (s: PluginState) => void) => { fn(state as PluginState); return structuredClone(state) as PluginState; },
    };
    let busy = true;
    let cancels = 0;
    const agent = {
      stopSnapshot: async () => ({ archived: false, busy, activeTurnId: busy ? "turn" : null }),
      turnOf: async () => "turn",
      cancelAgent: async () => { cancels++; busy = false; },
    };
    await stopRoleTasks({ root, appId: "cli_123", target, store, agent, tasks: [job.id], stillCurrent: () => true });
    assert.equal(cancels, 1);
    assert.equal(state.jobs[0].turnEnded, "canceled");
    assert.ok(state.jobs[0].stoppedAt);
  });

  await t.test("stale group generation is still rejected with zero host cancels", async st => {
    const root = await mkdtemp(join(tmpdir(), "feishu-p025s-rw2-c4stale-"));
    st.after(() => rm(root, { recursive: true, force: true }));
    const state = {
      version: 1 as const, seen: [], bindings: [], pairings: [], approvals: [], groupCreations: [],
      roleSessions: [{ chatId: "group", generation: "new-session", active: true }],
      jobs: [{
        id: "m_stale", requestKey: "fb-role:stale", appId: "cli_123", agentId: "agent", ownerOpenId: "owner",
        chatId: "group", boundAt: "old-generation", createdAt: "2026-01-02T00:00:00.000Z", text: "go",
        dispatch: "sent" as const, after: { epoch: "e", seq: 0 }, reply: null, card: null,
      }],
    };
    let cancels = 0;
    const store = {
      get: () => structuredClone(state) as PluginState,
      update: async (fn: (s: PluginState) => void) => { fn(state as PluginState); return structuredClone(state) as PluginState; },
    };
    const agent = {
      stopSnapshot: async () => ({ archived: false, busy: true, activeTurnId: "turn" }),
      turnOf: async () => "turn",
      cancelAgent: async () => { cancels++; },
    };
    await assert.rejects(
      stopRoleTasks({ root, appId: "cli_123", target, store, agent, tasks: ["m_stale"], stillCurrent: () => true }),
      /changed/,
    );
    assert.equal(cancels, 0);
  });
});

// ---------- P025-S-R10 (R-R2-03): 角色任务在阶段进度 PATCH 之后被停止，等卡关闭后终态为已停止且无按钮 ----------

test("P025-S-R10 role stop card closes with cancelled terminal header and zero buttons even after prior active phase patch", async t => {
  const root = await mkdtemp(join(tmpdir(), "feishu-p025s-rw2-a08-"));
  const clock = clockAt(NOW);
  const seed = assembleStorage(root, ROLE_APP_ID);
  await seed.secrets.write({ appId: ROLE_APP_ID, appSecret: "role-secret" });
  await seed.state.load();
  await seed.state.update(draft => {
    draft.f6AppId = ROLE_APP_ID;
    draft.verifiedFeishuIdentity = { appId: ROLE_APP_ID, openId: OWNER, verifiedAt: "2026-11-28T04:00:00.000Z" };
    draft.bindings.push({ chatId: CHAT, agentId: AGENT, ownerOpenId: OWNER, boundAt: "2026-11-28T04:00:00.000Z" });
  });
  await seed.close();

  const roleLark = new FakeLark();
  const port = new StopRacePort();
  const roleStorage = assembleStorage(root, ROLE_APP_ID);
  const role = {
    appId: ROLE_APP_ID, name: "RoleBot", description: "", origin: "register" as const, enabled: true,
    managedBy: { appId: APP_ID, openId: OWNER },
    target: { agentId: AGENT, cwd: root, ownerOpenId: OWNER, boundAt: "2026-11-28T04:00:00.000Z" },
  };
  const runtime = createRoleRuntime(role, roleStorage, {
    home: root, clock, claimApplication: async () => async () => {},
    feishuForApp: async () => roleLark.deps,
    connectRole: async () => ({ connected: () => true, close: async () => {}, agent: port }),
    mediaLocale: () => "zh-CN",
  });
  t.after(async () => {
    await runtime.stop();
    await rm(root, { recursive: true, force: true });
  });
  await runtime.start();

  async function until(cond: () => boolean, label: string, stepMs = 0) {
    const end = performance.now() + 20_000;
    while (!cond() && performance.now() < end) {
      if (stepMs > 0) clock.advance(stepMs);
      await delay(15);
    }
    assert.ok(cond(), label);
  }

  const msg = wireEvent({
    sender: { sender_id: { open_id: OWNER }, sender_type: "user" },
    message: {
      message_id: "m_rw2_r10", chat_id: CHAT, chat_type: "group", message_type: "text",
      create_time: String(Date.parse(clock.now())), content: JSON.stringify({ text: "@_bot work" }),
      mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
    },
  });
  (msg.header as Record<string, unknown>).app_id = ROLE_APP_ID;
  await roleLark.invoke(msg);
  await until(() => {
    const j = roleStorage.state.get().jobs.find(r => r.id === "m_rw2_r10");
    return port.sends.length === 1 && Boolean(j?.card?.messageId);
  }, "role job started", 100);
  const msgId = roleStorage.state.get().jobs.find(r => r.id === "m_rw2_r10")!.card!.messageId!;

  // Wait for active progress patch ("writing") first, reproducing the exact A08 race condition.
  await until(() => roleLark.patched.some(p => p.messageId === msgId), "active writing patch fired", 500);
  assert.match(JSON.stringify(roleLark.patched.at(-1)!.card), /正在写回复/);

  const click = wireCardAction({ action: "stop_job", jobId: "m_rw2_r10" }, {
    openId: OWNER, chatId: CHAT, messageId: msgId, eventId: "evt-rw2-r10-stop",
  });
  (click.header as Record<string, unknown>).app_id = ROLE_APP_ID;
  assert.deepEqual(await roleLark.invoke(click), { toast: { type: "info", content: zhCN.cardStopping } });

  await until(() => port.cancelCalls.length === 1 &&
    roleStorage.state.get().jobs.find(r => r.id === "m_rw2_r10")?.card?.closed === true,
    "card closed at cancelled terminal state", 1000);
  const last = roleLark.patched.findLast(p => p.messageId === msgId)!;
  assert.match(JSON.stringify(last.card), /\*\*已停止\*\*/);
  assert.deepEqual(buttonsOf(last.card), []);
});
