import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createStatusLane, resetPanelFallbackForTest } from "../../server/cards/status-lane.ts";
import { renderStatusCard } from "../../server/core/status-card.ts";
import type { AgentProgress, ProgressStep, SendResult } from "../../server/core/types.ts";
import { createSharedCardBudget, type SharedCardBudget } from "../../server/extensions/budget.ts";
import { createAgentPort } from "../../server/paseo/agents.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import { FakeClock } from "../fakes/fake-clock.ts";

const APP_ID = "cli_00000000000000e3";
const OWNER = "ou_owner_rw3";
const CHAT = "oc_group_rw3";
const AGENT = "agent_rw3";
const TZ = "Asia/Shanghai";
const NOW = "2026-11-28T04:34:00.000Z";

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

function panelsOf(card: unknown): CardNode[] {
  return collectNodes(card).filter(n => n.tag === "collapsible_panel");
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
  const root = await mkdtemp(join(tmpdir(), "feishu-p025s-rw3-lane-"));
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

  const lane = createStatusLane({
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
  });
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

// ---------- P025-S-R11 (T-R3-01): 同一条助理消息跨工具累计/续写或属于正式答复候选子串时一律不进面板 ----------

test("P025-S-R11 assistant text belonging to the formal reply candidate (same messageId or trimmed substring) never enters panel", async t => {
  await t.test("text -> tool -> same messageId cumulative continuation -> end excludes prefix from panel", async () => {
    const prefix = "累计答复的第一句。";
    const final = prefix + "这里补充最终结论。";
    const midRows = [
      { turnId: "t1", item: { type: "user_message", messageId: "req", text: "request" } },
      { turnId: "t1", item: { type: "assistant_message", messageId: "same-message", text: prefix } },
      { turnId: "t1", item: { type: "tool_call", callId: "c1", name: "Read", detail: { type: "read", filePath: "x.ts" }, status: "completed", error: null } },
    ];
    const fullRows = [
      ...midRows,
      { turnId: "t1", item: { type: "assistant_message", messageId: "same-message", text: final } },
    ];
    const after = { epoch: "e", seq: 0 };

    // Mid-turn before continuation arrives: prefix is still candidate -> excluded.
    const midProg = await makeTimelinePort(midRows).progress(AGENT, after, "req");
    assert.deepEqual(midProg.steps?.map(s => s.kind), ["tool"]);

    // After same-messageId cumulative continuation arrives (both writing & done): prefix still excluded.
    const port = makeTimelinePort(fullRows);
    const formal = await port.finalReply(AGENT, after, "req", 100);
    assert.deepEqual(formal, { kind: "reply", text: final });
    const progress = await port.progress(AGENT, after, "req");
    assert.deepEqual(progress.steps?.map(s => s.kind), ["tool"], "only tool step enters panel; same-message prefix must be excluded");

    for (const view of [{ kind: "writing", endedAt: null }, { kind: "done", endedAt: NOW }] as const) {
      const card = renderStatusCard(view, { texts: zhCN, timeZone: TZ, jobId: "req", steps: progress.steps });
      const lines = panelLinesOf(panelsOf(card)[0]).map(decodeEntities);
      assert.deepEqual(lines, ["1. 读文件：x.ts"]);
      assert.ok(!lines.some(line => line.includes(prefix)), "earlier cumulative prefix must never appear in panel");
    }
  });

  await t.test("text -> tool -> same messageId non-cumulative continuation -> end excludes earlier chunk via shared messageId", async () => {
    const firstChunk = "同消息前半段。";
    const secondChunk = "同消息后半段补充。";
    const port = makeTimelinePort([
      { turnId: "t2", item: { type: "user_message", messageId: "req2", text: "go" } },
      { turnId: "t2", item: { type: "assistant_message", messageId: "msg-shared", text: firstChunk } },
      { turnId: "t2", item: { type: "tool_call", callId: "c1", name: "Read", detail: { type: "read", filePath: "y.ts" }, status: "completed", error: null } },
      { turnId: "t2", item: { type: "assistant_message", messageId: "msg-shared", text: secondChunk } },
    ]);
    const after = { epoch: "e", seq: 0 };
    const formal = await port.finalReply(AGENT, after, "req2", 100);
    assert.deepEqual(formal, { kind: "reply", text: secondChunk });
    const progress = await port.progress(AGENT, after, "req2");
    assert.deepEqual(progress.steps?.map(s => s.kind), ["tool"], "same messageId as formal candidate must not enter panel");
    const card = renderStatusCard({ kind: "done", endedAt: NOW }, { texts: zhCN, timeZone: TZ, steps: progress.steps });
    const lines = panelLinesOf(panelsOf(card)[0]).map(decodeEntities);
    assert.deepEqual(lines, ["1. 读文件：y.ts"]);
  });

  await t.test("text without messageId -> tool -> cumulative continuation without messageId excludes trimmed substring of candidate", async () => {
    const prefix = "无ID累计前缀。";
    const final = prefix + "后半段正式答复。";
    const port = makeTimelinePort([
      { turnId: "t3", item: { type: "user_message", messageId: "req3", text: "go" } },
      { turnId: "t3", item: { type: "assistant_message", text: `  ${prefix}\n` } },
      { turnId: "t3", item: { type: "tool_call", callId: "c1", name: "Read", detail: { type: "read", filePath: "z.ts" }, status: "completed", error: null } },
      { turnId: "t3", item: { type: "assistant_message", text: final } },
    ]);
    const after = { epoch: "e", seq: 0 };
    const formal = await port.finalReply(AGENT, after, "req3", 100);
    assert.deepEqual(formal, { kind: "reply", text: final });
    const progress = await port.progress(AGENT, after, "req3");
    assert.deepEqual(progress.steps?.map(s => s.kind), ["tool"], "trimmed text contained in formal candidate must be excluded");
  });

  await t.test("text A -> tool -> different messageId text B -> end includes A in panel and excludes B", async () => {
    const port = makeTimelinePort([
      { turnId: "t4", item: { type: "user_message", messageId: "req4", text: "go" } },
      { turnId: "t4", item: { type: "assistant_message", messageId: "msg-a", text: "先查一下依赖配置" } },
      { turnId: "t4", item: { type: "tool_call", callId: "c1", name: "Read", detail: { type: "read", filePath: "deps.ts" }, status: "completed", error: null } },
      { turnId: "t4", item: { type: "assistant_message", messageId: "msg-b", text: "最终答复：依赖配置正常。" } },
    ]);
    const after = { epoch: "e", seq: 0 };
    const formal = await port.finalReply(AGENT, after, "req4", 100);
    assert.deepEqual(formal, { kind: "reply", text: "最终答复：依赖配置正常。" });
    const progress = await port.progress(AGENT, after, "req4");
    assert.deepEqual(progress.steps?.map(s => s.kind), ["text", "tool"]);
    const card = renderStatusCard({ kind: "done", endedAt: NOW }, { texts: zhCN, timeZone: TZ, steps: progress.steps });
    const lines = panelLinesOf(panelsOf(card)[0]).map(decodeEntities);
    assert.deepEqual(lines, ["1. 先查一下依赖配置", "2. 读文件：deps.ts"]);
    assert.ok(!JSON.stringify(card).includes("最终答复：依赖配置正常。"));
  });

  await t.test("T02 standard three steps (tool -> narration -> tool -> final answer) stays intact", async () => {
    const port = makeTimelinePort([
      { turnId: "t5", item: { type: "user_message", messageId: "req5", text: "check build" } },
      { turnId: "t5", item: { type: "tool_call", callId: "c1", name: "read", detail: { type: "read", filePath: "package.json" }, status: "completed", error: null } },
      { turnId: "t5", item: { type: "assistant_message", messageId: "a1", text: "我先看一下脚本配置\n第二行不进面板" } },
      { turnId: "t5", item: { type: "tool_call", callId: "c2", name: "shell", detail: { type: "shell", command: "npm test" }, status: "completed", error: null } },
      { turnId: "t5", item: { type: "assistant_message", messageId: "a2", text: "FINAL_T02_CHECK" } },
    ]);
    const progress = await port.progress(AGENT, { epoch: "e", seq: 0 }, "req5");
    assert.equal(progress.steps?.length, 3);
    const card = renderStatusCard({ kind: "done", endedAt: NOW }, { texts: zhCN, timeZone: TZ, steps: progress.steps });
    assert.deepEqual(panelLinesOf(panelsOf(card)[0]).map(decodeEntities), [
      "1. 读文件：package.json",
      "2. 我先看一下脚本配置",
      "3. 运行命令：npm test",
    ]);
    assert.ok(!JSON.stringify(card).includes("FINAL_T02_CHECK"));
  });
});

// ---------- P025-S-R12 (T-R3-02): 同阶段面板更新拒收后退回遇预算占满，放行后按最新状态补发无面板更新 ----------

test("P025-S-R12 rejected same-phase panel patch whose fallback hits busy SharedCardBudget retries with latest plain card once budget opens", async t => {
  t.after(() => resetPanelFallbackForTest());

  await t.test("same-phase step-only patch rejection retries plain card after budget opens", async st => {
    resetPanelFallbackForTest();
    st.after(() => resetPanelFallbackForTest());
    const warnings: unknown[][] = [];
    st.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });

    const budget = createSharedCardBudget();
    const f = await setupLane(st, { cardBudget: budget, appId: APP_ID });
    const admit = budget.admit.bind(budget);
    const release = budget.release.bind(budget);
    let takeOnRelease = false;
    const attempts: string[] = [];
    budget.admit = (app, chat, now, intervals) => {
      const next = admit(app, chat, now, intervals);
      attempts.push(next.kind);
      return next;
    };
    budget.release = app => {
      release(app);
      if (takeOnRelease) {
        takeOnRelease = false;
        assert.equal(admit(app, CHAT, Date.parse(f.clock.now()), { globalMs: 0, chatMs: 0 }).kind, "ok");
      }
    };
    st.after(() => release(APP_ID));

    const stepA: ProgressStep = { kind: "tool", action: "read", name: "read", target: "first.ts" };
    const stepB: ProgressStep = { kind: "tool", action: "read", name: "read", target: "next.ts" };
    const id = "rw3_same_phase";
    await f.addJob(id);
    f.progressMap.set(id, { turnFound: true, phase: "tool", waiting: false, steps: [stepA] });
    f.lane.kick(id);
    await f.flush();
    await f.until(() => f.sent.length === 1 && f.store.get().jobs[0].card?.shown?.kind === "tool", "initial tool card persisted");
    assert.equal(f.sent.length, 1);
    assert.equal(panelsOf(f.sent[0].card).length, 1);
    assert.equal(f.store.get().jobs[0].card?.shown?.kind, "tool");

    // Same phase ("tool"), step count grows 1 -> 2, panel patch is business-rejected and fallback hits busy budget.
    f.progressMap.set(id, { turnFound: true, phase: "tool", waiting: false, steps: [stepA, stepB] });
    f.patchQueue.push({ kind: "rejected", code: "FEISHU_230099" });
    takeOnRelease = true;
    f.lane.kick(id);
    await f.flush(2000);
    await f.until(() => f.patched.length === 1 && attempts.at(-1) === "busy", "panel patch rejected and fallback hit busy budget");
    assert.equal(f.patched.length, 1);
    assert.equal(panelsOf(f.patched[0].card).length, 1);
    assert.equal(attempts.at(-1), "busy");
    assert.equal(warnings.length, 1);

    // Budget opens -> plain fallback patch must fire once and then clear pending fallback state.
    release(APP_ID);
    await f.until(() => f.patched.length === 2, "plain fallback patch sent after budget opens", 250);
    await f.flush(3000);
    assert.deepEqual(f.patched.map(x => panelsOf(x.card).length), [1, 0], "plain fallback patch must send after budget reopens");
    assert.equal(warnings.length, 1, "still exactly one panelFallback diagnostic");

    // Further kicks with unchanged phase emit no extra patches once fallback succeeded.
    f.lane.kick(id);
    await f.flush(3000);
    assert.equal(f.patched.length, 2, "pending fallback state must clear after successful plain patch");
  });

  await t.test("pending same-phase fallback sends latest card state when view changes before budget reopens", async st => {
    resetPanelFallbackForTest();
    st.after(() => resetPanelFallbackForTest());
    st.mock.method(console, "warn", () => {});

    const budget = createSharedCardBudget();
    const f = await setupLane(st, { cardBudget: budget, appId: APP_ID });
    const admit = budget.admit.bind(budget);
    const release = budget.release.bind(budget);
    let takeOnRelease = false;
    budget.release = app => {
      release(app);
      if (takeOnRelease) {
        takeOnRelease = false;
        assert.equal(admit(app, CHAT, Date.parse(f.clock.now()), { globalMs: 0, chatMs: 0 }).kind, "ok");
      }
    };
    st.after(() => release(APP_ID));

    const stepA: ProgressStep = { kind: "tool", action: "read", name: "read", target: "a.ts" };
    const stepB: ProgressStep = { kind: "tool", action: "read", name: "read", target: "b.ts" };
    const id = "rw3_latest_view";
    await f.addJob(id);
    f.progressMap.set(id, { turnFound: true, phase: "tool", waiting: false, steps: [stepA] });
    f.lane.kick(id);
    await f.flush();

    f.progressMap.set(id, { turnFound: true, phase: "tool", waiting: false, steps: [stepA, stepB] });
    f.patchQueue.push({ kind: "rejected", code: "FEISHU_230099" });
    takeOnRelease = true;
    f.lane.kick(id);
    await f.flush(2000);
    assert.equal(f.patched.length, 1);

    // While budget is still busy, one retry tick fires (same phase "tool") -> must NOT drop pending fallback.
    await f.flush(500);
    assert.equal(f.patched.length, 1);

    // Before budget reopens, job finishes (reply sent -> done); must still wait for budget, then send latest done card.
    await f.store.update(draft => {
      const job = draft.jobs.find(j => j.id === id)!;
      job.reply = { text: "ok", outcome: "reply", state: "sent", attempts: 1, nextAt: f.clock.now(), cardsSent: 1, messageId: "om_r", code: null };
    });
    f.lane.kick(id);
    await f.flush(500);
    assert.equal(f.patched.length, 1, "pending fallback must still wait for SharedCardBudget even after view changed to done");

    release(APP_ID);
    await f.until(() => f.store.get().jobs[0].card?.closed === true, "deferred done card closed", 250);
    await f.flush(3000);
    assert.deepEqual(f.patched.map(x => panelsOf(x.card).length), [1, 0]);
    assert.match(JSON.stringify(f.patched[1].card), /\*\*已回复\*\*/, "deferred fallback must render latest done view");
    assert.equal(f.store.get().jobs[0].card?.closed, true);
  });

  await t.test("same-phase fallback keeps retrying through 429 rate_limited backoff until sent", async st => {
    resetPanelFallbackForTest();
    st.after(() => resetPanelFallbackForTest());
    st.mock.method(console, "warn", () => {});

    const budget = createSharedCardBudget();
    const f = await setupLane(st, { cardBudget: budget, appId: APP_ID });
    const admit = budget.admit.bind(budget);
    const release = budget.release.bind(budget);
    let takeOnRelease = false;
    budget.release = app => {
      release(app);
      if (takeOnRelease) {
        takeOnRelease = false;
        assert.equal(admit(app, CHAT, Date.parse(f.clock.now()), { globalMs: 0, chatMs: 0 }).kind, "ok");
      }
    };
    st.after(() => release(APP_ID));

    const stepA: ProgressStep = { kind: "tool", action: "read", name: "read", target: "a.ts" };
    const stepB: ProgressStep = { kind: "tool", action: "read", name: "read", target: "b.ts" };
    const id = "rw3_429_fallback";
    await f.addJob(id);
    f.progressMap.set(id, { turnFound: true, phase: "tool", waiting: false, steps: [stepA] });
    f.lane.kick(id);
    await f.flush();

    f.progressMap.set(id, { turnFound: true, phase: "tool", waiting: false, steps: [stepA, stepB] });
    f.patchQueue.push(
      { kind: "rejected", code: "FEISHU_230099" },
      { kind: "rate_limited", retryAfterMs: 5000 },
    );
    takeOnRelease = true;
    f.lane.kick(id);
    await f.flush(2000);
    assert.equal(f.patched.length, 1);

    // Budget reopens -> plain fallback hits 429 -> must wait 5000ms then succeed.
    release(APP_ID);
    await f.until(() => f.patched.length === 2, "first plain fallback attempted after budget opened", 250);
    await f.flush();
    assert.deepEqual(f.patched.map(x => panelsOf(x.card).length), [1, 0], "first plain fallback attempted after budget opened");

    await f.flush(4000);
    assert.equal(f.patched.length, 2, "must still honor 5000ms rate-limit backoff");

    await f.until(() => f.patched.length === 3, "retried plain fallback after 429 backoff", 500);
    await f.flush();
    assert.deepEqual(f.patched.map(x => panelsOf(x.card).length), [1, 0, 0], "retried plain fallback after 429 backoff and succeeded");
  });

  await t.test("pending same-phase fallback clears without extra patches when target job is removed or card closed", async st => {
    resetPanelFallbackForTest();
    st.after(() => resetPanelFallbackForTest());
    st.mock.method(console, "warn", () => {});

    const budget = createSharedCardBudget();
    const f = await setupLane(st, { cardBudget: budget, appId: APP_ID });
    const admit = budget.admit.bind(budget);
    const release = budget.release.bind(budget);
    let takeOnRelease = false;
    budget.release = app => {
      release(app);
      if (takeOnRelease) {
        takeOnRelease = false;
        assert.equal(admit(app, CHAT, Date.parse(f.clock.now()), { globalMs: 0, chatMs: 0 }).kind, "ok");
      }
    };
    st.after(() => release(APP_ID));

    const stepA: ProgressStep = { kind: "tool", action: "read", name: "read", target: "a.ts" };
    const stepB: ProgressStep = { kind: "tool", action: "read", name: "read", target: "b.ts" };
    const id = "rw3_invalidated";
    await f.addJob(id);
    f.progressMap.set(id, { turnFound: true, phase: "tool", waiting: false, steps: [stepA] });
    f.lane.kick(id);
    await f.flush();

    f.progressMap.set(id, { turnFound: true, phase: "tool", waiting: false, steps: [stepA, stepB] });
    f.patchQueue.push({ kind: "rejected", code: "FEISHU_230099" });
    takeOnRelease = true;
    f.lane.kick(id);
    await f.flush(2000);
    assert.equal(f.patched.length, 1);

    // Target invalidated (job removed) before budget reopens -> zero further patches.
    await f.store.update(draft => { draft.jobs = draft.jobs.filter(j => j.id !== id); });
    release(APP_ID);
    await f.flush(3000);
    assert.equal(f.patched.length, 1, "invalidated target must clear pending fallback without patching");
  });
});
