import assert from "node:assert/strict";
import test from "node:test";
import * as sessions from "../../server/commands/new-session.ts";

test("P026-N-18 权限换算把 Gemini 的 plan 退到 GPT 的 auto 并说明退档", () => {
  assert.equal(typeof sessions.resolveSwitchMode, "function");
  assert.deepEqual(sessions.resolveSwitchMode("antigravity", "plan", "codex", "zh-CN"), {
    modeId: "auto", notes: ["GPT 没有『只出方案』这一档，改成了『每步先问』"],
  });
  assert.deepEqual(sessions.resolveSwitchMode("terminal-claude", "acceptEdits", "codex", "zh-CN"), {
    modeId: "auto", notes: ["GPT 没有『改文件不问』这一档，改成了『每步先问』"],
  });
  assert.deepEqual(sessions.resolveSwitchMode("codex", "auto", "antigravity", "zh-CN"), {
    modeId: "default", notes: [],
  });
  assert.deepEqual(sessions.resolveSwitchMode("terminal-claude", "auto", "codex", "zh-CN"), {
    modeId: "auto-review", notes: [],
  });
});

test("P026-N-19 未知旧 mode 按每步先问换算并说明原因", () => {
  assert.equal(typeof sessions.resolveSwitchMode, "function");
  assert.deepEqual(sessions.resolveSwitchMode("codex", "unknown", "antigravity", "zh-CN"), {
    modeId: "default", notes: ["读不懂原来的权限档，按『每步先问』处理"],
  });
  assert.deepEqual(sessions.resolveSwitchMode("antigravity", "full-access", "terminal-claude", "zh-CN"), {
    modeId: "bypassPermissions", notes: [],
  });
  assert.deepEqual(sessions.resolveSwitchMode("codex", "custom-mode", "codex", "zh-CN"), {
    modeId: "custom-mode", notes: [],
  });
});