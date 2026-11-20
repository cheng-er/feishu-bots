import test from "node:test";
import assert from "node:assert/strict";
import { renderReply } from "../../server/core/render.ts";

function parts(text, maxBytes) {
  const cards = renderReply(text, { maxBytes });
  for (const card of cards) {
    assert.equal(card.schema, "2.0");
    assert.equal(card.config.update_multi, true);
    assert.equal(card.body.elements.length, 1);
    assert.equal(card.body.elements[0].tag, "markdown");
    assert.ok(Buffer.byteLength(JSON.stringify(card)) <= (maxBytes ?? 18000));
    assert.ok(card.body.elements[0].content.isWellFormed());
  }
  return cards.map(card => card.body.elements[0].content);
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
  assert.deepEqual(parts("111\n\n222\n33333", overhead + 12), ["111\n\n", "222\n33333"]);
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

test("B7-line-boundary-fences", () => {
  const intro = "~~~js\n";
  const text = intro + '一行代码😀\n'.repeat(20) + "~~~\n尾段";
  const chunks = parts(text, 240);
  assert.ok(chunks.length > 1);
  assert.equal(chunks.map((chunk, i) => {
    if (i) assert.ok(chunk.startsWith(intro));
    if (i < chunks.length - 1) assert.ok(chunk.endsWith("\n~~~"));
    return chunk.slice(i ? intro.length : 0, i < chunks.length - 1 ? -4 : undefined);
  }).join(""), text);
});
