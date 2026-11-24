import test from "node:test";
import assert from "node:assert/strict";
import { StatusCardSchema } from "../../shared/state.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import { cardUuid, createJob } from "../../server/core/jobs.ts";
import { desiredView, cardTime, badgeFor, renderStatusCard, statusCardUuid,
  CARD_CREATE_WINDOW_MS, CARD_GAP_MS, CARD_COOLDOWN_MS, CARD_MAX_FAILURES, CARD_RATE_LIMIT_MIN_MS,
  newStatusCard, nextCardStep, applyCardStep } from "../../server/core/status-card.ts";

const NOW = "2026-11-23T06:05:00.000Z";
const message = (patch = {}) => ({ messageId: "m", text: "in", mentions: [], chatId: "c", senderType: "user",
  senderOpenId: "u", chatType: "group", createdAt: NOW, ...patch });
const jobOf = (patch = {}) => ({ ...createJob(message(), "a", NOW), ...patch });
const replyOf = (patch = {}) => ({ text: "out", state: "pending", attempts: 0, cardsSent: 0, nextAt: NOW,
  code: null, messageId: null, outcome: "reply", ...patch });
const cardOf = (patch = {}) => ({ messageId: null, shown: null, attempts: 0, nextAt: NOW, closed: false, cardId: null, ...patch });
const plus = ms => new Date(Date.parse(NOW) + ms).toISOString();
const minutes = count => new Date(Date.parse(NOW) + count * 60000).toISOString();
const beside = (ahead = false, progress = null, now = NOW) => ({ ahead, progress, now });

function deepFreeze(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

const viewOf = (kind, endedAt = null) => ({ kind, endedAt });
const plain = content => ({ tag: "div", text: { tag: "plain_text", content, text_size: "notation", text_color: "grey", lines: 1 } });
const image = (key, alt) => ({ tag: "img", img_key: key, alt: { tag: "plain_text", content: alt },
  size: "28px 28px", scale_type: "crop_center", transparent: true, preview: false });
const config = () => ({ update_multi: true, width_mode: "compact" });

test("F3-A1-01 final shown view wins over a failed reply", () => {
  const job = jobOf({ dispatch: "sent", card: cardOf({ shown: viewOf("done", "T1") }),
    reply: replyOf({ state: "failed" }) });
  assert.deepEqual(desiredView(job, beside()), viewOf("done", "T1"));
});

test("F3-A1-02 sent reply maps outcome to a final view", () => {
  const job = state => jobOf({ dispatch: "sent", reply: replyOf({ state: "sent", outcome: state }) });
  assert.deepEqual(desiredView(job("reply"), beside()), viewOf("done", NOW));
  assert.deepEqual(desiredView(job("interrupted"), beside()), viewOf("stopped", NOW));
  assert.deepEqual(desiredView(job("error"), beside()), viewOf("failed", NOW));
});

test("F3-A1-03 failed reply is a failed view", () => {
  const job = jobOf({ dispatch: "sent", reply: replyOf({ state: "failed", outcome: "reply" }) });
  assert.deepEqual(desiredView(job, beside()), viewOf("failed", NOW));
});

test("F3-A1-04 pending reply keeps an active view or falls back to thinking", () => {
  const tool = jobOf({ dispatch: "sent", card: cardOf({ shown: viewOf("tool") }), reply: replyOf() });
  assert.deepEqual(desiredView(tool, beside()), viewOf("tool"));
  const queued = jobOf({ dispatch: "sent", card: cardOf({ shown: viewOf("queued") }), reply: replyOf() });
  assert.deepEqual(desiredView(queued, beside()), viewOf("thinking"));
  const bare = jobOf({ dispatch: "sent", card: null, reply: replyOf() });
  assert.deepEqual(desiredView(bare, beside()), viewOf("thinking"));
});

test("F3-A1-05 ahead wins before dispatch and progress", () => {
  assert.deepEqual(desiredView(jobOf({ dispatch: "pending" }), beside(true)), viewOf("queued"));
  const waiting = { turnFound: true, phase: "tool", waiting: true };
  assert.deepEqual(desiredView(jobOf({ dispatch: "sent" }), beside(true, waiting)), viewOf("queued"));
});

test("F3-A1-06 pending or sending dispatch shows thinking", () => {
  assert.deepEqual(desiredView(jobOf({ dispatch: "pending" }), beside()), viewOf("thinking"));
  assert.deepEqual(desiredView(jobOf({ dispatch: "sending" }), beside()), viewOf("thinking"));
});

test("F3-A1-07 sent dispatch without progress keeps an active view", () => {
  const writing = jobOf({ dispatch: "sent", card: cardOf({ shown: viewOf("writing") }) });
  assert.deepEqual(desiredView(writing, beside(false, null)), viewOf("writing"));
  const queued = jobOf({ dispatch: "sent", card: cardOf({ shown: viewOf("queued") }) });
  assert.deepEqual(desiredView(queued, beside(false, null)), viewOf("thinking"));
  assert.deepEqual(desiredView(jobOf({ dispatch: "sent", card: null }), beside(false, null)), viewOf("thinking"));
});

test("F3-A1-08 turnNotFound wins over waiting", () => {
  const progress = { turnFound: false, phase: "tool", waiting: true };
  assert.deepEqual(desiredView(jobOf({ dispatch: "sent" }), beside(false, progress)), viewOf("thinking"));
});

test("F3-A1-09 waiting progress shows waiting", () => {
  const progress = { turnFound: true, phase: "tool", waiting: true };
  assert.deepEqual(desiredView(jobOf({ dispatch: "sent" }), beside(false, progress)), viewOf("waiting"));
});

test("F3-A1-10 phase drives the active view", () => {
  for (const phase of ["tool", "writing", "thinking"]) {
    const progress = { turnFound: true, phase, waiting: false };
    assert.deepEqual(desiredView(jobOf({ dispatch: "sent" }), beside(false, progress)), viewOf(phase));
  }
});

test("F3-A1-11 sent reply follows now until a final view is shown", () => {
  const active = jobOf({ dispatch: "sent", card: cardOf({ messageId: "mid", shown: viewOf("writing") }),
    reply: replyOf({ state: "sent", outcome: "reply" }) });
  assert.deepEqual(desiredView(active, beside(false, null, "2026-11-23T06:05:01.000Z")), viewOf("done", "2026-11-23T06:05:01.000Z"));
  assert.deepEqual(desiredView(active, beside(false, null, "2026-11-23T06:05:02.000Z")), viewOf("done", "2026-11-23T06:05:02.000Z"));
  const final = { ...active, card: cardOf({ messageId: "mid", shown: viewOf("done", "2026-11-23T01:00:00.000Z") }) };
  assert.deepEqual(desiredView(final, beside(false, null, "2026-11-23T06:05:03.000Z")), viewOf("done", "2026-11-23T01:00:00.000Z"));
});

test("F3-A2-01 active and final cards with images (en)", () => {
  const texts = en;
  const opts = { texts, timeZone: "Asia/Shanghai", spinnerKey: "img_s", badgeKey: "img_b" };
  assert.deepEqual(renderStatusCard(viewOf("queued"), opts), {
    schema: "2.0", config: config(),
    body: { elements: [{ tag: "markdown", text_size: "notation",
      content: "<text_tag color='neutral'>Queued</text_tag> Waiting for earlier messages" }] },
  });
  assert.deepEqual(renderStatusCard(viewOf("thinking"), opts), {
    schema: "2.0", config: config(),
    body: { elements: [{ tag: "column_set", flex_mode: "none", horizontal_spacing: "4px", columns: [
      { tag: "column", width: "28px", vertical_align: "center", elements: [image("img_s", "Working")] },
      { tag: "column", width: "weighted", weight: 1, vertical_align: "center", elements: [
        { tag: "markdown", text_size: "notation",
          content: "<text_tag color='blue'>Working</text_tag> Thinking" },
      ] },
    ] }] },
  });
  assert.deepEqual(renderStatusCard(viewOf("waiting"), opts), {
    schema: "2.0", config: config(),
    body: { elements: [{ tag: "column_set", flex_mode: "none", horizontal_spacing: "4px", columns: [
      { tag: "column", width: "28px", vertical_align: "center", elements: [image("img_s", "Working")] },
      { tag: "column", width: "weighted", weight: 1, vertical_align: "center", elements: [
        { tag: "markdown", text_size: "notation",
          content: "<text_tag color='orange'>Needs you</text_tag> Approve in Paseo" },
      ] },
    ] }] },
  });
  const done = renderStatusCard(viewOf("done", NOW), opts);
  assert.deepEqual(done, {
    schema: "2.0", config: config(),
    body: { padding: "8px 12px 8px 12px", elements: [{ tag: "column_set", flex_mode: "none",
      horizontal_spacing: "8px", columns: [
        { tag: "column", width: "28px", vertical_align: "center", elements: [image("img_b", "Replied")] },
        { tag: "column", width: "weighted", weight: 1, vertical_align: "center", vertical_spacing: "0px", elements: [
          { tag: "column_set", flex_mode: "none", horizontal_spacing: "4px", columns: [
            { tag: "column", width: "weighted", weight: 1, elements: [
              { tag: "markdown", text_size: "normal", content: "**Replied**" }] },
            { tag: "column", width: "auto", elements: [plain("14:05")] },
          ] },
        ] },
      ] }] },
  });
  const failed = renderStatusCard(viewOf("failed", NOW), opts);
  assert.deepEqual(failed, {
    schema: "2.0", config: config(),
    body: { padding: "8px 12px 8px 12px", elements: [{ tag: "column_set", flex_mode: "none",
      horizontal_spacing: "8px", columns: [
        { tag: "column", width: "28px", vertical_align: "center", elements: [image("img_b", "Failed")] },
        { tag: "column", width: "weighted", weight: 1, vertical_align: "center", vertical_spacing: "0px", elements: [
          { tag: "column_set", flex_mode: "none", horizontal_spacing: "4px", columns: [
            { tag: "column", width: "weighted", weight: 1, elements: [
              { tag: "markdown", text_size: "normal", content: "**Failed**" }] },
            { tag: "column", width: "auto", elements: [plain("14:05")] },
          ] },
        ] },
      ] }] },
  });
  const tool = renderStatusCard(viewOf("tool"), opts);
  assert.equal(tool.body.elements[0].columns[1].elements[0].content,
    "<text_tag color='blue'>Working</text_tag> Using tools");
  assert.deepEqual(tool.body.elements[0].columns[0].elements[0], image("img_s", "Working"));
  const writing = renderStatusCard(viewOf("writing"), opts);
  assert.equal(writing.body.elements[0].columns[1].elements[0].content,
    "<text_tag color='blue'>Working</text_tag> Writing reply");
  assert.deepEqual(writing.body.elements[0].columns[0].elements[0], image("img_s", "Working"));
  const stopped = renderStatusCard(viewOf("stopped", NOW), opts);
  assert.deepEqual(stopped.body.elements[0].columns[0].elements[0], image("img_b", "Interrupted"));
  assert.equal(stopped.body.elements[0].columns[1].elements[0].columns[0].elements[0].content, "**Interrupted**");
});

test("F3-A2-02 active and final cards with images (zh-CN)", () => {
  const opts = { texts: zhCN, timeZone: "Asia/Shanghai", spinnerKey: "img_s", badgeKey: "img_b" };
  assert.deepEqual(renderStatusCard(viewOf("thinking"), opts), {
    schema: "2.0", config: config(),
    body: { elements: [{ tag: "column_set", flex_mode: "none", horizontal_spacing: "4px", columns: [
      { tag: "column", width: "28px", vertical_align: "center", elements: [image("img_s", "处理中")] },
      { tag: "column", width: "weighted", weight: 1, vertical_align: "center", elements: [
        { tag: "markdown", text_size: "notation",
          content: "<text_tag color='blue'>处理中</text_tag> 思考中" },
      ] },
    ] }] },
  });
  assert.deepEqual(renderStatusCard(viewOf("done", NOW), opts), {
    schema: "2.0", config: config(),
    body: { padding: "8px 12px 8px 12px", elements: [{ tag: "column_set", flex_mode: "none",
      horizontal_spacing: "8px", columns: [
        { tag: "column", width: "28px", vertical_align: "center", elements: [image("img_b", "已回复")] },
        { tag: "column", width: "weighted", weight: 1, vertical_align: "center", vertical_spacing: "0px", elements: [
          { tag: "column_set", flex_mode: "none", horizontal_spacing: "4px", columns: [
            { tag: "column", width: "weighted", weight: 1, elements: [
              { tag: "markdown", text_size: "normal", content: "**已回复**" }] },
            { tag: "column", width: "auto", elements: [plain("14:05")] },
          ] },
        ] },
      ] }] },
  });
  assert.deepEqual(renderStatusCard(viewOf("queued"), opts), {
    schema: "2.0", config: config(),
    body: { elements: [{ tag: "markdown", text_size: "notation",
      content: "<text_tag color='neutral'>排队中</text_tag> 等前面的消息处理完" }] },
  });
  assert.deepEqual(renderStatusCard(viewOf("waiting"), opts), {
    schema: "2.0", config: config(),
    body: { elements: [{ tag: "column_set", flex_mode: "none", horizontal_spacing: "4px", columns: [
      { tag: "column", width: "28px", vertical_align: "center", elements: [image("img_s", "处理中")] },
      { tag: "column", width: "weighted", weight: 1, vertical_align: "center", elements: [
        { tag: "markdown", text_size: "notation",
          content: "<text_tag color='orange'>等你确认</text_tag> 请在 Paseo 里处理" },
      ] },
    ] }] },
  });
  assert.deepEqual(renderStatusCard(viewOf("failed", NOW), opts), {
    schema: "2.0", config: config(),
    body: { padding: "8px 12px 8px 12px", elements: [{ tag: "column_set", flex_mode: "none",
      horizontal_spacing: "8px", columns: [
        { tag: "column", width: "28px", vertical_align: "center", elements: [image("img_b", "出错了")] },
        { tag: "column", width: "weighted", weight: 1, vertical_align: "center", vertical_spacing: "0px", elements: [
          { tag: "column_set", flex_mode: "none", horizontal_spacing: "4px", columns: [
            { tag: "column", width: "weighted", weight: 1, elements: [
              { tag: "markdown", text_size: "normal", content: "**出错了**" }] },
            { tag: "column", width: "auto", elements: [plain("14:05")] },
          ] },
        ] },
      ] }] },
  });
  const tool = renderStatusCard(viewOf("tool"), opts);
  assert.equal(tool.body.elements[0].columns[1].elements[0].content,
    "<text_tag color='blue'>处理中</text_tag> 动手处理中");
  assert.deepEqual(tool.body.elements[0].columns[0].elements[0], image("img_s", "处理中"));
  const writing = renderStatusCard(viewOf("writing"), opts);
  assert.equal(writing.body.elements[0].columns[1].elements[0].content,
    "<text_tag color='blue'>处理中</text_tag> 整理回复中");
  assert.deepEqual(writing.body.elements[0].columns[0].elements[0], image("img_s", "处理中"));
  const stopped = renderStatusCard(viewOf("stopped", NOW), opts);
  assert.equal(stopped.body.elements[0].columns[1].elements[0].columns[0].elements[0].content, "**已中断**");
  assert.deepEqual(stopped.body.elements[0].columns[0].elements[0], image("img_b", "已中断"));
  assert.deepEqual(stopped.body.elements[0].columns[1].elements[0].columns[1].elements[0], plain("14:05"));
});

test("F3-A2-03 cards without images use text icons", () => {
  const opts = { texts: en };
  assert.deepEqual(renderStatusCard(viewOf("thinking"), opts), {
    schema: "2.0", config: config(),
    body: { elements: [{ tag: "markdown", text_size: "notation",
      content: "<text_tag color='blue'>Working</text_tag> Thinking" }] },
  });
  const iconOf = kind => renderStatusCard(viewOf(kind, NOW), opts).body.elements[0].columns[0].elements[0];
  assert.deepEqual(iconOf("done"), plain("✓"));
  assert.deepEqual(iconOf("stopped"), plain("■"));
  assert.deepEqual(iconOf("failed"), plain("✕"));
});

test("F3-A2-04 queued ignores a spinner key", () => {
  const card = renderStatusCard(viewOf("queued"), { texts: en, spinnerKey: "img_s" });
  assert.equal(card.body.elements.length, 1);
  assert.equal(card.body.elements[0].tag, "markdown");
  assert.ok(!JSON.stringify(card).includes("img_s"));
});

test("F3-A2-05 final views require endedAt", () => {
  for (const kind of ["done", "stopped", "failed"]) {
    assert.throws(() => renderStatusCard(viewOf(kind, null), { texts: en }), { message: "INVALID_VIEW" });
  }
});

test("F3-A2-06 every card fits in 3000 UTF-8 bytes", () => {
  const kinds = ["queued", "thinking", "tool", "writing", "waiting", "done", "stopped", "failed"];
  for (const kind of kinds) {
    for (const texts of [en, zhCN]) {
      for (const imageKeys of [{}, { spinnerKey: "img_s", badgeKey: "img_b" }]) {
        const card = renderStatusCard(viewOf(kind, kind === "done" || kind === "stopped" || kind === "failed" ? NOW : null),
          { texts, timeZone: "Asia/Shanghai", ...imageKeys });
        assert.ok(Buffer.byteLength(JSON.stringify(card), "utf8") <= 3000);
      }
    }
  }
});

test("F3-A2-07 cardTime formats with h23 and rejects bad input", () => {
  assert.equal(cardTime("2026-11-23T06:05:00.000Z", "Asia/Shanghai"), "14:05");
  assert.equal(cardTime("2026-11-23T23:59:00.000Z", "UTC"), "23:59");
  assert.equal(cardTime("2026-11-23T16:00:00.000Z", "Asia/Shanghai"), "00:00");
  assert.throws(() => cardTime("bad"), { message: "INVALID_TIME" });
});

test("F3-A2-08 cards never contain the job text", () => {
  const jobs = [
    jobOf({ text: "SECRET-BODY-123", dispatch: "pending" }),
    jobOf({ text: "SECRET-BODY-123", dispatch: "sent", card: null, reply: null }),
    jobOf({ text: "SECRET-BODY-123", dispatch: "sent", card: null, reply: replyOf({ state: "sent" }) }),
  ];
  for (const job of jobs) {
    const view = desiredView(job, beside());
    for (const texts of [en, zhCN]) {
      const card = renderStatusCard(view, { texts, timeZone: "Asia/Shanghai" });
      assert.ok(!JSON.stringify(card).includes("SECRET-BODY-123"));
    }
  }
});

test("F3-A2-09 badgeFor maps final kinds only", () => {
  assert.equal(badgeFor("done"), "done");
  assert.equal(badgeFor("stopped"), "stopped");
  assert.equal(badgeFor("failed"), "error");
  for (const kind of ["queued", "thinking", "tool", "writing", "waiting"]) {
    assert.equal(badgeFor(kind), null);
  }
});

test("F3-A2-10 empty image keys render the no-image layout", () => {
  const expectedThinking = {
    schema: "2.0", config: config(),
    body: { elements: [{ tag: "markdown", text_size: "notation",
      content: "<text_tag color='blue'>Working</text_tag> Thinking" }] },
  };
  for (const spinnerKey of ["", null, undefined]) {
    assert.deepEqual(renderStatusCard(viewOf("thinking"), { texts: en, spinnerKey }), expectedThinking);
  }
  const iconOf = kind => renderStatusCard(viewOf(kind, NOW), { texts: en, badgeKey: "" }).body.elements[0].columns[0].elements[0];
  assert.deepEqual(iconOf("done"), plain("✓"));
  assert.deepEqual(iconOf("stopped"), plain("■"));
  assert.deepEqual(iconOf("failed"), plain("✕"));
});

test("F3-A3-01 short ids pass through with the status prefix", () => {
  assert.equal(statusCardUuid("om_abc"), "st:om_abc");
});

test("F3-A3-02 the 50 character boundary uses the FNV namespace", () => {
  const shortId = "a".repeat(47);
  assert.equal(statusCardUuid(shortId), "st:" + shortId);
  const longId = "a".repeat(48);
  const hashed = statusCardUuid(longId);
  assert.match(hashed, /^fs-[0-9a-f]{16}$/);
  assert.equal(hashed, statusCardUuid(longId));
  assert.notEqual(hashed, cardUuid(longId, 0));
});

test("F3-A3-03 hashed ids match an independent FNV-1a computation", () => {
  const fnv = input => {
    let hash = 0xcbf29ce484222325n;
    for (const byte of new TextEncoder().encode(input)) {
      hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
    }
    return "fs-" + hash.toString(16).padStart(16, "0");
  };
  assert.equal(statusCardUuid("x".repeat(60)), "fs-7b8a840b91093e68");
  assert.equal(fnv("st:" + "x".repeat(60)), "fs-7b8a840b91093e68");
  assert.equal(statusCardUuid("x".repeat(60)), fnv("st:" + "x".repeat(60)));
});

test("F3-A4-01 a missing card creates early and abandons after the window", () => {
  const job = jobOf({ card: null });
  assert.deepEqual(nextCardStep(job, viewOf("thinking"), minutes(10)), { kind: "create" });
  assert.deepEqual(nextCardStep(job, viewOf("thinking"), plus(3_600_000)), { kind: "create" });
  assert.deepEqual(nextCardStep(job, viewOf("thinking"), plus(3_600_001)), { kind: "abandon" });
  assert.deepEqual(nextCardStep(job, viewOf("thinking"), minutes(61)), { kind: "abandon" });
  assert.equal(CARD_CREATE_WINDOW_MS, 3_600_000);
});

test("F3-A4-02 an uncreated card keeps the creation window", () => {
  const job = jobOf({ card: cardOf() });
  assert.deepEqual(nextCardStep(job, viewOf("thinking"), minutes(30)), { kind: "create" });
  assert.deepEqual(nextCardStep(job, viewOf("thinking"), plus(3_600_000)), { kind: "create" });
  assert.deepEqual(nextCardStep(job, viewOf("thinking"), plus(3_600_001)), { kind: "abandon" });
  assert.deepEqual(nextCardStep(job, viewOf("thinking"), minutes(61)), { kind: "abandon" });
});

test("F3-A4-03 a closed card never changes again", () => {
  const job = jobOf({ card: cardOf({ messageId: "mid", shown: viewOf("queued"), closed: true }) });
  assert.deepEqual(nextCardStep(job, viewOf("done", "T1"), minutes(120)), { kind: "none" });
});

test("F3-A4-04 nextAt gates the step and allows it again at the boundary", () => {
  const job = jobOf({ card: cardOf({ messageId: "mid", nextAt: minutes(1) }) });
  assert.deepEqual(nextCardStep(job, viewOf("thinking"), NOW), { kind: "wait", at: minutes(1) });
  assert.equal(nextCardStep(job, viewOf("thinking"), minutes(1)).kind, "patch");
});

test("F3-A4-05 same view skips and any difference patches", () => {
  const base = cardOf({ messageId: "mid", shown: viewOf("tool") });
  assert.deepEqual(nextCardStep(jobOf({ card: base }), viewOf("tool"), NOW), { kind: "none" });
  assert.deepEqual(nextCardStep(jobOf({ card: base }), viewOf("tool", "T1"), NOW), { kind: "patch" });
  assert.deepEqual(nextCardStep(jobOf({ card: base }), viewOf("waiting"), NOW), { kind: "patch" });
});

test("F3-A4-06 a sent create records the message and the shown view", () => {
  const view = viewOf("thinking");
  const created = applyCardStep(null, "create", { kind: "sent", messageId: "mid" }, view, NOW);
  assert.deepEqual(created, { messageId: "mid", shown: view, attempts: 0, nextAt: plus(CARD_GAP_MS), closed: false, cardId: null });
  const final = applyCardStep(null, "create", { kind: "sent", messageId: "mid" }, viewOf("done", "T1"), NOW);
  assert.equal(final.closed, true);
  const patched = applyCardStep(cardOf({ messageId: "mid", shown: viewOf("thinking") }), "patch",
    { kind: "sent", messageId: "mid" }, viewOf("done", "T1"), NOW);
  assert.equal(patched.closed, true);
  assert.equal(patched.messageId, "mid");
  assert.equal(CARD_GAP_MS, 2000);
});

test("F3-A4-07 a sent patch keeps the message id", () => {
  const card = cardOf({ messageId: "mid", shown: viewOf("queued"), attempts: 2, nextAt: minutes(1) });
  const view = viewOf("thinking");
  assert.deepEqual(applyCardStep(card, "patch", { kind: "sent", messageId: "other" }, view, NOW), {
    messageId: "mid", shown: view, attempts: 0, nextAt: plus(CARD_GAP_MS), closed: false, cardId: null,
  });
});

test("F3-A4-08 rate limits wait between five seconds and one hour without counting failures", () => {
  const card = cardOf({ messageId: "mid", shown: viewOf("thinking"), attempts: 2, nextAt: NOW });
  for (const [retryAfterMs, wait] of [[null, 5000], [1000, 5000], [12000, 12000], [99999999, 3600000]]) {
    const next = applyCardStep(card, "patch", { kind: "rate_limited", retryAfterMs }, viewOf("thinking"), NOW);
    assert.equal(next.attempts, 2);
    assert.equal(next.nextAt, plus(wait));
  }
  assert.equal(CARD_RATE_LIMIT_MIN_MS, 5000);
});

test("F3-A4-16 rate limit hints of NaN, negative numbers and Infinity", () => {
  const card = cardOf({ messageId: "mid", shown: viewOf("thinking"), attempts: 2, nextAt: NOW });
  for (const [retryAfterMs, wait] of [[NaN, 5000], [-1, 5000], [-999999, 5000], [Infinity, 3600000]]) {
    const next = applyCardStep(card, "patch", { kind: "rate_limited", retryAfterMs }, viewOf("thinking"), NOW);
    assert.equal(next.attempts, 2);
    assert.equal(next.nextAt, plus(wait));
  }
});

test("F3-A4-09 repeated failures on create close after three attempts", () => {
  for (const result of [{ kind: "unknown" }, { kind: "rejected", code: "X" }]) {
    let card = null;
    const view = viewOf("thinking");
    for (const [index, wait] of [1000, 3000, 5000].entries()) {
      card = applyCardStep(card, "create", result, view, NOW);
      assert.equal(card.attempts, index + 1);
      assert.equal(card.nextAt, plus(wait));
      assert.equal(card.closed, index + 1 >= CARD_MAX_FAILURES);
    }
  }
  assert.equal(CARD_MAX_FAILURES, 3);
});

test("F3-A4-10 three failed patches on an active view enter cooldown", () => {
  let card = cardOf({ messageId: "mid", shown: viewOf("queued") });
  for (let count = 1; count <= 3; count++) {
    card = applyCardStep(card, "patch", { kind: "unknown" }, viewOf("thinking"), NOW);
  }
  assert.deepEqual(card, { messageId: "mid", shown: viewOf("queued"), attempts: 0, nextAt: plus(CARD_COOLDOWN_MS), closed: false, cardId: null });
  assert.equal(CARD_COOLDOWN_MS, 60_000);
});

test("F3-A4-11 three failed patches on a final view close the card", () => {
  let card = cardOf({ messageId: "mid", shown: viewOf("queued") });
  for (let count = 1; count <= 3; count++) {
    card = applyCardStep(card, "patch", { kind: "rejected", code: "X" }, viewOf("done", "T1"), NOW);
  }
  assert.equal(card.closed, true);
  assert.equal(card.attempts, 3);
});

test("F3-A4-12 abandon closes without dropping the message id", () => {
  const view = viewOf("thinking");
  assert.deepEqual(applyCardStep(null, "abandon", null, view, NOW), {
    messageId: null, shown: null, attempts: 0, nextAt: NOW, closed: true, cardId: null,
  });
  const card = cardOf({ messageId: "mid", shown: viewOf("queued"), attempts: 1 });
  assert.deepEqual(applyCardStep(card, "abandon", { kind: "sent", messageId: "x" }, view, NOW), {
    ...card, closed: true,
  });
});

test("F3-A4-13 missing results are illegal and inputs stay untouched", () => {
  const view = viewOf("thinking");
  assert.throws(() => applyCardStep(null, "create", null, view, NOW), { message: "ILLEGAL_STEP" });
  assert.throws(() => applyCardStep(cardOf({ messageId: "mid" }), "patch", null, view, NOW), { message: "ILLEGAL_STEP" });
  const card = deepFreeze(cardOf({ messageId: "mid", shown: viewOf("queued"), attempts: 1 }));
  const frozenView = deepFreeze(viewOf("thinking"));
  const result = deepFreeze({ kind: "sent", messageId: "mid" });
  assert.equal(applyCardStep(card, "patch", result, frozenView, NOW).shown.kind, "thinking");
  assert.equal(applyCardStep(card, "create", deepFreeze({ kind: "unknown" }), frozenView, NOW).attempts, 2);
  assert.equal(nextCardStep(deepFreeze(jobOf({ card })), frozenView, minutes(1)).kind, "patch");
});

test("F3-A4-14 invalid times are rejected", () => {
  const job = jobOf({ card: null });
  assert.throws(() => nextCardStep(job, viewOf("thinking"), "bad"), { message: "INVALID_TIME" });
  assert.throws(() => applyCardStep(null, "create", { kind: "sent", messageId: "mid" }, viewOf("thinking"), "bad"),
    { message: "INVALID_TIME" });
});

test("F3-A4-15 produced cards pass StatusCardSchema", () => {
  const view = viewOf("thinking");
  const card = applyCardStep(null, "create", { kind: "sent", messageId: "mid" }, view, NOW);
  assert.deepEqual(StatusCardSchema.parse(card), card);
  let failed = null;
  for (let count = 0; count < 3; count++) failed = applyCardStep(failed, "create", { kind: "unknown" }, view, NOW);
  assert.deepEqual(StatusCardSchema.parse(failed), failed);
  let cooled = cardOf({ messageId: "mid", shown: viewOf("queued") });
  for (let count = 0; count < 3; count++) cooled = applyCardStep(cooled, "patch", { kind: "unknown" }, view, NOW);
  assert.equal(cooled.attempts, 0);
  assert.equal(cooled.nextAt, plus(CARD_COOLDOWN_MS));
  assert.deepEqual(StatusCardSchema.parse(cooled), cooled);
  const abandoned = applyCardStep(cardOf({ messageId: "mid" }), "abandon", null, view, NOW);
  assert.deepEqual(StatusCardSchema.parse(abandoned), abandoned);
  assert.deepEqual(StatusCardSchema.parse(newStatusCard(NOW)), newStatusCard(NOW));
});

test("F3-A4-17 attempts stay capped at 10", () => {
  let card = cardOf({ attempts: 10 });
  const view = viewOf("thinking");
  for (let count = 0; count < 3; count++) {
    card = applyCardStep(card, "create", { kind: "unknown" }, view, NOW);
    assert.ok(card.attempts <= 10);
  }
  assert.deepEqual(StatusCardSchema.parse(card), card);
});

test("F3-A5-01 both locales carry the eleven card strings", () => {
  const table = {
    cardQueued: ["Queued", "排队中"],
    cardQueuedDetail: ["Waiting for earlier messages", "等前面的消息处理完"],
    cardWorking: ["Working", "处理中"],
    cardThinking: ["Thinking", "思考中"],
    cardTool: ["Using tools", "动手处理中"],
    cardWriting: ["Writing reply", "整理回复中"],
    cardWaiting: ["Needs you", "等你确认"],
    cardWaitingDetail: ["Approve in Paseo", "请在 Paseo 里处理"],
    cardDone: ["Replied", "已回复"],
    cardStopped: ["Interrupted", "已中断"],
    cardFailed: ["Failed", "出错了"],
  };
  assert.equal(Object.keys(table).length, 11);
  for (const [key, [english, chinese]] of Object.entries(table)) {
    assert.equal(en[key], english);
    assert.equal(zhCN[key], chinese);
  }
});
