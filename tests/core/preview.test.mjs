import test from "node:test";
import assert from "node:assert/strict";
import { newPreview, addTurnItems, previewBody } from "../../server/core/preview.ts";

const a = (text, id = "m1") => ({ kind: "assistant", messageId: id, text });
const b = { kind: "break" };
const CUT = "\u2026\n\n";

function deepFreeze(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

test("F4-A1-01 assistant chunks append in order", () => {
  const acc = addTurnItems(newPreview(), [a("Hel"), a("lo")]);
  assert.equal(acc.text, "Hello");
});

test("F4-A1-02 a cumulative full text only adds the new tail", () => {
  const first = addTurnItems(newPreview(), [a("0123456789abcdefXYZ")]);
  assert.equal(first.text, "0123456789abcdefXYZ");
  const second = addTurnItems(first, [a("0123456789abcdefXYZ more")]);
  assert.equal(second.text, "0123456789abcdefXYZ more");
  const third = addTurnItems(second, [a("0123456789abcdefXYZ more")]);
  assert.equal(third.text, "0123456789abcdefXYZ more");
});

test("F4-A1-03 cumulative detection starts at sixteen characters", () => {
  const short = addTurnItems(addTurnItems(newPreview(), [a("short")]), [a("short and more")]);
  assert.equal(short.text, "shortshort and more");
  const sixteen = addTurnItems(addTurnItems(newPreview(), [a("0123456789abcdef")]), [a("0123456789abcdefG")]);
  assert.equal(sixteen.text, "0123456789abcdefG");
  const fifteen = addTurnItems(addTurnItems(newPreview(), [a("0123456789abcde")]), [a("0123456789abcdeF")]);
  assert.equal(fifteen.text, "0123456789abcde0123456789abcdeF");
});

test("F4-A1-04 segments are tracked per message id", () => {
  const other = addTurnItems(addTurnItems(newPreview(), [a("0123456789abcdefXYZ")]), [a("0123456789abcdefXYZ!", "m2")]);
  assert.equal(other.text, "0123456789abcdefXYZ0123456789abcdefXYZ!");
  const nullId = addTurnItems(addTurnItems(newPreview(), [a("0123456789abcdef", null)]), [a("0123456789abcdefXYZ", null)]);
  assert.equal(nullId.text, "0123456789abcdefXYZ");
});

test("F4-A1-05 a break separates segments with one blank line", () => {
  assert.equal(addTurnItems(newPreview(), [a("first"), b, a("second")]).text, "first\n\nsecond");
  assert.equal(addTurnItems(newPreview(), [a("first\n"), b, a("x")]).text, "first\n\nx");
  assert.equal(addTurnItems(newPreview(), [a("first\n\n"), b, a("x")]).text, "first\n\nx");
  assert.equal(addTurnItems(newPreview(), [a("first"), b, b, a("x")]).text, "first\n\nx");
});

test("F4-A1-06 a leading break does nothing", () => {
  const leading = addTurnItems(newPreview(), [b, a("x")]);
  assert.equal(leading.text, "x");
  const empty = addTurnItems(newPreview(), [b, b]);
  assert.equal(empty.text, "");
  assert.equal(empty.newSegment, false);
});

test("F4-A1-07 text only grows", () => {
  const acc = addTurnItems(newPreview(), [a("one"), b, a("two"), b, a("three")]);
  assert.equal(acc.text, "one\n\ntwo\n\nthree");
});

test("F4-A1-08 a new segment resets the cumulative table", () => {
  const acc = addTurnItems(newPreview(), [a("0123456789abcdefXYZ"), b, a("0123456789abcdefXYZ tail")]);
  assert.equal(acc.text, "0123456789abcdefXYZ\n\n0123456789abcdefXYZ tail");
});

test("F4-A1-09 an empty assistant block keeps the new segment flag", () => {
  const acc = addTurnItems(newPreview(), [a("x"), b, a(""), a("y")]);
  assert.equal(acc.text, "x\n\ny");
});

test("F4-A1-10 inputs are never mutated", () => {
  const acc = deepFreeze({ text: "ab", segment: { m1: "ab" }, newSegment: true });
  const items = deepFreeze([a("c"), b]);
  let next;
  assert.doesNotThrow(() => { next = addTurnItems(acc, items); });
  assert.notEqual(next, acc);
  assert.notEqual(next.segment, acc.segment);
  assert.deepEqual(acc, { text: "ab", segment: { m1: "ab" }, newSegment: true });
  assert.equal(next.text, "ab\n\nc");
});

test("F4-A1-11 feeding twice equals feeding once", () => {
  const items = [a("0123456789abcdefXYZ"), b, a("0123456789abcdefXYZ more"), a("tail"), b, a("z")];
  const once = addTurnItems(newPreview(), items);
  const split = addTurnItems(addTurnItems(newPreview(), items.slice(0, 3)), items.slice(3));
  const expected = "0123456789abcdefXYZ\n\n0123456789abcdefXYZ moretail\n\nz";
  assert.equal(once.text, expected);
  assert.equal(split.text, expected);
});

test("F4-A1-12 inherited object keys are ordinary message ids", () => {
  for (const id of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
    const first = addTurnItems(newPreview(), [a("0123456789abcdef", id)]);
    assert.equal(first.text, "0123456789abcdef");
    const second = addTurnItems(first, [a("0123456789abcdefG", id)]);
    assert.equal(second.text, "0123456789abcdefG");
  }
});

test("F4-A1-13 a split cumulative block stays in one segment", () => {
  const items = [a("one"), b, a("0123456789abcdef"), a("0123456789abcdefXYZ")];
  const once = addTurnItems(newPreview(), items);
  const split = addTurnItems(addTurnItems(newPreview(), items.slice(0, 3)), items.slice(3));
  assert.equal(once.text, "one\n\n0123456789abcdefXYZ");
  assert.equal(split.text, "one\n\n0123456789abcdefXYZ");
});

test("F4-A2-01 blank text has no preview", () => {
  assert.equal(previewBody(""), null);
  assert.equal(previewBody("  \n "), null);
});

test("F4-A2-02 text up to 12000 bytes passes through", () => {
  assert.equal(previewBody("hello"), "hello");
  assert.equal(previewBody("x".repeat(12000)), "x".repeat(12000));
});

test("F4-A2-03 longer text keeps the last 8000 bytes", () => {
  assert.equal(previewBody("x".repeat(12001)), CUT + "x".repeat(8000));
});

test("F4-A2-04 the first partial line of the tail is dropped", () => {
  const text = "head\n" + "y".repeat(9000) + "\n" + "z".repeat(5000);
  assert.equal(previewBody(text), CUT + "z".repeat(5000));
});

test("F4-A2-05 multibyte characters are cut on a boundary", () => {
  assert.equal(previewBody("\u6C49".repeat(5000)), CUT + "\u6C49".repeat(2666));
  const emoji = "\u{1F600}".repeat(3001);
  const body = previewBody(emoji);
  assert.equal(body, CUT + "\u{1F600}".repeat(2000));
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(body), false);
});

test("F4-A2-06 a whitespace-only remainder keeps the first tail line", () => {
  const text = "q".repeat(12000) + "\n   ";
  assert.equal(previewBody(text), CUT + "q".repeat(7996) + "\n   ");
});

test("F4-A2-07 unclosed fences are closed when the body is short", () => {
  assert.equal(previewBody("text\n```js\nconst a = 1;"), "text\n```js\nconst a = 1;\n```");
  assert.equal(previewBody("```\ncode\n"), "```\ncode\n```");
  assert.equal(previewBody("```\ncode\n```\n"), "```\ncode\n```\n");
});

test("F4-A2-08 fence run character, length, and trailing text matter", () => {
  assert.equal(previewBody("~~~~\ncode\n~~~"), "~~~~\ncode\n~~~\n~~~~");
  assert.equal(previewBody("```\na\n````"), "```\na\n````");
  assert.equal(previewBody("```\na\n``` x"), "```\na\n``` x\n```");
  assert.equal(previewBody("    ```\nx"), "    ```\nx");
});

test("F4-A2-09 a fence cut by truncation is reopened without its language", () => {
  const body = previewBody("```py\n" + "line\n".repeat(3000));
  assert.ok(body.startsWith(CUT + "```\nline\n"));
  assert.ok(body.endsWith("line\n```"));
  assert.ok(new TextEncoder().encode(body).length <= 12000);
});

test("F4-A2-10 a fence closed before the cut is not reopened", () => {
  const body = previewBody("```\ncode\n```\n" + "w\n".repeat(7000));
  assert.equal(body, CUT + "w\n".repeat(3999));
});

test("F4-A2-11 a BOM at the cut stays in the original suffix", () => {
  const text = "x".repeat(5000) + "\uFEFF" + "y".repeat(7997);
  assert.equal(previewBody(text), CUT + "\uFEFF" + "y".repeat(7997));
});

test("F4-A2-12 a lone surrogate at the cut is preserved", () => {
  const text = "x".repeat(5000) + "\uD800" + "y".repeat(7997);
  assert.equal(previewBody(text), CUT + "\uD800" + "y".repeat(7997));
});

test("F4-A2-13 closing a fence never exceeds the byte budget", () => {
  const text = "```\n" + "x".repeat(11996);
  assert.equal(previewBody(text), CUT + "```\n" + "x".repeat(8000) + "\n```");
});

test("F4-A2-14 an oversized fence run falls back to the bare tail", () => {
  const body = previewBody("`".repeat(12000) + "\n" + "line\n".repeat(3000));
  assert.equal(/`{4,}/.test(body), false);
  assert.ok(body.startsWith(CUT));
  assert.ok(new TextEncoder().encode(body).length <= 12000);
});

test("F4-A2-15 every preview stays within 12000 bytes", () => {
  const inputs = [
    "", "  \n ", "hello",
    "x".repeat(12000),
    "x".repeat(12001),
    "head\n" + "y".repeat(9000) + "\n" + "z".repeat(5000),
    "\u6C49".repeat(5000),
    "\u{1F600}".repeat(3001),
    "q".repeat(12000) + "\n   ",
    "text\n```js\nconst a = 1;",
    "```\ncode\n",
    "```\ncode\n```\n",
    "~~~~\ncode\n~~~",
    "```\na\n````",
    "```\na\n``` x",
    "    ```\nx",
    "```py\n" + "line\n".repeat(3000),
    "```\ncode\n```\n" + "w\n".repeat(7000),
    "x".repeat(5000) + "\uFEFF" + "y".repeat(7997),
    "x".repeat(5000) + "\uD800" + "y".repeat(7997),
    "```\n" + "x".repeat(11996),
    "`".repeat(12000) + "\n" + "line\n".repeat(3000),
  ];
  for (const text of inputs) {
    const body = previewBody(text);
    if (body !== null) assert.ok(new TextEncoder().encode(body).length <= 12000, JSON.stringify(text.slice(0, 20)));
  }
});
