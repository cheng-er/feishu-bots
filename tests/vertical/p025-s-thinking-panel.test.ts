import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { afterEach, beforeEach, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createStatusLane, resetPanelFallbackForTest } from "../../server/cards/status-lane.ts";
import { renderStatusCard, statusCardUuid } from "../../server/core/status-card.ts";
import type { AgentProgress, SendResult } from "../../server/core/types.ts";
import { createAgentPort, type AgentPort } from "../../server/paseo/agents.ts";
import { createRoleRuntime, createRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import { preferences } from "../../shared/settings.ts";
import type { Binding, Job, PluginState } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark, wireCardAction, wireEvent } from "../fakes/fake-lark.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";
import { readJsonIfPresent } from "../helpers/wait.ts";

const APP_ID = "cli_00000000000000c9";
const ROLE_APP_ID = "cli_00000000000000d9";
const OWNER = "ou_owner_p025s3";
const CHAT = "oc_group_p025s3";
const AGENT = "agent_p025s3";
const TZ = "Asia/Shanghai";
const NOW = "2026-11-28T04:34:00.000Z";

beforeEach(() => resetPanelFallbackForTest());
afterEach(() => resetPanelFallbackForTest());
const MAX_CARD_BYTES = 12288;

type CardNode = Record<string, unknown>;
type StepLike =
  | { kind: "tool"; action: "read" | "search" | "shell" | "edit" | "browse" | "other"; name: string; target: string | null }
  | { kind: "text"; text: string };
type ProgressWithSteps = AgentProgress & { steps?: StepLike[] };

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

function panelContentOf(panel: CardNode): string {
  const els = panel.elements as Array<{ content?: string }> | undefined;
  return els?.[0]?.content ?? "";
}

function panelLinesOf(panel: CardNode): string[] {
  const raw = panelContentOf(panel)
    .replace(/^<font color='grey'>/, "")
    .replace(/<\/font>$/, "");
  return raw ? raw.split("\n") : [];
}

function renderCardWithSteps(
  view: Parameters<typeof renderStatusCard>[0],
  opts: Parameters<typeof renderStatusCard>[1] & { steps?: readonly StepLike[]; maxBytes?: number },
): CardNode {
  return renderStatusCard(view, opts as Parameters<typeof renderStatusCard>[1]) as CardNode;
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

function deferred<T = void>() {
  return Promise.withResolvers<T>();
}

function clockAt(iso: string) {
  const c = new FakeClock();
  c.advance(Date.parse(iso) - Date.parse(c.now()));
  return c;
}

async function setupSingleApp(t: TestContext, opts: { locale?: "zh-CN" | "en"; streaming?: boolean } = {}) {
  const home = await mkdtemp(join(tmpdir(), "feishu-p025s3-"));
  const root = join(home, "plugin-data", "feishu-bots");
  const clock = clockAt(NOW);
  const paseo = new FakePaseo(clock);
  paseo.finish = "timeout";
  paseo.responseItems = [];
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
    connect: async () => paseo,
    feishu,
    clock,
    timeZone: TZ,
    statusCards: true,
    streaming: opts.streaming === true,
    approvals: false,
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
      if (stepMs > 0) clock.advance(stepMs);
      await delay(15);
    }
    assert.ok(await cond(), label);
  }

  async function sendText(id: string, text = "@_bot help me") {
    await lark.invoke(wireEvent({
      sender: { sender_id: { open_id: OWNER }, sender_type: "user" },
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

  function appendItem(turnId: string, item: Record<string, unknown>) {
    paseo.append(AGENT, turnId, item as Parameters<FakePaseo["append"]>[2]);
  }

  return {
    clock, paseo, lark, root, state, savedJob, stateIfPresent, savedJobIfPresent, until, sendText, appendItem,
    get runtime() { return runtime; },
    async restart() {
      await runtime.stop();
      runtime = make();
      await runtime.start();
    },
  };
}

async function setupLane(t: TestContext, opts: { locale?: "zh-CN" | "en"; streaming?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "feishu-p025s3-lane-"));
  const clock = clockAt(NOW);
  const store = new StateStore({ root });
  await store.load();
  const progressMap = new Map<string, ProgressWithSteps>();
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
    texts: () => (opts.locale === "en" ? en : zhCN),
    progressOf: id => progressMap.get(id) ?? null,
    isActive: () => true,
    timeZone: TZ,
    streaming: opts.streaming === true,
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

  async function addJob(id: string, overrides: Partial<Job> = {}) {
    await store.update(draft => {
      draft.jobs.push({
        id,
        chatId: CHAT,
        agentId: AGENT,
        ownerOpenId: OWNER,
        text: "hi",
        createdAt: clock.now(),
        dispatch: "sent",
        after: { epoch: "e", seq: 0 },
        reply: null,
        card: null,
        ...overrides,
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

// ---------- T01: 只有一段文字 → 无面板，与 b0eb81f 逐字一致 ----------

test("P025-S-T01 single text segment produces zero steps and renders identically to b0eb81f without panel", async () => {
  const plainPort = makeTimelinePort([
    { turnId: "t1", item: { type: "user_message", messageId: "k1", text: "hi" } },
    { turnId: "t1", item: { type: "assistant_message", messageId: "a1", text: "Just a direct reply." } },
  ]);
  const plainProg = await plainPort.progress(AGENT, { epoch: "e", seq: 0 }, "k1") as ProgressWithSteps;
  assert.equal(plainProg.turnFound, true);
  assert.equal(plainProg.phase, "writing");
  assert.equal(plainProg.steps?.length ?? 0, 0);

  const baselineWriting = renderStatusCard({ kind: "writing", endedAt: null }, { texts: zhCN, jobId: "j1" });
  const withEmptySteps = renderCardWithSteps({ kind: "writing", endedAt: null }, { texts: zhCN, jobId: "j1", steps: [] });
  assert.deepEqual(withEmptySteps, baselineWriting);
  assert.deepEqual(panelsOf(withEmptySteps), []);

  const baselineDone = renderStatusCard({ kind: "done", endedAt: NOW }, { texts: zhCN, timeZone: TZ, jobId: "j1" });
  const doneEmptySteps = renderCardWithSteps({ kind: "done", endedAt: NOW }, { texts: zhCN, timeZone: TZ, jobId: "j1", steps: [] });
  assert.deepEqual(doneEmptySteps, baselineDone);
  assert.deepEqual(panelsOf(doneEmptySteps), []);

  // Reverse check: a turn with 1 tool call DOES collect 1 step and DOES render a panel.
  const toolPort = makeTimelinePort([
    { turnId: "t2", item: { type: "user_message", messageId: "k2", text: "hi" } },
    { turnId: "t2", item: { type: "tool_call", callId: "c1", name: "read", detail: { type: "read", filePath: "a.ts" }, status: "completed", error: null } },
  ]);
  const toolProg = await toolPort.progress(AGENT, { epoch: "e", seq: 0 }, "k2") as ProgressWithSteps;
  assert.equal(toolProg.steps?.length, 1);
});

// ---------- T02: 读文件 + 中间说明 + 运行命令 + 最终回答 → 3 步收起面板，最终回答不在卡内 ----------

test("P025-S-T02 read, narration, shell, then final answer renders collapsed 3-step panel and excludes final answer", async () => {
  const port = makeTimelinePort([
    { turnId: "t1", item: { type: "user_message", messageId: "k1", text: "check build" } },
    { turnId: "t1", item: { type: "tool_call", callId: "c1", name: "read", detail: { type: "read", filePath: "package.json" }, status: "running", error: null } },
    // Same callId completion update must NOT duplicate the step.
    { turnId: "t1", item: { type: "tool_call", callId: "c1", name: "read", detail: { type: "read", filePath: "package.json" }, status: "completed", error: null } },
    { turnId: "t1", item: { type: "assistant_message", messageId: "a1", text: "我先看一下脚本配置\n第二行不进面板" } },
    { turnId: "t1", item: { type: "tool_call", callId: "c2", name: "shell", detail: { type: "shell", command: "npm test" }, status: "completed", error: null } },
    { turnId: "t1", item: { type: "assistant_message", messageId: "a2", text: "FINAL_ANSWER_MUST_NOT_APPEAR" } },
  ]);
  const prog = await port.progress(AGENT, { epoch: "e", seq: 0 }, "k1") as ProgressWithSteps;
  assert.equal(prog.turnFound, true);
  assert.equal(prog.phase, "writing");
  assert.equal(prog.steps?.length, 3);

  const card = renderCardWithSteps(
    { kind: "writing", endedAt: null },
    { texts: zhCN, jobId: "j_t02", steps: prog.steps },
  );
  const bodyEls = (card.body as { elements: CardNode[] }).elements;
  assert.equal(bodyEls.length, 2, "must contain top row (phase + stop button) and collapsed panel only, no body text outside panel");
  assert.equal(buttonsOf(bodyEls[0]).length, 1, "top row keeps Stop button");
  assert.equal(bodyEls[1].tag, "collapsible_panel");

  const panel = bodyEls[1];
  assert.equal(panel.element_id, "steps");
  assert.equal(panel.expanded, false);
  assert.equal(panel.background_color, "grey-50");
  assert.deepEqual(panel.border, { color: "grey", corner_radius: "6px" });
  assert.equal(panel.vertical_spacing, "4px");
  assert.equal(panel.padding, "6px 8px 6px 8px");
  assert.deepEqual(panel.header, {
    title: { tag: "markdown", content: "<font color='grey'>处理记录 · 3 步</font>", text_size: "notation" },
    vertical_align: "center",
    icon: { tag: "standard_icon", token: "down-small-ccm_outlined", color: "grey", size: "16px 16px" },
    icon_position: "follow_text",
    icon_expanded_angle: -180,
  });

  const lines = panelLinesOf(panel);
  assert.deepEqual(lines, [
    "1. 读文件：package.json",
    "2. 我先看一下脚本配置",
    "3. 运行命令：npm test",
  ]);
  const fullJson = JSON.stringify(card);
  assert.ok(!fullJson.includes("FINAL_ANSWER_MUST_NOT_APPEAR"), "final answer must never appear in card");
  assert.ok(!fullJson.includes("第二行不进面板"), "intermediate narration only keeps first line");
});

// ---------- T03: reasoning 条目不出现在卡片任何地方 ----------

test("P025-S-T03 reasoning entries never appear in steps or rendered card", async () => {
  const port = makeTimelinePort([
    { turnId: "t1", item: { type: "user_message", messageId: "k1", text: "go" } },
    { turnId: "t1", item: { type: "reasoning", text: "SECRET_REASONING_BEFORE" } },
    { turnId: "t1", item: { type: "tool_call", callId: "c1", name: "read", detail: { type: "read", filePath: "README.md" }, status: "completed", error: null } },
    { turnId: "t1", item: { type: "reasoning", text: "SECRET_REASONING_AFTER" } },
    { turnId: "t1", item: { type: "assistant_message", messageId: "a1", text: "Done." } },
  ]);
  const prog = await port.progress(AGENT, { epoch: "e", seq: 0 }, "k1") as ProgressWithSteps;
  assert.equal(prog.steps?.length, 1);
  const card = renderCardWithSteps({ kind: "writing", endedAt: null }, { texts: zhCN, jobId: "j_t03", steps: prog.steps });
  const json = JSON.stringify(card);
  assert.equal(panelsOf(card).length, 1);
  assert.ok(!json.includes("SECRET_REASONING_BEFORE"));
  assert.ok(!json.includes("SECRET_REASONING_AFTER"));
});

// ---------- T04: 工具名翻译（五类 + 认不出 + 无目标 + 英文） ----------

test("P025-S-T04 translates all five tool categories, unknown tools, missing targets, and fallback names in zh-CN and en", async () => {
  const port = makeTimelinePort([
    { turnId: "t1", item: { type: "user_message", messageId: "k1", text: "go" } },
    { turnId: "t1", item: { type: "tool_call", callId: "c1", name: "Read", detail: { type: "read", filePath: "src/app.ts" }, status: "completed", error: null } },
    { turnId: "t1", item: { type: "tool_call", callId: "c2", name: "Grep", detail: { type: "search", query: "handleStop", toolName: "grep" }, status: "completed", error: null } },
    { turnId: "t1", item: { type: "tool_call", callId: "c3", name: "Bash", detail: { type: "shell", command: "git status" }, status: "completed", error: null } },
    { turnId: "t1", item: { type: "tool_call", callId: "c4", name: "Edit", detail: { type: "edit", filePath: "src/a.ts" }, status: "completed", error: null } },
    { turnId: "t1", item: { type: "tool_call", callId: "c5", name: "WebFetch", detail: { type: "fetch", url: "https://example.com" }, status: "completed", error: null } },
    { turnId: "t1", item: { type: "tool_call", callId: "c6", name: "search_web", detail: { type: "search", query: "feishu card", toolName: "web_search" }, status: "completed", error: null } },
    { turnId: "t1", item: { type: "tool_call", callId: "c7", name: "calendarSync", detail: { type: "unknown", input: {}, output: null }, status: "completed", error: null } },
    { turnId: "t1", item: { type: "tool_call", callId: "c8", name: "Bash", detail: { type: "unknown", input: {}, output: null }, status: "completed", error: null } },
    { turnId: "t1", item: { type: "tool_call", callId: "c9", name: "apply_patch", detail: { type: "unknown", input: { file_path: "src/b.ts" }, output: null }, status: "completed", error: null } },
  ]);
  const prog = await port.progress(AGENT, { epoch: "e", seq: 0 }, "k1") as ProgressWithSteps;
  assert.equal(prog.steps?.length, 9);

  const zhCard = renderCardWithSteps({ kind: "tool", endedAt: null }, { texts: zhCN, jobId: "j_zh", steps: prog.steps });
  assert.deepEqual(panelLinesOf(panelsOf(zhCard)[0]), [
    "1. 读文件：src/app.ts",
    "2. 搜索：handleStop",
    "3. 运行命令：git status",
    "4. 改文件：src/a.ts",
    "5. 查网页：https://example.com",
    "6. 查网页：feishu card",
    "7. 使用工具：calendarSync",
    "8. 运行命令",
    "9. 改文件：src/b.ts",
  ]);

  const enCard = renderCardWithSteps({ kind: "tool", endedAt: null }, { texts: en, jobId: "j_en", steps: prog.steps });
  assert.equal(panelTitleOf(panelsOf(enCard)[0]), "<font color='grey'>Activity · 9 steps</font>");
  assert.deepEqual(panelLinesOf(panelsOf(enCard)[0]), [
    "1. Read file: src/app.ts",
    "2. Search: handleStop",
    "3. Run command: git status",
    "4. Edit file: src/a.ts",
    "5. Browse: https://example.com",
    "6. Browse: feishu card",
    "7. Use tool: calendarSync",
    "8. Run command",
    "9. Edit file: src/b.ts",
  ]);
});

// ---------- T05: 特殊字符转义、反引号、<at> 净化、单行、80 字符截断 ----------

test("P025-S-T05 escapes markdown/backticks/<at>, collapses newlines, and truncates 200-char commands to 80 chars", () => {
  const longCmd = "echo " + "a".repeat(200);
  const steps: StepLike[] = [
    { kind: "text", text: "check *bold* _it_ [a](b) `code` <at id=ou_x></at>\nsecond line" },
    { kind: "tool", action: "shell", name: "shell", target: longCmd },
  ];
  const card = renderCardWithSteps({ kind: "tool", endedAt: null }, { texts: zhCN, jobId: "j_t05", steps });
  const lines = panelLinesOf(panelsOf(card)[0]);
  assert.equal(lines.length, 2);

  const line1Body = lines[0].replace(/^1\. /, "");
  assert.ok(!/[\r\n]/.test(line1Body), "must be single line");
  assert.ok(!line1Body.includes("<at"), "must not contain raw <at tag");
  assert.ok(!line1Body.includes("*"), "must escape *");
  assert.ok(!line1Body.includes("_"), "must escape _");
  assert.ok(!line1Body.includes("["), "must escape [");
  assert.ok(!line1Body.includes("]"), "must escape ]");
  assert.ok(!line1Body.includes("("), "must escape (");
  assert.ok(!line1Body.includes(")"), "must escape )");
  assert.ok(!line1Body.includes("`"), "must escape backtick");
  assert.ok(line1Body.includes("&#60;at"), "HTML entity escaping applied");

  const line2Body = lines[1].replace(/^2\. /, "");
  assert.ok(!/[\r\n]/.test(line2Body));
  assert.equal([...line2Body].length, 80, "200-char command truncated to 80 chars");
  assert.ok(line2Body.endsWith("…"), "truncated line ends with ellipsis");
});

// ---------- T06: 40 步 → 「…前面还有 10 步」+ 最近 30 步，标题 40 步，守住预算 ----------

test("P025-S-T06 caps display to latest 30 steps with earlier summary, shows total 40 in header, and stays within card byte budget", () => {
  const steps: StepLike[] = Array.from({ length: 40 }, (_, i) => ({
    kind: "tool" as const,
    action: "read" as const,
    name: "read",
    target: `src/file-${i + 1}.ts`,
  }));
  const card = renderCardWithSteps({ kind: "tool", endedAt: null }, { texts: zhCN, jobId: "j_t06", steps });
  const panel = panelsOf(card)[0];
  assert.ok(panel, "panel present");
  assert.equal(panelTitleOf(panel), "<font color='grey'>处理记录 · 40 步</font>");
  const lines = panelLinesOf(panel);
  assert.equal(lines.length, 31, "1 earlier summary line + 30 latest steps");
  assert.equal(lines[0], "…前面还有 10 步");
  assert.equal(lines[1], "11. 读文件：src/file-11.ts");
  assert.equal(lines[30], "40. 读文件：src/file-40.ts");
  const bytes = Buffer.byteLength(JSON.stringify(card), "utf8");
  assert.ok(bytes <= MAX_CARD_BYTES, `card bytes ${bytes} must fit within ${MAX_CARD_BYTES}`);

  // Tight budget drops earliest steps first while preserving total count in header.
  const tightSteps: StepLike[] = Array.from({ length: 20 }, (_, i) => ({
    kind: "tool" as const,
    action: "shell" as const,
    name: "shell",
    target: `cmd_${i + 1}_` + "*".repeat(60),
  }));
  const tightCard = renderCardWithSteps(
    { kind: "tool", endedAt: null },
    { texts: zhCN, jobId: "j_tight", steps: tightSteps, maxBytes: 2500 },
  );
  assert.ok(Buffer.byteLength(JSON.stringify(tightCard), "utf8") <= 2500);
  const tightPanel = panelsOf(tightCard)[0];
  assert.equal(panelTitleOf(tightPanel), "<font color='grey'>处理记录 · 20 步</font>");
  const tightLines = panelLinesOf(tightPanel);
  assert.match(tightLines[0], /^…前面还有 \d+ 步$/);
  assert.ok(tightLines.at(-1)!.startsWith("20. "), "must keep latest step when dropping earliest");
});

// ---------- T07: 轮询 10 次步骤数未变 → 0 次多余更新 ----------

test("P025-S-T07 unchanged step count across 10 progress polls emits zero extra card updates", async t => {
  const f = await setupLane(t, { locale: "zh-CN" });
  const twoSteps: StepLike[] = [
    { kind: "tool", action: "read", name: "read", target: "a.ts" },
    { kind: "tool", action: "shell", name: "shell", target: "npm test" },
  ];
  await f.addJob("j_t07");
  f.lane.kick("j_t07");
  await f.flush();
  assert.equal(f.sent.length, 1);

  // Move to tool phase with 2 steps -> 1 patch after 2s gap.
  f.progressMap.set("j_t07", { turnFound: true, phase: "tool", waiting: false, steps: twoSteps });
  f.lane.kick("j_t07");
  await f.flush(2000);
  assert.equal(f.patched.length, 1);
  assert.equal(panelTitleOf(panelsOf(f.patched[0].card)[0]), "<font color='grey'>处理记录 · 2 步</font>");

  // Poll 10 times with identical step count (2) and phase (tool) -> 0 patches.
  for (let i = 0; i < 10; i++) {
    f.progressMap.set("j_t07", { turnFound: true, phase: "tool", waiting: false, steps: [...twoSteps] });
    f.lane.kick("j_t07");
    await f.flush(2000);
  }
  assert.equal(f.patched.length, 1, "unchanged step count and phase must emit 0 updates across 10 polls");

  // Control: phase change (tool -> writing) with same 2 steps still updates once.
  f.progressMap.set("j_t07", { turnFound: true, phase: "writing", waiting: false, steps: twoSteps });
  f.lane.kick("j_t07");
  await f.flush(2000);
  assert.equal(f.patched.length, 2, "phase change still updates once");
});

// ---------- T08: 2 秒内步骤数 1→2→3 → 最多 1 次 + 末次补发，最终 3 步 ----------

test("P025-S-T08 steps growing 1->2->3 within 2 seconds throttles updates and flushes final 3-step card", async t => {
  const f = await setupLane(t, { locale: "zh-CN" });
  const s = (n: number): StepLike => ({ kind: "tool", action: "read", name: "read", target: `f${n}.ts` });

  await f.addJob("j_t08");
  f.lane.kick("j_t08");
  await f.flush();
  assert.equal(f.sent.length, 1);

  // Wait out initial 2s gap so step 1 patches immediately.
  f.clock.advance(2000);
  f.progressMap.set("j_t08", { turnFound: true, phase: "tool", waiting: false, steps: [s(1)] });
  f.lane.kick("j_t08");
  await f.flush();
  assert.equal(f.patched.length, 1);
  assert.equal(panelTitleOf(panelsOf(f.patched[0].card)[0]), "<font color='grey'>处理记录 · 1 步</font>");

  // Within the next 2 seconds, steps jump 1 -> 2 -> 3.
  f.clock.advance(500);
  f.progressMap.set("j_t08", { turnFound: true, phase: "tool", waiting: false, steps: [s(1), s(2)] });
  f.lane.kick("j_t08");
  await f.flush();
  assert.equal(f.patched.length, 1, "must not patch within 2s gap");

  f.clock.advance(500);
  f.progressMap.set("j_t08", { turnFound: true, phase: "tool", waiting: false, steps: [s(1), s(2), s(3)] });
  f.lane.kick("j_t08");
  await f.flush();
  assert.equal(f.patched.length, 1, "still within 2s gap");

  // Once the 2s gap expires, final flush fires with all 3 steps.
  await f.flush(1100);
  assert.equal(f.patched.length, 2, "at most 1 initial + 1 final flush");
  assert.equal(panelTitleOf(panelsOf(f.patched[1].card)[0]), "<font color='grey'>处理记录 · 3 步</font>");
  assert.equal(panelLinesOf(panelsOf(f.patched[1].card)[0]).length, 3);
});

// ---------- T09: 回答完 N>=1 与 N=0 ----------

test("P025-S-T09 done card keeps collapsed panel with no button/body when N>=1 and stays identical when N=0", async t => {
  const f = await setupLane(t, { locale: "zh-CN" });
  const steps: StepLike[] = [
    { kind: "tool", action: "read", name: "read", target: "a.ts" },
    { kind: "tool", action: "edit", name: "edit", target: "a.ts" },
  ];

  // N >= 1
  await f.addJob("j_done_n");
  f.lane.kick("j_done_n");
  await f.flush();
  f.progressMap.set("j_done_n", { turnFound: true, phase: "tool", waiting: false, steps });
  f.lane.kick("j_done_n");
  await f.flush(2000);
  await f.store.update(draft => {
    draft.jobs.find(j => j.id === "j_done_n")!.reply = {
      text: "FORMAL_REPLY_OUTSIDE_STATUS",
      outcome: "reply",
      state: "sent",
      attempts: 1,
      nextAt: f.clock.now(),
      cardsSent: 1,
      messageId: "om_r1",
      code: null,
    };
  });
  f.lane.kick("j_done_n");
  await f.flush(2000);
  await f.until(() => f.store.get().jobs.find(j => j.id === "j_done_n")?.card?.closed === true, "j_done_n card closed");
  const doneWithSteps = f.patched.at(-1)!.card;
  assert.match(JSON.stringify(doneWithSteps), /\*\*已回复\*\*/);
  assert.deepEqual(buttonsOf(doneWithSteps), []);
  assert.equal(panelsOf(doneWithSteps).length, 1);
  assert.equal(panelsOf(doneWithSteps)[0].expanded, false);
  assert.equal(panelTitleOf(panelsOf(doneWithSteps)[0]), "<font color='grey'>处理记录 · 2 步</font>");
  assert.ok(!JSON.stringify(doneWithSteps).includes("FORMAL_REPLY_OUTSIDE_STATUS"));

  // N = 0
  await f.addJob("j_done_0");
  f.lane.kick("j_done_0");
  await f.flush();
  await f.until(() => Boolean(f.store.get().jobs.find(j => j.id === "j_done_0")?.card?.messageId), "j_done_0 card created");
  await f.store.update(draft => {
    draft.jobs.find(j => j.id === "j_done_0")!.reply = {
      text: "ok",
      outcome: "reply",
      state: "sent",
      attempts: 1,
      nextAt: f.clock.now(),
      cardsSent: 1,
      messageId: "om_r2",
      code: null,
    };
  });
  f.lane.kick("j_done_0");
  await f.flush(2000);
  await f.until(() => f.store.get().jobs.find(j => j.id === "j_done_0")?.card?.closed === true, "j_done_0 card closed");
  const doneZero = f.patched.at(-1)!.card;
  assert.deepEqual(panelsOf(doneZero), []);
  assert.deepEqual(buttonsOf(doneZero), []);
  const endedAt = f.store.get().jobs.find(j => j.id === "j_done_0")!.card!.shown!.endedAt!;
  assert.deepEqual(doneZero, renderStatusCard({ kind: "done", endedAt }, { texts: zhCN, timeZone: TZ }));
});

// ---------- T10: 停止 / 取消 / 失败（N >= 1）----------

test("P025-S-T10 stopped, cancelled, and failed cards with N>=1 keep standard header, include collapsed panel, and omit Stop button", async t => {
  const cases = [
    { name: "stopped", expected: /\*\*已中断\*\*/ },
    { name: "cancelled", expected: /\*\*已停止\*\*/ },
    { name: "failed", expected: /\*\*出错了\*\*/ },
  ] as const;

  for (const c of cases) {
    await t.test(c.name, async st => {
      const f = await setupLane(st, { locale: "zh-CN" });
      const id = "j_" + c.name;
      await f.addJob(id);
      f.lane.kick(id);
      await f.flush();
      f.progressMap.set(id, {
        turnFound: true,
        phase: "tool",
        waiting: false,
        steps: [{ kind: "tool", action: "shell", name: "shell", target: "npm test" }],
      });
      f.lane.kick(id);
      await f.flush(2000);

      await f.store.update(draft => {
        const job = draft.jobs.find(j => j.id === id)!;
        if (c.name === "cancelled") {
          job.stoppedAt = f.clock.now();
        } else if (c.name === "stopped") {
          job.reply = { text: "interrupted", outcome: "interrupted", state: "sent", attempts: 1, nextAt: f.clock.now(), cardsSent: 1, messageId: "om_r", code: null };
        } else {
          job.reply = { text: "err", outcome: "error", state: "sent", attempts: 1, nextAt: f.clock.now(), cardsSent: 1, messageId: "om_r", code: null };
        }
      });
      f.lane.kick(id);
      await f.flush(2000);

      const finalCard = f.patched.at(-1)!.card;
      assert.match(JSON.stringify(finalCard), c.expected);
      assert.deepEqual(buttonsOf(finalCard), []);
      assert.equal(panelsOf(finalCard).length, 1);
      assert.equal(panelsOf(finalCard)[0].expanded, false);
      assert.equal(panelTitleOf(panelsOf(finalCard)[0]), "<font color='grey'>处理记录 · 1 步</font>");
    });
  }
});

// ---------- T11: 飞书拒收带面板的卡（创建 & 更新）→ 退路 + 仅一条诊断 + 后续无面板 ----------

test("P025-S-T11 Feishu business rejection on panel create or patch falls back cleanly, disables panels for future jobs, and logs one diagnostic", async t => {
  t.after(() => resetPanelFallbackForTest());

  await t.test("create rejection fallback", async st => {
    resetPanelFallbackForTest();
    st.after(() => resetPanelFallbackForTest());
    const warns: unknown[][] = [];
    st.mock.method(console, "warn", (...args: unknown[]) => { warns.push(args); });
    const f = await setupLane(st, { locale: "zh-CN" });
    const step: StepLike[] = [{ kind: "tool", action: "read", name: "read", target: "a.ts" }];
    await f.addJob("j_c1");
    f.progressMap.set("j_c1", { turnFound: true, phase: "tool", waiting: false, steps: step });
    f.sendQueue.push({ kind: "rejected", code: "FEISHU_230099" });

    f.lane.kick("j_c1");
    await f.flush();

    assert.equal(f.sent.length, 2, "rejected panel create immediately retries without panel");
    assert.equal(panelsOf(f.sent[0].card).length, 1);
    assert.equal(panelsOf(f.sent[1].card).length, 0);
    assert.equal(f.sent[0].uuid, f.sent[1].uuid, "retry reuses same uuid");
    assert.equal(f.store.get().jobs.find(j => j.id === "j_c1")?.card?.messageId, "om_2");
    assert.equal(warns.length, 1, "exactly one diagnostic logged");
    assert.ok(JSON.stringify(warns[0]).includes("FEISHU_230099"));

    // Subsequent job in the same lane also omits panel and emits no extra diagnostic.
    await f.addJob("j_c2");
    f.progressMap.set("j_c2", { turnFound: true, phase: "tool", waiting: false, steps: step });
    f.lane.kick("j_c2");
    await f.flush();
    assert.equal(f.sent.length, 3);
    assert.equal(panelsOf(f.sent[2].card).length, 0, "subsequent job must not include panel");
    assert.equal(warns.length, 1);
  });

  await t.test("patch rejection fallback", async st => {
    resetPanelFallbackForTest();
    st.after(() => resetPanelFallbackForTest());
    const warns: unknown[][] = [];
    st.mock.method(console, "warn", (...args: unknown[]) => { warns.push(args); });
    const f = await setupLane(st, { locale: "zh-CN" });
    const step: StepLike[] = [{ kind: "tool", action: "read", name: "read", target: "b.ts" }];
    await f.addJob("j_p1");
    f.lane.kick("j_p1");
    await f.flush();
    assert.equal(f.sent.length, 1);

    f.progressMap.set("j_p1", { turnFound: true, phase: "tool", waiting: false, steps: step });
    f.patchQueue.push({ kind: "rejected", code: "FEISHU_230098" });
    f.lane.kick("j_p1");
    await f.flush(2000);

    assert.equal(f.patched.length, 2, "rejected panel patch immediately retries without panel");
    assert.equal(panelsOf(f.patched[0].card).length, 1);
    assert.equal(panelsOf(f.patched[1].card).length, 0);
    assert.equal(warns.length, 1, "exactly one diagnostic logged");
    assert.ok(JSON.stringify(warns[0]).includes("FEISHU_230098"));
    assert.ok(JSON.stringify(warns[0]).includes("om_1"), "diagnostic includes messageId");

    // Subsequent job also has no panel.
    await f.addJob("j_p2");
    f.progressMap.set("j_p2", { turnFound: true, phase: "tool", waiting: false, steps: step });
    f.lane.kick("j_p2");
    await f.flush();
    assert.equal(panelsOf(f.sent.at(-1)!.card).length, 0);
    assert.equal(warns.length, 1);
  });
});

// ---------- T12: 限频不触发退路 ----------

test("P025-S-T12 rate limit does not disable panels and succeeds with panel on retry", async t => {
  const warns: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warns.push(args); });
  const f = await setupLane(t, { locale: "zh-CN" });
  const step: StepLike[] = [{ kind: "tool", action: "search", name: "search", target: "foo" }];

  await f.addJob("j_rl");
  f.lane.kick("j_rl");
  await f.flush();

  f.progressMap.set("j_rl", { turnFound: true, phase: "tool", waiting: false, steps: step });
  f.patchQueue.push({ kind: "rate_limited", retryAfterMs: 5000 });
  f.lane.kick("j_rl");
  await f.flush(2000);
  assert.equal(f.patched.length, 1);
  assert.equal(panelsOf(f.patched[0].card).length, 1);

  // Retry after 5s rate-limit backoff still includes the panel.
  await f.flush(5000);
  assert.equal(f.patched.length, 2);
  assert.equal(panelsOf(f.patched[1].card).length, 1, "rate limit must not trigger panel fallback");
  assert.ok(!warns.some(w => JSON.stringify(w).includes("panelFallback")), "no fallback diagnostic on rate limit");
});

// ---------- T13: L-STALE-ASYNC-RESULT 停止或换新任务后旧进度返回不污染新卡 ----------

test("P025-S-T13 stale async progress resolving after stop or supersede does not mutate old or new job card", async t => {
  await t.test("after supersede by new job", async st => {
    const f = await setupSingleApp(st, { locale: "zh-CN", streaming: false });
    const gate = deferred<void>();
    st.after(() => gate.resolve());
    const origProgress = f.paseo.progress.bind(f.paseo);
    let blockedFirst = false;
    f.paseo.progress = async (id, after, key, signal) => {
      if (key === "m_old" && !blockedFirst) {
        blockedFirst = true;
        await gate.promise;
        return {
          turnFound: true,
          phase: "tool",
          waiting: false,
          steps: [{ kind: "tool", action: "shell", name: "shell", target: "STALE_CMD_OLD_JOB" }],
        } as AgentProgress;
      }
      return origProgress(id, after, key, signal);
    };

    await f.sendText("m_old", "@_bot old job");
    await f.until(() => blockedFirst && f.lark.sent.some(s => s.uuid === statusCardUuid("m_old")),
      "old job progress in flight", 100);

    // Replay a published-format supersession while the first progress read is hanging.
    const update = StateStore.prototype.update;
    const inject = st.mock.method(StateStore.prototype, "update", function (this: StateStore, mutate: Parameters<StateStore["update"]>[0], beforePublish?: () => void) {
      return update.call(this, draft => {
        const existed = draft.jobs.some(job => job.id === "m_new");
        mutate(draft);
        const successor = draft.jobs.find(job => job.id === "m_new");
        if (!existed && successor) successor.interruptOf = "m_old";
      }, beforePublish);
    });
    try {
      await f.sendText("m_new", "@_bot new job");
    } finally {
      inject.mock.restore();
    }
    await f.until(async () => {
      const next = await f.savedJobIfPresent("m_new");
      return Boolean(next?.card?.messageId) && next?.dispatch === "sent" &&
        f.paseo.calls.some(c => c.messageId === "m_new") &&
        Boolean((await f.savedJobIfPresent("m_old"))?.supersededBy);
    }, "new job superseded old job and dispatched", 200);

    // Release stale m_old progress now!
    gate.resolve();
    await delay(50);
    f.clock.advance(2500);
    await delay(50);

    // Append a real step to m_new to prove m_new DOES render its own panel (non-vacuous!).
    f.appendItem("m_new", {
      type: "tool_call", callId: "c_new", name: "read", detail: { type: "read", filePath: "fresh.ts" }, status: "completed", error: null,
    });
    await f.until(() => f.lark.patched.some(p => JSON.stringify(p.card).includes("fresh.ts")), "new job renders its own panel", 500);

    const allJson = [...f.lark.sent, ...f.lark.patched].map(x => JSON.stringify(x.card)).join("\n");
    assert.ok(!allJson.includes("STALE_CMD_OLD_JOB"), "stale progress result must never appear on any card");
  });

  await t.test("after job stopped", async st => {
    const f = await setupSingleApp(st, { locale: "zh-CN", streaming: false });
    const gate = deferred<void>();
    st.after(() => gate.resolve());
    let blocked = false;
    let busy = true;
    const origProgress = f.paseo.progress.bind(f.paseo);
    f.paseo.progress = async (id, after, key, signal) => {
      if (key === "m_stopped" && !blocked) {
        blocked = true;
        await gate.promise;
        return {
          turnFound: true,
          phase: "tool",
          waiting: false,
          steps: [{ kind: "tool", action: "shell", name: "shell", target: "STALE_AFTER_STOP" }],
        } as AgentProgress;
      }
      return origProgress(id, after, key, signal);
    };
    const stopPort = f.paseo as FakePaseo & {
      stopSnapshot?: () => Promise<{ archived: boolean; busy: boolean; activeTurnId: string | null }>;
      turnOf?: () => Promise<string | null>;
      cancelAgent?: () => Promise<void>;
    };
    stopPort.stopSnapshot = async () => ({ archived: false, busy, activeTurnId: busy ? "m_stopped" : null });
    stopPort.turnOf = async () => "m_stopped";
    stopPort.cancelAgent = async () => { busy = false; };

    await f.sendText("m_stopped", "@_bot stop me");
    await f.until(() => blocked && f.lark.sent.some(s => s.uuid === statusCardUuid("m_stopped")),
      "progress in flight before stop", 100);
    const msgId = (await f.savedJob("m_stopped"))!.card!.messageId!;

    await f.lark.invoke(wireCardAction({ action: "stop_job", jobId: "m_stopped" }, {
      openId: OWNER, chatId: CHAT, messageId: msgId, eventId: "evt-t13-stop",
    }));
    await f.until(async () => Boolean((await f.savedJobIfPresent("m_stopped"))?.stoppedAt), "stoppedAt persisted before card closes", 50);

    // Release stale progress after stop settled in state, while the terminal status card is still waiting out the 2s gap.
    gate.resolve();
    await delay(50);
    await f.until(async () => (await f.savedJobIfPresent("m_stopped"))?.card?.closed === true, "stopped card closed", 500);
    f.clock.advance(2500);
    await delay(50);

    const allJson = [...f.lark.sent, ...f.lark.patched].map(x => JSON.stringify(x.card)).join("\n");
    assert.ok(!allJson.includes("STALE_AFTER_STOP"), "stale progress after stop must never appear");
  });
});

// ---------- T14: 插件重启后继续同一任务不报错，无内存步骤按 N=0 或重读到的画 ----------

test("P025-S-T14 restart loses in-memory steps without error and renders N=0 or re-polled steps cleanly", async t => {
  const f = await setupSingleApp(t, { locale: "zh-CN", streaming: false });
  await f.sendText("m_restart", "@_bot work");
  await f.until(async () => Boolean((await f.savedJobIfPresent("m_restart"))?.card?.messageId) && f.paseo.waits >= 1,
    "initial job running", 100);
  f.appendItem("m_restart", {
    type: "tool_call", callId: "c1", name: "read", detail: { type: "read", filePath: "before-restart.ts" }, status: "completed", error: null,
  });
  await f.until(() => f.lark.patched.some(p => panelsOf(p.card).length === 1), "panel rendered before restart", 500);

  // Restart runtime (wipes all in-memory steps) and finish turn immediately before any new progress read -> N = 0 cleanly.
  f.paseo.finish = "idle";
  f.paseo.response = "done after restart";
  f.appendItem("m_restart", { type: "assistant_message", text: "done after restart" });
  const patchesBefore = f.lark.patched.length;
  await f.restart();
  await f.until(async () => (await f.savedJobIfPresent("m_restart"))?.card?.closed === true, "card closed after restart", 500);
  const afterPatch = f.lark.patched.slice(patchesBefore).at(-1)!;
  assert.match(JSON.stringify(afterPatch.card), /\*\*已回复\*\*/);
  assert.deepEqual(panelsOf(afterPatch.card), [], "no in-memory steps after restart -> N=0 without error");
});

// ---------- T15: 单应用路径 + 多机器人角色路径端到端面板 ----------

test("P025-S-T15 end-to-end panel on both single-app runtime and multi-bot role runtime", async t => {
  await t.test("single-app non-streaming path", async st => {
    const f = await setupSingleApp(st, { locale: "zh-CN", streaming: false });
    await f.sendText("m_e2e_single", "@_bot inspect");
    await f.until(async () => Boolean((await f.savedJobIfPresent("m_e2e_single"))?.card?.messageId) && f.paseo.waits >= 1,
      "single-app job running", 100);
    const msgId = (await f.savedJob("m_e2e_single"))!.card!.messageId!;

    f.appendItem("m_e2e_single", {
      type: "tool_call", callId: "c1", name: "read", detail: { type: "read", filePath: "server/runtime.ts" }, status: "completed", error: null,
    });
    f.appendItem("m_e2e_single", { type: "assistant_message", text: "找到入口，接着查测试" });
    f.appendItem("m_e2e_single", {
      type: "tool_call", callId: "c2", name: "shell", detail: { type: "shell", command: "npm run typecheck" }, status: "completed", error: null,
    });
    await f.until(() => f.lark.patched.some(p => p.messageId === msgId && panelsOf(p.card).length === 1),
      "single-app patched card includes panel", 500);

    const activePatch = f.lark.patched.findLast(p => p.messageId === msgId)!;
    assert.equal(buttonsOf(activePatch.card).length, 1, "active card keeps Stop button");
    assert.equal(panelTitleOf(panelsOf(activePatch.card)[0]), "<font color='grey'>处理记录 · 2 步</font>");
    assert.equal(panelsOf(activePatch.card)[0].expanded, false);

    // Once later assistant text arrives while running, earlier narration joins the panel while final text stays out.
    f.appendItem("m_e2e_single", { type: "assistant_message", text: "E2E_SINGLE_FINAL_REPLY" });
    await f.until(() => f.lark.patched.some(p => p.messageId === msgId &&
      panelsOf(p.card).length === 1 &&
      panelTitleOf(panelsOf(p.card)[0]) === "<font color='grey'>处理记录 · 3 步</font>"),
    "single-app patched card updates to 3 steps after later assistant text arrives", 500);
    const activeThreePatch = f.lark.patched.findLast(p => p.messageId === msgId)!;
    assert.ok(!JSON.stringify(activeThreePatch.card).includes("E2E_SINGLE_FINAL_REPLY"));

    f.paseo.finish = "idle";
    await f.until(async () => (await f.savedJobIfPresent("m_e2e_single"))?.card?.closed === true, "single-app done closed", 500);
    const finalPatch = f.lark.patched.findLast(p => p.messageId === msgId)!;
    assert.match(JSON.stringify(finalPatch.card), /\*\*已回复\*\*/);
    assert.deepEqual(buttonsOf(finalPatch.card), []);
    assert.equal(panelTitleOf(panelsOf(finalPatch.card)[0]), "<font color='grey'>处理记录 · 3 步</font>");
    assert.ok(!JSON.stringify(finalPatch.card).includes("E2E_SINGLE_FINAL_REPLY"));
  });

  await t.test("multi-bot role runtime path", async st => {
    const root = await mkdtemp(join(tmpdir(), "feishu-p025s3-role-"));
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
    const paseo = new FakePaseo(clock);
    paseo.finish = "idle";
    paseo.responseItems = [];
    const origSend = paseo.send.bind(paseo);
    paseo.send = async (...args) => {
      const res = await origSend(...args);
      paseo.finish = "timeout";
      return res;
    };
    const roleStorage = assembleStorage(root, ROLE_APP_ID);
    const role = {
      appId: ROLE_APP_ID,
      name: "RoleBot",
      description: "",
      origin: "register" as const,
      enabled: true,
      managedBy: { appId: APP_ID, openId: OWNER },
      target: { agentId: AGENT, cwd: root, ownerOpenId: OWNER, boundAt: "2026-11-28T04:00:00.000Z" },
    };
    const runtime = createRoleRuntime(role, roleStorage, {
      home: root,
      clock,
      claimApplication: async () => async () => {},
      feishuForApp: async () => roleLark.deps,
      connectRole: async () => ({ connected: () => true, close: async () => {}, agent: paseo }),
      mediaLocale: () => "zh-CN",
    });
    st.after(async () => {
      await runtime.stop();
      await rm(root, { recursive: true, force: true });
    });
    await runtime.start();
    assert.equal(runtime.status().connection, "ready");

    const msg = wireEvent({
      sender: { sender_id: { open_id: OWNER }, sender_type: "user" },
      message: {
        message_id: "m_role_t15",
        chat_id: CHAT,
        chat_type: "group",
        message_type: "text",
        create_time: String(Date.parse(clock.now())),
        content: JSON.stringify({ text: "@_bot role check" }),
        mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
      },
    });
    (msg.header as Record<string, unknown>).app_id = ROLE_APP_ID;
    await roleLark.invoke(msg);

    async function until(cond: () => boolean, label: string, stepMs = 0) {
      const end = performance.now() + 20_000;
      while (!cond() && performance.now() < end) {
        if (stepMs > 0) clock.advance(stepMs);
        await delay(15);
      }
      assert.ok(cond(), label);
    }

    await until(() => {
      const j = roleStorage.state.get().jobs.find(row => row.id === "m_role_t15");
      return Boolean(j?.card?.messageId) && paseo.calls.length === 1;
    }, "role job dispatched and status card created", 100);

    const roleJob = roleStorage.state.get().jobs.find(row => row.id === "m_role_t15")!;
    const roleTurnId = roleJob.requestKey!;
    const statusMsgId = roleJob.card!.messageId!;

    paseo.append(AGENT, roleTurnId, {
      type: "tool_call", callId: "rc1", name: "search", detail: { type: "search", query: "role-panel" }, status: "completed", error: null,
    });
    await until(() => roleLark.patched.some(p => p.messageId === statusMsgId && panelsOf(p.card).length === 1),
      "role active status card patched with collapsed panel", 500);

    const roleActivePatch = roleLark.patched.findLast(p => p.messageId === statusMsgId)!;
    assert.equal(buttonsOf(roleActivePatch.card).length, 1);
    assert.equal(panelTitleOf(panelsOf(roleActivePatch.card)[0]), "<font color='grey'>处理记录 · 1 步</font>");
    assert.deepEqual(panelLinesOf(panelsOf(roleActivePatch.card)[0]), ["1. 搜索：role-panel"]);

    paseo.append(AGENT, roleTurnId, { type: "assistant_message", text: "ROLE_FINAL_REPLY_TEXT" });
    paseo.finish = "idle";
    await until(() => roleStorage.state.get().jobs.find(row => row.id === "m_role_t15")?.card?.closed === true,
      "role done card closed", 500);

    const roleFinalPatch = roleLark.patched.findLast(p => p.messageId === statusMsgId)!;
    assert.match(JSON.stringify(roleFinalPatch.card), /\*\*已回复\*\*/);
    assert.deepEqual(buttonsOf(roleFinalPatch.card), []);
    assert.equal(panelTitleOf(panelsOf(roleFinalPatch.card)[0]), "<font color='grey'>处理记录 · 1 步</font>");
    assert.ok(!JSON.stringify(roleFinalPatch.card).includes("ROLE_FINAL_REPLY_TEXT"));
  });
});

// ---------- T16: 流式路径不加面板，保持流式既有行为 ----------

test("P025-S-T16 streaming path does not attach collapsible panel while non-streaming path does", async t => {
  const f = await setupSingleApp(t, { locale: "zh-CN", streaming: true });
  await f.sendText("m_stream_t16", "@_bot stream");
  await f.until(async () => Boolean((await f.savedJobIfPresent("m_stream_t16"))?.card?.cardId) && f.paseo.waits >= 1,
    "streaming card created", 100);
  f.appendItem("m_stream_t16", {
    type: "tool_call", callId: "sc1", name: "search", detail: { type: "search", query: "stream-q" }, status: "completed", error: null,
  });
  await f.until(async () => (await f.savedJobIfPresent("m_stream_t16"))?.card?.shown?.kind === "tool", "streaming tool phase", 500);
  f.appendItem("m_stream_t16", { type: "assistant_message", text: "stream final" });
  f.paseo.finish = "idle";
  await f.until(async () => (await f.savedJobIfPresent("m_stream_t16"))?.previewCollapsed === true, "streaming done collapsed", 500);

  for (const call of f.lark.cardkitCalls) {
    assert.ok(!JSON.stringify(call.body).includes("collapsible_panel"), "streaming cardkit calls must not add panel");
  }
  // Confirm the non-streaming card for the exact same progress DOES have the panel (non-vacuous).
  const prog = await f.paseo.progress(AGENT, { epoch: "e", seq: 0 }, "m_stream_t16") as ProgressWithSteps;
  assert.equal(prog.steps?.length, 1);
  const nonStreamCard = renderCardWithSteps({ kind: "done", endedAt: NOW }, { texts: zhCN, timeZone: TZ, steps: prog.steps });
  assert.equal(panelsOf(nonStreamCard).length, 1);
});
