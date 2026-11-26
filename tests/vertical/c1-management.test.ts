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

test("C1-05 有在途停用要求确认，重启保留停用，启用只启动一次", async t => {
  const f = await fixture(t); let stops = 0, starts = 0;
  f.runtime.hasInFlight = async () => true;
  f.runtime.stop = async () => { stops++; }; f.runtime.start = async () => { starts++; };
  assert.equal(typeof f.service.prepare, "function");
  const generation = (await f.service.list(ctx)).rows[0]!.generation;
  const pending = await f.service.prepare(ctx, "disable", "cli_0", generation);
  assert.equal(pending.inFlight, true); assert.equal(f.catalog.get().apps.cli_0!.enabled, true);
  await f.service.bindConfirmation(ctx, pending.token, "confirm-card");
  await assert.rejects(f.service.confirm({ ...ctx, messageId: "card" }, pending.token));
  await assert.rejects(f.service.confirm({ ...ctx, ownerOpenId: "intruder", messageId: "confirm-card" }, pending.token));
  await f.service.confirm({ ...ctx, messageId: "confirm-card" }, pending.token);
  await f.service.confirm({ ...ctx, messageId: "confirm-card" }, pending.token);
  assert.equal(stops, 1); assert.equal(f.catalog.get().apps.cli_0!.enabled, false);
  const reloaded = new BotCatalogStore({ root: f.root }); await reloaded.load();
  assert.equal(reloaded.get().apps.cli_0!.enabled, false); await reloaded.close();
  const disabledGeneration = (await f.service.list(ctx)).rows[0]!.generation;
  await f.service.enable(ctx, "cli_0", disabledGeneration);
  await f.service.enable(ctx, "cli_0", disabledGeneration);
  assert.equal(starts, 1); assert.equal(f.catalog.get().apps.cli_0!.enabled, true);
});

test("C1-06 过期代次和启用校验失败不改变角色或连接", async t => {
  const f = await fixture(t); let starts = 0;
  assert.equal(typeof f.service.prepare, "function");
  const generation = (await f.service.list(ctx)).rows[0]!.generation;
  await f.catalog.update(d => { d.apps.cli_0!.name = "new"; });
  await assert.rejects(f.service.prepare(ctx, "disable", "cli_0", generation));
  await f.catalog.update(d => { d.apps.cli_0!.enabled = false; });
  f.runtime.validateEnable = async () => { throw new Error("credentials invalid"); };
  f.runtime.start = async () => { starts++; };
  await assert.rejects(f.service.enable(ctx, "cli_0", (await f.service.list(ctx)).rows[0]!.generation));
  assert.equal(f.catalog.get().apps.cli_0!.enabled, false); assert.equal(starts, 0);
});

test("C1-07 启动失败后恢复停用，重试会重新校验并连接", async t => {
  const f = await fixture(t); await f.catalog.update(d => { d.apps.cli_0!.enabled = false; });
  const gen = (await f.service.list(ctx)).rows[0]!.generation; let attempts = 0; let stops = 0;
  f.runtime.start = async () => { if (++attempts === 1) throw new Error("connect failed"); };
  f.runtime.stop = async () => { stops++; };
  await assert.rejects(f.service.enable(ctx, "cli_0", gen), /connect failed/);
  assert.equal(f.catalog.get().apps.cli_0!.enabled, false); assert.equal(stops, 1);
  await f.service.enable(ctx, "cli_0", gen); assert.equal(attempts, 2);
});
