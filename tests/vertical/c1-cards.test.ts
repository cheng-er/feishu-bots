import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";

test("C1-01 management card generator and empty state", async () => {
  const path = new URL("../../server/bots/management-cards.ts", import.meta.url);
  assert.ok(existsSync(path), "management cards module must exist");
  const { managementListCard } = await import(path.href);
  const card = managementListCard([]);
  assert.match(JSON.stringify(card), /暂无机器人/);
});
