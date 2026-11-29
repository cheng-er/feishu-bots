import test from "node:test";
import assert from "node:assert/strict";
import { renderReply } from "../../server/core/render.ts";

function parts(text, maxBytes) {
  const cards = renderReply(text, { maxBytes });
  const labeled = cards.length > 1 && cards[0].body.elements[0].content.startsWith(`<font color='grey'>（第 1 张，共 ${cards.length} 张）</font>\n`);
  for (let i = 0; i < cards.length; i++) {
    const card = cards[i];
    assert.equal(card.schema, "2.0");
    assert.equal(card.config.update_multi, true);
    assert.equal(card.body.elements.length, 1);
    assert.equal(card.body.elements[0].tag, "markdown");
    assert.ok(Buffer.byteLength(JSON.stringify(card)) <= (maxBytes ?? 18000));
    assert.ok(card.body.elements[0].content.isWellFormed());
    if (labeled) {
      assert.ok(card.body.elements[0].content.startsWith(`<font color='grey'>（第 ${i + 1} 张，共 ${cards.length} 张）</font>\n`));
    }
  }
  return cards.map((card, i) => {
    const raw = card.body.elements[0].content;
    return labeled ? raw.slice(`<font color='grey'>（第 ${i + 1} 张，共 ${cards.length} 张）</font>\n`.length) : raw;
  });
}

test("B7-default-long-chinese", () => {
  const text = '引号" 反斜线\\\t𠮷😀\n\n'.repeat(3200);
  assert.ok(Buffer.byteLength(text) > 50 * 1024);
  const pieces = parts(text);
  assert.ok(pieces.length > 1);
  assert.equal(pieces.join(""), text);
});

test("B7-paragraph-then-line", () => {
  const overhead = Buffer.byteLength(JSON.stringify(renderReply("")[0]));
  assert.deepEqual(parts("11111\n\n2\n33333", overhead + 12), ["11111\n\n", "2\n33333"]);
  assert.deepEqual(parts("aaaa\nbbbbbb", overhead + 8), ["aaaa\n", "bbbbbb"]);
  assert.deepEqual(parts("", overhead), [""]);
  assert.throws(() => renderReply("中", { maxBytes: overhead + 2 }), RangeError);
});

test("B7-long-fenced-line", () => {
  const marker = "````";
  const intro = marker + "ts\n";
  const text = intro + '码😀"\\'.repeat(9000) + "\n" + marker;
  const chunks = parts(text, 720);
  assert.ok(chunks.length > 2);
  const restored = chunks.map((chunk, i) => {
    assert.ok(chunk.startsWith(intro));
    assert.ok(chunk.endsWith("\n" + marker));
    return chunk.slice(i ? intro.length : 0, i < chunks.length - 1 ? -(marker.length + 1) : undefined);
  });
  assert.equal(restored.join(""), text);
});

test("B7-N7-line-boundary-fences", () => {
  const intro = "~~~js\n";
  const text = intro + '一行代码😀\n'.repeat(20) + "~~~\n尾段";
  const chunks = parts(text, 240);
  assert.ok(chunks.length > 1);
  assert.equal(chunks.map((chunk, i) => {
    if (i) assert.ok(chunk.startsWith(intro));
    if (i < chunks.length - 1) assert.ok(chunk.endsWith("😀\n~~~"));
    return chunk.slice(i ? intro.length : 0, i < chunks.length - 1 ? -3 : undefined);
  }).join(""), text);
});

test("B7-N5-prefer-nearby-paragraph", () => {
  const overhead = Buffer.byteLength(JSON.stringify(renderReply("")[0]));
  assert.equal(parts("a\n\n1234\n123456789", overhead + 12)[0], "a\n\n1234\n");
});

test("B7-N4-grapheme-boundaries", () => {
  const units = ["👍🏽", "👨‍👩‍👧‍👦", "🇨🇳", "e\u0301", "\r\n"];
  for (const unit of units) {
    const text = unit.repeat(333);
    const chunks = parts(text, 191);
    assert.equal(chunks.join(""), text);
    for (const chunk of chunks) assert.equal(chunk, unit.repeat(chunk.length / unit.length));
  }
});

test("B7-N1-oversized-fences-and-seeded-inputs", () => {
  for (const marker of ["```", "~~~"]) {
    const text = marker + "x".repeat(20000);
    assert.equal(parts(text).join(""), text);
  }
  let seed = 72139;
  function pick(values) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return values[seed % values.length];
  }
  const atoms = ["abc", "😀", "e\u0301", "\r\n", "```ts\n", "~~~\n", "长".repeat(70), "\"\\", "\n\n"];
  for (let i = 0; i < 200; i++) {
    const text = Array.from({ length: 80 }, () => pick(atoms)).join("");
    assert.ok(parts(text, pick([193, 256, 513, 1000])).length > 0);
  }
});
