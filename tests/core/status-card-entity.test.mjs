import test from "node:test";
import assert from "node:assert/strict";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import { renderStatusCard, renderStatusLine, streamSettings } from "../../server/core/status-card.ts";
import { previewBody } from "../../server/core/preview.ts";

const NOW = "2026-11-23T06:05:00.000Z";
const view = (kind, endedAt = null) => ({ kind, endedAt });
const config = () => ({ update_multi: true, width_mode: "compact" });
const image = (key, alt) => ({ tag: "img", img_key: key, alt: { tag: "plain_text", content: alt },
  size: "28px 28px", scale_type: "crop_center", transparent: true, preview: false });
const bodyMd = content => ({ tag: "markdown", element_id: "body", text_size: "normal", content });
const statusMd = content => ({ tag: "markdown", text_size: "notation", content, element_id: "st" });
const activeCard = (content, spinner) => ({
  schema: "2.0", config: config(),
  body: { elements: spinner
    ? [{ tag: "column_set", flex_mode: "none", horizontal_spacing: "4px", columns: [
      { tag: "column", width: "28px", vertical_align: "center", elements: [image("img_s", "Working")] },
      { tag: "column", width: "weighted", weight: 1, vertical_align: "center", elements: [statusMd(content)] },
    ] }]
    : [statusMd(content)] },
});

test("F4-A3-01 without entity the card is byte-for-byte the F3 card", () => {
  const kinds = ["queued", "thinking", "tool", "writing", "waiting", "done", "stopped", "failed"];
  const images = [
    { spinnerKey: "img_s", badgeKey: "img_b" },
    { spinnerKey: null, badgeKey: null },
  ];
  for (const kind of kinds) {
    const current = view(kind, ["done", "stopped", "failed"].includes(kind) ? NOW : null);
    for (const keys of images) {
      const opts = { texts: en, timeZone: "Asia/Shanghai", ...keys };
      assert.deepEqual(renderStatusCard(current, { ...opts, entity: false, body: "x" }), renderStatusCard(current, opts));
    }
  }
});

test("F4-A3-02 an entity card tags the status line when there is no body", () => {
  assert.deepEqual(renderStatusCard(view("thinking"), { texts: en, spinnerKey: "img_s", badgeKey: "img_b", entity: true }), {
    schema: "2.0", config: config(),
    body: { elements: [{ tag: "column_set", flex_mode: "none", horizontal_spacing: "4px", columns: [
      { tag: "column", width: "28px", vertical_align: "center", elements: [image("img_s", "Working")] },
      { tag: "column", width: "weighted", weight: 1, vertical_align: "center", elements: [
        { tag: "markdown", text_size: "notation", element_id: "st",
          content: "<text_tag color='blue'>Thinking</text_tag>" },
      ] },
    ] }] },
  });
});

test("F4-A3-03 an entity card appends a body element", () => {
  assert.deepEqual(renderStatusCard(view("thinking"), { texts: en, entity: true, body: "Hello" }), {
    schema: "2.0", config: config(),
    body: { elements: [
      { tag: "markdown", text_size: "notation", element_id: "st",
        content: "<text_tag color='blue'>Thinking</text_tag>" },
      bodyMd("Hello"),
    ] },
  });
});

test("F4-A3-04 active entity cards only append a non-blank body", () => {
  const queued = "<text_tag color='neutral'>Queued</text_tag> <font color='grey'>Earlier messages are still being handled</font>";
  const waiting = "<text_tag color='orange'>Needs you</text_tag> <font color='grey'>Continues after you approve</font>";
  const writing = "<text_tag color='blue'>Writing a reply</text_tag>";
  assert.deepEqual(renderStatusCard(view("queued"), { texts: en, spinnerKey: "img_s", entity: true, body: "  " }),
    activeCard(queued, false));
  assert.deepEqual(renderStatusCard(view("queued"), { texts: en, spinnerKey: "img_s", entity: true, body: null }),
    activeCard(queued, false));
  assert.deepEqual(renderStatusCard(view("waiting"), { texts: en, spinnerKey: "img_s", entity: true, body: "  " }),
    activeCard(waiting, true));
  assert.deepEqual(renderStatusCard(view("waiting"), { texts: en, spinnerKey: "img_s", entity: true, body: null }),
    activeCard(waiting, true));
  assert.deepEqual(renderStatusCard(view("writing"), { texts: en, spinnerKey: "img_s", entity: true, body: "  " }),
    activeCard(writing, true));
  assert.deepEqual(renderStatusCard(view("writing"), { texts: en, spinnerKey: "img_s", entity: true, body: null }),
    activeCard(writing, true));
});

test("F4-A3-05 final entity cards keep a body only when stopped", () => {
  const f3opts = { texts: en, badgeKey: "img_b", timeZone: "Asia/Shanghai" };
  const done = view("done", NOW);
  const failed = view("failed", NOW);
  assert.deepEqual(renderStatusCard(done, { ...f3opts, entity: true, body: "partial" }), renderStatusCard(done, f3opts));
  assert.deepEqual(renderStatusCard(failed, { ...f3opts, entity: true, body: "partial" }), renderStatusCard(failed, f3opts));
  const stopped = view("stopped", NOW);
  const f3 = renderStatusCard(stopped, f3opts);
  const card = renderStatusCard(stopped, { ...f3opts, entity: true, body: "partial" });
  assert.equal(card.body.elements.length, 2);
  assert.deepEqual(card.body.elements[0], f3.body.elements[0]);
  assert.deepEqual(card.body.elements[1], bodyMd("partial"));
  assert.deepEqual(renderStatusCard(stopped, { ...f3opts, entity: true }), f3);
});

test("F4-A3-06 the status line text matches the rendered card", () => {
  assert.equal(renderStatusLine(view("thinking"), en), "<text_tag color='blue'>Thinking</text_tag>");
  assert.equal(renderStatusLine(view("queued"), en), "<text_tag color='neutral'>Queued</text_tag> <font color='grey'>Earlier messages are still being handled</font>");
  assert.equal(renderStatusLine(view("waiting"), zhCN), "<text_tag color='orange'>" + zhCN.cardWaiting + "</text_tag> <font color='grey'>" + zhCN.cardWaitingDetail + "</font>");
  assert.throws(() => renderStatusLine(view("done", NOW), en), { message: "INVALID_VIEW" });
});

test("F4-A3-07 streaming settings carry the summary text", () => {
  assert.deepEqual(streamSettings(true, en), {
    config: { streaming_mode: true, summary: { content: "Working" },
      streaming_config: { print_frequency_ms: { default: 50 }, print_step: { default: 2 }, print_strategy: "fast" } },
  });
  assert.deepEqual(streamSettings(false, en), { config: { streaming_mode: false } });
  assert.equal(streamSettings(true, zhCN).config.summary.content, zhCN.cardWorking);
});

test("F4-A3-08 a maximum body stays under the card size limit", () => {
  const body = previewBody("\"".repeat(20000));
  const card = renderStatusCard(view("thinking"), { texts: zhCN, spinnerKey: "img_s", entity: true, body });
  assert.ok(new TextEncoder().encode(JSON.stringify(card)).length <= 30000);
});
