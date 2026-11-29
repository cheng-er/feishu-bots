import assert from "node:assert/strict";
import test from "node:test";
import { formatProgressStep, renderStatusCard, STEP_LINE_MAX_CHARS, STEPS_MAX_VISIBLE } from "../../server/core/status-card.ts";
import type { ProgressStep } from "../../server/core/types.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";

const NOW = "2026-11-28T04:34:00.000Z";

test("P025-S-T04-02 formatProgressStep formats all tool actions, unknown tools, missing targets, and text in zh-CN and en", () => {
  const cases: Array<[ProgressStep, string, string]> = [
    [{ kind: "tool", action: "read", name: "read", target: "a/b.ts" }, "读文件：a/b.ts", "Read file: a/b.ts"],
    [{ kind: "tool", action: "search", name: "grep", target: "token" }, "搜索：token", "Search: token"],
    [{ kind: "tool", action: "shell", name: "bash", target: "npm test" }, "运行命令：npm test", "Run command: npm test"],
    [{ kind: "tool", action: "edit", name: "edit", target: "x.ts" }, "改文件：x.ts", "Edit file: x.ts"],
    [{ kind: "tool", action: "browse", name: "fetch", target: "https://a.example" }, "查网页：https://a.example", "Browse: https://a.example"],
    [{ kind: "tool", action: "other", name: "customTool", target: "ignored" }, "使用工具：customTool", "Use tool: customTool"],
    [{ kind: "tool", action: "shell", name: "shell", target: null }, "运行命令", "Run command"],
    [{ kind: "tool", action: "read", name: "read", target: "   " }, "读文件", "Read file"],
    [{ kind: "tool", action: "other", name: "  ", target: null }, "使用工具", "Use tool"],
    [{ kind: "text", text: "  first line\nsecond  " }, "first line second", "first line second"],
  ];

  for (const [step, expectedZh, expectedEn] of cases) {
    assert.equal(formatProgressStep(step, zhCN), expectedZh);
    assert.equal(formatProgressStep(step, en), expectedEn);
  }
});

test("P025-S-T05-02 formatProgressStep enforces 80 code-point truncation, escapes markdown & <at>, and never splits surrogate pairs", () => {
  const emojiLong = "🔍".repeat(100);
  const formatted = formatProgressStep({ kind: "text", text: emojiLong }, zhCN);
  const chars = [...formatted];
  assert.equal(chars.length, STEP_LINE_MAX_CHARS);
  assert.equal(chars.at(-1), "…");
  assert.ok(!/[\uD800-\uDFFF]/.test(formatted.replace(/[\u{10000}-\u{10FFFF}]/gu, "")), "no lone surrogates");

  const unsafe = formatProgressStep({
    kind: "tool",
    action: "shell",
    name: "bash",
    target: "echo `hi` *a* _b_ [c](d) <at id=ou_1></at>\r\nnext",
  }, en);
  assert.ok(!/[\r\n]/.test(unsafe));
  assert.ok(!unsafe.includes("<at"));
  assert.ok(!/[*_[\]()\\`<>]/.test(unsafe));
});

test("P025-S-T06-02 renderStatusCard omits panel when steps are all blank and uses singular/plural English headers", () => {
  const blankSteps: ProgressStep[] = [{ kind: "text", text: "   \n\t  " }];
  assert.deepEqual(
    renderStatusCard({ kind: "thinking", endedAt: null }, { texts: en, jobId: "j1", steps: blankSteps }),
    renderStatusCard({ kind: "thinking", endedAt: null }, { texts: en, jobId: "j1" }),
  );

  const oneStep = renderStatusCard(
    { kind: "done", endedAt: NOW },
    { texts: en, timeZone: "Asia/Shanghai", steps: [{ kind: "tool", action: "read", name: "read", target: "a.ts" }] },
  );
  assert.ok(JSON.stringify(oneStep).includes("Activity · 1 step"));
  assert.ok(!JSON.stringify(oneStep).includes("1 steps"));

  const thirtyOne = Array.from({ length: STEPS_MAX_VISIBLE + 1 }, (_, i) => ({
    kind: "tool" as const,
    action: "read" as const,
    name: "read",
    target: `f${i + 1}.ts`,
  }));
  const card31 = renderStatusCard({ kind: "tool", endedAt: null }, { texts: en, jobId: "j31", steps: thirtyOne });
  assert.ok(JSON.stringify(card31).includes("Activity · 31 steps"));
  assert.ok(JSON.stringify(card31).includes("…1 earlier step"));
  assert.ok(!JSON.stringify(card31).includes("1 earlier steps"));
});
