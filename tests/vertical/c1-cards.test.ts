import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";

test("C1-01 management card generator and empty state", async () => {
  const path = new URL("../../server/bots/management-cards.ts", import.meta.url);
  assert.ok(existsSync(path), "management cards module must exist");
  const { managementListCard } = await import(path.href);
  const card = managementListCard([]);
  assert.match(JSON.stringify(card), /还没有机器人/);
});

test("C1-02 列表卡显示每个角色状态、档位、目录及适用操作", async () => {
  const { managementListCard } = await import("../../server/bots/management-cards.ts");
  const card = managementListCard([
    { appId: "cli_a", name: "Alpha", status: "online", model: "Pro", cwd: "/work/a", generation: "g1" },
    { appId: "cli_b", name: "Beta", status: "disabled", model: "Basic", cwd: "/work/b", generation: "g2" },
    { appId: "cli_c", name: "Gamma", status: "error", model: "Pro", cwd: "/work/c", generation: "g3" },
    { appId: "cli_d", name: "Delta", status: "repair", model: "-", cwd: "-", generation: "g4" },
  ]);
  const json = JSON.stringify(card);
  for (const text of ["Alpha", "在线", "已停用", "出错", "需要处理", "Pro", "disable", "enable", "delete"]) assert.ok(json.includes(text), text);
  // 目录显示文件夹名（不再整段路径）
  assert.ok(json.includes('"content":"a"'), "directory short name");
  assert.equal(card.schema, "2.0");
});

test("C1-03 列表页按钮携带受控页令牌，确认卡绑定操作及来源", async () => {
  const { managementListCard, managementConfirmCard } = await import("../../server/bots/management-cards.ts");
  const page = JSON.stringify(managementListCard([], { nextToken: "opaque-next", locale: "en" }));
  assert.match(page, /opaque-next/); assert.match(page, /Next/); assert.match(page, /No bots/);
  const confirmation = JSON.stringify(managementConfirmCard({ action: "delete", token: "opaque-confirm", name: "Alpha", locale: "zh-CN" }));
  assert.match(confirmation, /移除「Alpha」？/); assert.match(confirmation, /opaque-confirm/); assert.match(confirmation, /Alpha/);
});

test("C1-14 行内操作与文本长度受控，待核对优先显示", async t => {
  const { managementListCard } = await import("../../server/bots/management-cards.ts");
  const row = { appId: "cli_a", name: "x".repeat(5000), status: "repair", model: "p", cwd: "/work", generation: "g" } as const;
  const card = managementListCard([row]);
  assert.equal(card.body.elements[0]!.tag, "column_set");
  assert.ok(JSON.stringify(card).length < 3000);
});

test("C4-01 停用确认显示在途任务数量及先停止任务", async () => {
  const { managementConfirmCard } = await import("../../server/bots/management-cards.ts");
  const card = JSON.stringify(managementConfirmCard({ action: "disable", token: "t", name: "Alpha", inFlightCount: 3 }));
  assert.match(card, /它还有 3 个任务在进行，会先被停止/);
});
