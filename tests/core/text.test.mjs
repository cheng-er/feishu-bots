import assert from "node:assert/strict";
import test from "node:test";
import * as core from "../../server/core/index.ts";

test("F4b3-T01 strips each supported leading divider", () => {
  assert.equal(core.stripLeadingDivider("\n\n---\n\nHello"), "Hello");
  assert.equal(core.stripLeadingDivider("***\nx"), "x");
  assert.equal(core.stripLeadingDivider("___\n\nx"), "x");
});

test("F4b3-T02 strips standalone, padded, CRLF and consecutive dividers", () => {
  assert.equal(core.stripLeadingDivider("---"), "");
  assert.equal(core.stripLeadingDivider("  ---  \n\n x"), " x");
  assert.equal(core.stripLeadingDivider("\r\n---\r\nA"), "A");
  assert.equal(core.stripLeadingDivider("---\n***\nA"), "A");
});

test("F4b3-T03 preserves non-leading dividers and non-matching lines", () => {
  assert.equal(core.stripLeadingDivider("Hello\n---\nWorld"), "Hello\n---\nWorld");
  assert.equal(core.stripLeadingDivider("--- x"), "--- x");
  assert.equal(core.stripLeadingDivider("- - -\nx"), "- - -\nx");
  assert.equal(core.stripLeadingDivider("--\nx"), "--\nx");
});
