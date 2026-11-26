import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotCatalogStore, AgentOwnership } from "../../server/store/bot-catalog.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { StateStore } from "../../server/store/state-store.ts";

const ctx = { managerAppId: "cli_manager", ownerOpenId: "owner", chatId: "chat", messageId: "card", privateChat: true };
async function fixture(t: TestContext, count = 1) {
  const root = await mkdtemp(join(tmpdir(), "c1-"));
  const catalog = new BotCatalogStore({ root }); const legacy = new StateStore({ root }); const operations = new BotOperationsStore({ root });
  await catalog.load(); await legacy.load(); await operations.load();
  await catalog.update(d => { for (let i = 0; i < count; i++) { const appId = `cli_${i}`; d.apps[appId] = { appId, name: `bot${i}`, description: "", origin: "import", enabled: true, managedBy: { appId: "cli_manager", openId: "owner" }, target: { agentId: `agent${i}`, cwd: `/work/${i}`, profileId: "p", ownerOpenId: "owner", boundAt: `gen${i}` } }; } });
  const ownership = new AgentOwnership({ catalog, legacy, operations });
  const runtime = { authorize: async (c: typeof ctx) => c.ownerOpenId === "owner" && c.managerAppId === "cli_manager" && c.privateChat,
    status: async () => "online" as const, profileName: async () => "Pro", hasInFlight: async () => false,
    validateEnable: async () => {}, start: async () => {}, stop: async () => {}, retire: async () => {},
    withQuiesced: async <T>(_appId: string, fn: () => Promise<T>) => fn() };
  t.after(async () => { await catalog.close(); await legacy.close(); await operations.close(); await rm(root, { recursive: true, force: true }); });
  const module = await import("../../server/bots/management.ts");
  const service = new module.ManagementService({ root, catalog, ownership, runtime });
  await service.load();
  return { root, catalog, legacy, operations, ownership, runtime, service };
}

test("C1-04 列表仅展示认证主人所属机器人并限制旧页与越权访问", async t => {
  const { service, catalog } = await fixture(t, 7);
  const first = await service.list(ctx);
  assert.equal(first.rows.length, 5); assert.ok(first.nextToken);
  assert.equal((await service.list(ctx, first.nextToken)).rows.length, 2);
  await assert.rejects(service.list({ ...ctx, ownerOpenId: "intruder" }));
  await assert.rejects(service.list({ ...ctx, messageId: "other" }, first.nextToken));
  await catalog.update(d => { d.apps.cli_0!.name = "changed"; });
  await assert.rejects(service.list(ctx, first.nextToken));
});
