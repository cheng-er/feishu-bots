import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { stripTypeScriptTypes } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import * as renderMod from "../../server/core/render.ts";
import { canSendReplyFile, sendReplyWithLongFileSupport } from "../../server/channel/feishu/feishu-channel.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import type { Job, Reply } from "../../shared/state.ts";
import type { ReplyThreadTarget, SendResult } from "../../server/core/types.ts";
import type { FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";

const R = renderMod as Record<string, unknown>;
const renderReply = renderMod.renderReply;
const extractReplySummary = renderMod.extractReplySummary;

const oldHead = spawnSync("git", ["show", "22c6b917:feishu-bots/server/core/render.ts"], { encoding: "utf8" });
assert.equal(oldHead.status, 0, oldHead.stderr);
const oldSource = oldHead.stdout.replace(
  /"\.\.\/\.\.\/shared\/([^"]+)"/g,
  (_m, name: string) => JSON.stringify(pathToFileURL(resolve("shared", name)).href),
);
const oldMod = await import("data:text/javascript;base64," + Buffer.from(stripTypeScriptTypes(oldSource)).toString("base64")) as {
  renderReply: typeof renderReply;
};

type CardShape = {
  schema: string;
  config: { update_multi: boolean; summary?: { content: string } };
  body: { elements: Array<{ tag: string; content?: string; elements?: Array<{ tag: string; content?: string }> }> };
};

const LABEL_RE = /^<font color='grey'>（第 \d+ 张，共 \d+ 张）<\/font>\n?/;
const rawText = (card: unknown) => (card as CardShape).body.elements[0].content ?? "";
const stripLabel = (card: unknown) => rawText(card).replace(LABEL_RE, "");
const byteSize = (card: unknown) => Buffer.byteLength(JSON.stringify(card));

const line = "中文答复分页校验👩🏽‍💻e\u0301🧪，要逐字一致。";
const codeBlock = (n: number, lang: string) =>
  "```" + lang + "\n" + Array.from({ length: n }, (_, i) => `  a${i} = ${i};`).join("\n") + "\n```";
const para = (s: string) => s + "\n\n";
const table = `| 第一列 | 第二列 |\n| --- | --- |\n| ${line} | 例 |\n`;
const richLong = "甲".repeat(23000) + "（尾）";

function makeJob(cardsSent = 0, text = richLong, id = "zr-job"): Job {
  const reply: Reply = {
    text,
    outcome: "reply",
    cardsSent,
    state: "pending",
    attempts: 0,
    nextAt: "2026-11-29T14:33:00.000Z",
    code: null,
    messageId: cardsSent > 0 ? "om_prev" : null,
  };
  return {
    id,
    chatId: "oc_mock",
    agentId: "agent_mock",
    text: "prompt",
    createdAt: "2026-11-29T14:33:00.000Z",
    dispatch: "sent",
    after: { epoch: "e1", seq: 0 },
    reply,
    card: null,
  };
}

function makeMockChannel(opts: {
  fileOutcome: "ok" | "reject" | "uncertain" | "denied";
  target?: ReplyThreadTarget;
  grantDuringUpload?: boolean;
  firstCardResult?: SendResult;
}) {
  const events: Array<{
    kind: "upload" | "file" | "card" | "patch";
    card?: unknown;
    messageId?: string;
    replyTo?: ReplyThreadTarget;
    fileArgs?: unknown[];
    uploadInput?: { kind: string; fileName: string; bytes: Uint8Array };
  }> = [];
  let allowed = true;
  let checks = 0;
  let cardSeq = 0;
  const sent: SendResult = { kind: "sent", messageId: "om_card_1" };

  const channel = {
    async uploadMedia(input: { kind: string; fileName: string; bytes: Uint8Array }) {
      events.push({ kind: "upload", uploadInput: input });
      if (opts.grantDuringUpload === false) allowed = false;
      return { kind: "uploaded" as const, key: "file_key_md" };
    },
    async sendMediaMessageGuarded(
      chatId: string,
      kind: "image" | "file",
      key: string,
      uuid: string,
      beforePost: () => boolean,
      _signal?: AbortSignal,
      replyTo?: ReplyThreadTarget,
    ) {
      if (!beforePost()) return { kind: "cancelled_before_post" as const };
      events.push({ kind: "file", fileArgs: [chatId, kind, key, uuid], replyTo });
      if (opts.fileOutcome === "ok") return { kind: "dispatched" as const, result: { kind: "sent" as const, messageId: "om_file_1" } };
      if (opts.fileOutcome === "uncertain") return { kind: "dispatched" as const, result: { kind: "unknown" as const } };
      return { kind: "dispatched" as const, result: { kind: "rejected" as const, code: "FEISHU_230002" } };
    },
    async sendCard(_chat: string, card: object, _uuid: string, options?: { replyTo?: ReplyThreadTarget }) {
      cardSeq++;
      events.push({ kind: "card", card, replyTo: options?.replyTo });
      if (opts.firstCardResult && cardSeq === 1) return opts.firstCardResult;
      return { kind: "sent" as const, messageId: `om_card_${cardSeq}` };
    },
    async patchCard(messageId: string, card: object) {
      events.push({ kind: "patch", messageId, card });
      return sent;
    },
  } as unknown as FeishuChannel;

  const ac = new AbortController();
  const persisted: Job[] = [];

  const send = async (job = makeJob()) => {
    const fn = sendReplyWithLongFileSupport as (input: Record<string, unknown>) => Promise<{
      totalCards: number;
      result: SendResult;
      settled?: Job;
    }>;
    return fn({
      channel,
      job,
      texts: zhCN,
      now: "2026-11-29T14:33:00.000Z",
      timeZone: "UTC",
      signal: ac.signal,
      beforePost: () => true,
      replyTo: () => opts.target,
      persist: async (next: Job) => { persisted.push(next); },
      canSendFile: () => canSendReplyFile(
        {
          load: async () => {},
          snapshot: () => ({ status: "disabled" }),
          approve: (_b, _a, cap) => {
            checks++;
            assert.equal(cap, "send_file");
            return opts.fileOutcome !== "denied" && allowed ? ({} as never) : null;
          },
        },
        { chatId: "oc_mock", agentId: "agent_mock", ownerOpenId: "owner", boundAt: "2026-11-29T14:00:00.000Z" },
        "cli_mock",
      ),
    });
  };

  return { events, persisted, send, checks: () => checks };
}

test("ZR-01 renderReply 与 22c6b917 一字不差，跨版本按 cardsSent=1 续发无重叠无丢失", async () => {
  const oldPages = oldMod.renderReply(richLong, { foldCode: false });
  const newPages = renderReply(richLong, { foldCode: false });
  assert.deepEqual(newPages, oldPages, "renderReply must match 22c6b917 byte-for-byte");

  const f = makeMockChannel({ fileOutcome: "denied" });
  const first = await f.send(makeJob(1));
  for (let i = 2; i < first.totalCards; i++) {
    await f.send(makeJob(i));
  }
  const resumed = rawText(oldPages[0]) + f.events.filter(e => e.kind === "card").map(e => stripLabel(e.card)).join("");
  assert.equal(resumed.length, richLong.length, "resumed reply must not duplicate or lose characters");
  assert.equal(resumed, richLong);
});

test("ZR-02 文件上传完成后、发消息前复核授权：撤权后禁止发文件并转多卡续发", async () => {
  const f = makeMockChannel({ fileOutcome: "ok", grantDuringUpload: false });
  await f.send(makeJob(0));
  const kinds = f.events.map(e => e.kind);
  assert.equal(kinds.includes("file"), false, `revoked send_file after upload must not post file, got ${JSON.stringify(kinds)}`);
  assert.ok(f.checks() >= 2, `must recheck send_file authorization after upload, checks=${f.checks()}`);
});

test("ZR-03 首卡发出落盘 cardsSent=1 后重建通道续发：绝不再上传或重发文件", async () => {
  const a = makeMockChannel({ fileOutcome: "uncertain" });
  await a.send(makeJob(0));
  assert.ok(a.persisted.length >= 1, "first card must be persisted before file send");
  assert.equal(a.persisted[0].reply?.cardsSent, 1);

  // Simulate process crash before cardsSent=n is persisted, then channel rebuild with persisted cardsSent=1.
  const b = makeMockChannel({ fileOutcome: "ok" });
  await b.send(makeJob(1));
  assert.deepEqual(b.events.map(e => e.kind), ["card"], "resuming from cardsSent>=1 must never re-upload or resend file");
});

test("ZR-04 Z4 先发首卡再在同话题发文件并原地改尾注：顺序和 replyInThread 一致", async () => {
  const target: ReplyThreadTarget = { replyToMessageId: "om_old_thread", replyInThread: true };
  const f = makeMockChannel({ fileOutcome: "ok", target });
  await f.send(makeJob(0));
  const kinds = f.events.map(e => e.kind);
  assert.ok(kinds.indexOf("card") >= 0 && kinds.indexOf("file") >= 0, `expected card and file events: ${JSON.stringify(kinds)}`);
  assert.ok(kinds.indexOf("card") < kinds.indexOf("file"), `card must be sent before file: ${JSON.stringify(kinds)}`);
  const fileEvent = f.events.find(e => e.kind === "file");
  assert.deepEqual(fileEvent?.replyTo, target, "file message must carry the same replyTo/replyInThread as the reply card");
  const patchEvent = f.events.find(e => e.kind === "patch");
  assert.ok(patchEvent, "first card must be patched in place with Z4 footer");
  assert.ok(
    rawText(patchEvent.card).endsWith("全文较长，完整内容在下面的文件里。"),
    `patched card must end with Z4 footer: ${rawText(patchEvent.card).slice(-80)}`,
  );
});

test("ZR-05 首卡装饰保留旧第 1 页全部正文，不截短末字，且总字节 <= maxBytes + 512", () => {
  assert.equal(typeof R.decorateReplyCards, "function", "decorateReplyCards must be exported");
  assert.equal(R.REPLY_DECORATION_HEADROOM_BYTES, 512, "REPLY_DECORATION_HEADROOM_BYTES must be 512");
  const decorate = R.decorateReplyCards as (cards: object[], opts?: Record<string, unknown>) => CardShape[];

  const oldPages = oldMod.renderReply(richLong, { foldCode: false });
  const oldFirstText = rawText(oldPages[0]);
  const decorated = decorate(oldPages, {
    maxBytes: 18000,
    texts: zhCN,
    firstCardFooter: zhCN.replyLongFileFooter,
    paginate: false,
  });
  const firstBody = rawText(decorated[0]);
  assert.ok(firstBody.endsWith("\n\n" + zhCN.replyLongFileFooter));
  const preserved = firstBody.slice(0, -("\n\n" + zhCN.replyLongFileFooter).length);
  assert.equal(preserved.length, oldFirstText.length, "first card must keep all characters of P025 page 1");
  assert.equal(preserved, oldFirstText);
  assert.ok(byteSize(decorated[0]) <= 18000 + 512);
});

test("ZR-06 Unicode 和特殊字符 2000 字节预算三页均有标号和摘要，单页超限仅降级该页", () => {
  assert.equal(typeof R.decorateReplyCards, "function", "decorateReplyCards must be exported");
  const decorate = R.decorateReplyCards as (cards: object[], opts?: Record<string, unknown>) => CardShape[];

  const unicodeInput = para('👩🏽‍💻 e\u0301 \\ " \\n 🚀 [] <> \\r').repeat(80);
  const basePages = renderReply(unicodeInput, { maxBytes: 2000, foldCode: false });
  assert.equal(basePages.length, 3);
  const decorated = decorate(basePages, { maxBytes: 2000, texts: zhCN });
  assert.equal(decorated.length, 3);
  for (let i = 0; i < decorated.length; i++) {
    assert.ok(byteSize(decorated[i]) <= 2000 + 512, `page ${i + 1} must stay within maxBytes + 512`);
    assert.ok(
      rawText(decorated[i]).startsWith(`<font color='grey'>（第 ${i + 1} 张，共 3 张）</font>\n`),
      `page ${i + 1} must carry pagination label`,
    );
    assert.ok(decorated[i].config.summary?.content, `page ${i + 1} must carry summary`);
  }

  // Per-page degradation: if page 0 alone is artificially 500 bytes over maxBytes (only 12 bytes headroom left),
  // page 0 drops summary/label to stay <= maxBytes + 512 while page 1 keeps full label and summary.
  const tightPage0 = {
    schema: "2.0",
    config: { update_multi: true },
    body: { elements: [{ tag: "markdown", content: "a".repeat(2400) }] },
  };
  const normalPage1 = {
    schema: "2.0",
    config: { update_multi: true },
    body: { elements: [{ tag: "markdown", content: "第二页正文" }] },
  };
  const partial = decorate([tightPage0, normalPage1], { maxBytes: 2000, texts: zhCN });
  assert.ok(byteSize(partial[0]) <= 2000 + 512, "over-tight page 0 must still respect maxBytes + 512");
  assert.ok(
    rawText(partial[1]).startsWith("<font color='grey'>（第 2 张，共 2 张）</font>\n"),
    "page 1 must remain unaffected when page 0 degrades",
  );
  assert.equal(partial[1].config.summary?.content, "第二页正文");
});

test("ZR-07 代码块起首的分页卡：renderReply 保持原结构，decorateReplyCards 首位插独立标号元素", () => {
  assert.equal(typeof R.decorateReplyCards, "function", "decorateReplyCards must be exported");
  const decorate = R.decorateReplyCards as (cards: object[], opts?: Record<string, unknown>) => CardShape[];

  const input = para(codeBlock(31, "ts")) + para(line.repeat(23)).repeat(9);
  const oldPages = oldMod.renderReply(input, { maxBytes: 3000 });
  const newPages = renderReply(input, { maxBytes: 3000 });
  assert.deepEqual(newPages, oldPages, "renderReply must stay identical to 22c6b917");
  assert.deepEqual((newPages[0] as CardShape).body.elements.map(e => e.tag), ["collapsible_panel", "markdown"]);

  const decorated = decorate(newPages, { maxBytes: 3000, texts: zhCN });
  assert.deepEqual(
    decorated[0].body.elements.map(e => e.tag),
    ["markdown", "collapsible_panel", "markdown"],
    "decorated folded-code-first card prepends a label-only markdown element",
  );
  assert.equal(decorated[0].body.elements[0].content, `<font color='grey'>（第 1 张，共 ${newPages.length} 张）</font>`);
  assert.ok(byteSize(decorated[0]) <= 3000 + 512);
});

test("ZR-08 摘要保护行内代码字面值、处理带括号 URL 链接、跳过表格行", () => {
  assert.equal(extractReplySummary("请输入 `**x**` 或 `a__b__`。"), "请输入 **x** 或 a__b__。");
  assert.equal(extractReplySummary("[规格](https://example.test/doc(v2))\n\n" + table), "规格");
  const tableSummary = extractReplySummary(table);
  assert.equal(/\||---/.test(tableSummary), false, `table summary must not contain pipes or separators: ${tableSummary}`);
  assert.equal(extractReplySummary(table + "\n\n表格后面的结论。"), "表格后面的结论。");
});
