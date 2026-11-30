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
  await catalog.update(d => { for (let i = 0; i < count; i++) { const appId = `cli_${i}`; d.apps[appId] = { appId, name: `bot${i}`, description: "", origin: "import", enabled: true, managedBy: { appId: "cli_manager", openId: "owner" }, target: { agentId: `agent${i}`, cwd: `/work/${i}`, ownerOpenId: "owner", boundAt: `gen${i}` } }; } });
  const ownership = new AgentOwnership({ catalog, legacy, operations });
  const runtime = { authorize: async (c: typeof ctx) => c.ownerOpenId === "owner" && c.managerAppId === "cli_manager" && c.privateChat,
    status: async () => "online" as const, modelName: async (_agentId: string) => "Pro", hasInFlight: async () => false,
    validateEnable: async () => {}, start: async () => {}, stop: async () => {}, retire: async () => {}, forget: async () => {},
    withQuiesced: async <T>(_appId: string, fn: () => Promise<T>) => fn(),
    inFlightTasks: async (_appId: string): Promise<string[]> => [], stopInFlight: async (_appId: string, _tasks: string[]) => {} };
  runtime.inFlightTasks = async appId => await runtime.hasInFlight(appId) ? ['legacy-fixture'] : [];
  t.after(async () => { await catalog.close(); await legacy.close(); await operations.close(); await rm(root, { recursive: true, force: true }); });
  const module = await import("../../server/bots/management.ts");
  const service = new module.ManagementService({ root, catalog, ownership, runtime });
  await service.load();
  return { root, catalog, legacy, operations, ownership, runtime, service };
}

test("B6-14 management list looks up the bound agent model by agent ID", async t => {
  const f = await fixture(t); const seen: unknown[] = [];
  f.runtime.modelName = async (agentId: string) => { seen.push(agentId); return "codex/model"; };
  const result = await f.service.list(ctx);
  assert.deepEqual(seen, ["agent0"]); assert.equal(result.rows[0]!.model, "codex/model");
});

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

test("C1-08 删除确认仅清除目标本地目录项与密钥，重复投递不影响其他记录", async t => {
  const f = await fixture(t, 2);
  const { appDataRoot } = await import("../../server/store/paths.ts");
  const { writeAppSecret, readAppSecret } = await import("../../server/store/secret-store.ts");
  await writeAppSecret(appDataRoot(f.root, "cli_0"), { appId: "cli_0", appSecret: "dummy-0" });
  await writeAppSecret(appDataRoot(f.root, "cli_1"), { appId: "cli_1", appSecret: "dummy-1" });
  let retired = 0; f.runtime.retire = async () => { retired++; };
  const gen = (await f.service.list(ctx)).rows[0]!.generation;
  const op = await f.service.prepare(ctx, "delete", "cli_0", gen);
  await f.service.bindConfirmation(ctx, op.token, "delete-card");
  await assert.rejects(f.service.confirm({ ...ctx, messageId: "wrong" }, op.token));
  await f.service.confirm({ ...ctx, messageId: "delete-card" }, op.token);
  await f.service.confirm({ ...ctx, messageId: "delete-card" }, op.token);
  assert.equal(retired, 1); assert.equal(f.catalog.get().apps.cli_0, undefined);
  assert.equal(await readAppSecret(appDataRoot(f.root, "cli_0")), null);
  assert.ok(f.catalog.get().apps.cli_1); assert.ok(await readAppSecret(appDataRoot(f.root, "cli_1")));
});

test("C1-09 删除中断后重载并重试可恢复，过期确认不可删除改动过的条目", async t => {
  const f = await fixture(t); let attempts = 0;
  f.runtime.retire = async () => { if (++attempts === 1) throw new Error("interrupted"); };
  const generation = (await f.service.list(ctx)).rows[0]!.generation;
  const stale = await f.service.prepare(ctx, "delete", "cli_0", generation);
  await f.service.bindConfirmation(ctx, stale.token, "stale-card");
  await f.catalog.update(d => { d.apps.cli_0!.name = "edited"; });
  await assert.rejects(f.service.confirm({ ...ctx, messageId: "stale-card" }, stale.token));
  const op = await f.service.prepare(ctx, "delete", "cli_0", (await f.service.list(ctx)).rows[0]!.generation);
  await f.service.bindConfirmation(ctx, op.token, "delete-card");
  await assert.rejects(f.service.confirm({ ...ctx, messageId: "delete-card" }, op.token), /interrupted/);
  assert.equal(f.catalog.get().apps.cli_0!.enabled, false);
  await f.service.close();
  const { ManagementService } = await import("../../server/bots/management.ts");
  const resumed = new ManagementService({ root: f.root, catalog: f.catalog, ownership: f.ownership, runtime: f.runtime });
  await resumed.load(); await resumed.confirm({ ...ctx, messageId: "delete-card" }, op.token);
  assert.equal(f.catalog.get().apps.cli_0, undefined); assert.equal(attempts, 2); await resumed.close();
});

test("C1-10 改名只改本地，换绑在途和已占用目标被拒绝", async t => {
  const f = await fixture(t, 2);
  assert.equal(typeof f.service.rename, "function");
  let generation = (await f.service.list(ctx)).rows[0]!.generation;
  await f.service.rename(ctx, "cli_0", generation, "New name");
  assert.equal(f.catalog.get().apps.cli_0!.name, "New name");
  assert.equal(f.catalog.get().apps.cli_0!.target!.agentId, "agent0");
  await assert.rejects(f.service.rename(ctx, "cli_0", generation, "stale"));
  generation = (await f.service.list(ctx)).rows.find(row => row.appId === "cli_0")!.generation;
  const target = { agentId: "agent1", cwd: "/new", ownerOpenId: "owner" };
  f.runtime.hasInFlight = async () => true;
  await assert.rejects(f.service.rebind(ctx, "cli_0", generation, target), /in.flight/i);
  f.runtime.hasInFlight = async () => false;
  await assert.rejects(f.service.rebind(ctx, "cli_0", generation, target), /occupied/i);
  assert.equal(f.catalog.get().apps.cli_0!.target!.agentId, "agent0");
});

test("C1-11 合法换绑经占用协调器并更新绑定代次", async t => {
  const f = await fixture(t); assert.equal(typeof f.service.rebind, "function");
  const old = f.catalog.get().apps.cli_0!.target!.boundAt;
  const generation = (await f.service.list(ctx)).rows[0]!.generation;
  await f.service.rebind(ctx, "cli_0", generation, { agentId: "free", cwd: "/new", ownerOpenId: "owner" });
  const target = f.catalog.get().apps.cli_0!.target!;
  assert.equal(target.agentId, "free"); assert.notEqual(target.boundAt, old);
  await assert.rejects(f.ownership.assignRole("cli_0", { ...target, agentId: "free" }, { ...f.catalog.get().apps.cli_0!, name: "outdated" }));
});

test("C1-12 停用再启用后旧确认和旧列表动作不得复活", async t => {
  const f = await fixture(t);
  const original = (await f.service.list(ctx)).rows[0]!.generation;
  const old = await f.service.prepare(ctx, "delete", "cli_0", original);
  await f.service.bindConfirmation(ctx, old.token, "old-card");
  const disable = await f.service.prepare(ctx, "disable", "cli_0", original);
  await f.service.bindConfirmation(ctx, disable.token, "disable-card");
  await f.service.confirm({ ...ctx, messageId: "disable-card" }, disable.token);
  await f.service.enable(ctx, "cli_0", (await f.service.list(ctx)).rows[0]!.generation);
  await assert.rejects(f.service.confirm({ ...ctx, messageId: "old-card" }, old.token));
  await assert.rejects(f.service.prepare(ctx, "disable", "cli_0", original));
  assert.ok(f.catalog.get().apps.cli_0);
});

test("C1-13 删除清理密钥后目录写入中断，重启恢复且不清理新纪录", async t => {
  const f = await fixture(t);
  const { appDataRoot } = await import("../../server/store/paths.ts");
  const { writeAppSecret, readAppSecret } = await import("../../server/store/secret-store.ts");
  await writeAppSecret(appDataRoot(f.root, "cli_0"), { appId: "cli_0", appSecret: "dummy" });
  const op = await f.service.prepare(ctx, "delete", "cli_0", (await f.service.list(ctx)).rows[0]!.generation);
  await f.service.bindConfirmation(ctx, op.token, "confirm-card");
  const update = f.catalog.update.bind(f.catalog);
  f.catalog.update = async mutator => {
    const draft = f.catalog.get(); mutator(draft);
    if (!draft.apps.cli_0) throw new Error("catalog write interrupted");
    return update(mutator);
  };
  await assert.rejects(f.service.confirm({ ...ctx, messageId: "confirm-card" }, op.token), /interrupted/);
  assert.equal(await readAppSecret(appDataRoot(f.root, "cli_0")), null);
  f.catalog.update = update;
  await f.service.close();
  const { ManagementService } = await import("../../server/bots/management.ts");
  const resumed = new ManagementService({ root: f.root, catalog: f.catalog, ownership: f.ownership, runtime: f.runtime });
  await resumed.load(); assert.equal(typeof resumed.recover, "function"); await resumed.recover();
  assert.equal(f.catalog.get().apps.cli_0, undefined);
  await writeAppSecret(appDataRoot(f.root, "cli_0"), { appId: "cli_0", appSecret: "replacement" });
  await resumed.recover(); assert.ok(await readAppSecret(appDataRoot(f.root, "cli_0")));
  await resumed.close();
});

test("C1-15 停用条目存储待核对时仍显示待核对", async t => {
  const f = await fixture(t); await f.catalog.update(d => { d.apps.cli_0!.enabled = false; });
  f.runtime.status = async () => "repair";
  assert.equal((await f.service.list(ctx)).rows[0]!.status, "repair");
});

test("C1-16 取消确认只允许同一确认卡与主人，取消后无法执行", async t => {
  const f = await fixture(t); assert.equal(typeof f.service.cancel, "function");
  const op = await f.service.prepare(ctx, "delete", "cli_0", (await f.service.list(ctx)).rows[0]!.generation);
  await f.service.bindConfirmation(ctx, op.token, "confirm-card");
  await assert.rejects(f.service.cancel({ ...ctx, messageId: "other" }, op.token));
  await f.service.cancel({ ...ctx, messageId: "confirm-card" }, op.token);
  await f.service.cancel({ ...ctx, messageId: "confirm-card" }, op.token);
  await assert.rejects(f.service.confirm({ ...ctx, messageId: "confirm-card" }, op.token));
  assert.ok(f.catalog.get().apps.cli_0);
});

test("C1-17 删除清理与移除目录保持在同一运行时隔离区内", async t => {
  const f = await fixture(t); let held = false;
  f.runtime.withQuiesced = async (_id, work) => { assert.equal(held, false); held = true; try { return await work(); } finally { held = false; } };
  const update = f.catalog.update.bind(f.catalog);
  f.catalog.update = async mutator => {
    const draft = f.catalog.get(); mutator(draft);
    if (!draft.apps.cli_0) assert.equal(held, true, "catalog removal must remain quiesced");
    return update(mutator);
  };
  const op = await f.service.prepare(ctx, "delete", "cli_0", (await f.service.list(ctx)).rows[0]!.generation);
  await f.service.bindConfirmation(ctx, op.token, "confirm-card");
  await f.service.confirm({ ...ctx, messageId: "confirm-card" }, op.token);
  assert.equal(f.catalog.get().apps.cli_0, undefined);
});

test("C1-18 旧服务重复关闭不能释放新实例的管理租约", async t => {
  const f = await fixture(t); await f.service.close();
  const { ManagementService } = await import("../../server/bots/management.ts");
  const opts = { root: f.root, catalog: f.catalog, ownership: f.ownership, runtime: f.runtime };
  const next = new ManagementService(opts); await next.load(); await f.service.close();
  const competing = new ManagementService(opts); await assert.rejects(competing.load(), /already active/);
  await next.close();
});

test("C1-返工1-R1 待恢复操作阻止同一应用的其他确认，重载恢复原操作", async t => {
  const f = await fixture(t);
  const generation = (await f.service.list(ctx)).rows[0]!.generation;
  const first = await f.service.prepare(ctx, "disable", "cli_0", generation);
  const second = await f.service.prepare(ctx, "disable", "cli_0", generation);
  await f.service.bindConfirmation(ctx, first.token, "first-card");
  await f.service.bindConfirmation(ctx, second.token, "second-card");
  let fail = true;
  f.runtime.withQuiesced = async (_id, work) => { if (fail) { fail = false; throw new Error("interrupted"); } return work(); };
  await assert.rejects(f.service.confirm({ ...ctx, messageId: "first-card" }, first.token), /interrupted/);
  await assert.rejects(f.service.confirm({ ...ctx, messageId: "second-card" }, second.token), /needs recovery/);
  assert.equal(f.catalog.get().apps.cli_0!.enabled, true);
  await f.service.close();
  const { ManagementService } = await import("../../server/bots/management.ts");
  const resumed = new ManagementService({ root: f.root, catalog: f.catalog, ownership: f.ownership, runtime: f.runtime });
  try {
    await resumed.load(); await resumed.recover();
    assert.equal(f.catalog.get().apps.cli_0!.enabled, false);
    await assert.rejects(resumed.confirm({ ...ctx, messageId: "second-card" }, second.token), /Stale confirmation/);
    await resumed.confirm({ ...ctx, messageId: "first-card" }, first.token);
  } finally { await resumed.close(); }
});

test("C1-返工1-R2 已完成历史不能占满日志，保留有效确认与可恢复操作", async t => {
  const { readFile, writeFile } = await import("node:fs/promises");
  const f = await fixture(t);
  const generation = (await f.service.list(ctx)).rows[0]!.generation;
  const seed = await f.service.prepare(ctx, "disable", "cli_0", generation);
  await f.service.bindConfirmation(ctx, seed.token, "seed-card");
  await f.service.close();
  const path = join(f.root, "management.v1.json");
  const journal = JSON.parse(await readFile(path, "utf8"));
  const base = journal.operations[0];
  const token = (n: number) => n.toString(16).padStart(48, "0");
  const keepPending = { ...base, token: token(1), appId: "cli_other1", state: "pending", expires: Date.now() + 600_000 };
  const keepRunning = { ...base, token: token(2), appId: "cli_other2", state: "running" };
  const keepCleaned = { ...base, token: token(3), appId: "cli_other3", state: "cleaned" };
  journal.operations = [keepPending, keepRunning, keepCleaned, ...Array.from({ length: 9997 }, (_, n) => ({ ...base, token: token(n + 4), state: n === 0 ? "pending" : n % 2 === 0 ? "done" : "cancelled", expires: n === 0 ? 1 : Date.now() + 600_000 }))];
  await writeFile(path, JSON.stringify(journal));
  const { ManagementService } = await import("../../server/bots/management.ts");
  const resumed = new ManagementService({ root: f.root, catalog: f.catalog, ownership: f.ownership, runtime: f.runtime });
  try {
    await resumed.load();
    let disable: Awaited<ReturnType<typeof resumed.prepare>> | undefined;
    let deletion: Awaited<ReturnType<typeof resumed.prepare>> | undefined;
    await assert.doesNotReject(async () => { disable = await resumed.prepare(ctx, "disable", "cli_0", generation); });
    await assert.doesNotReject(async () => { deletion = await resumed.prepare(ctx, "delete", "cli_0", generation); });
    assert.ok(disable && deletion);
    const after = JSON.parse(await readFile(path, "utf8"));
    assert.equal(after.operations.length, 10000);
    assert.ok(!after.operations.some((op: { token: string }) => op.token === token(4)), "expired pending removed first");
    assert.ok(!after.operations.some((op: { token: string }) => op.token === token(5)), "oldest terminal removed next");
    await assert.rejects(resumed.confirm({ ...ctx, messageId: "seed-card" }, token(5)), /Unknown confirmation/);
    for (const kept of [keepPending, keepRunning, keepCleaned, disable, deletion]) assert.ok(after.operations.some((op: { token: string }) => op.token === kept.token));
    await resumed.bindConfirmation(ctx, disable.token, "new-card");
  } finally { await resumed.close(); }
});

test("C1-返工1-R3 混合主人及管家时列表只包含当前归属", async t => {
  const f = await fixture(t, 7);
  await f.catalog.update(d => { d.apps.cli_1!.managedBy.openId = "other-owner"; d.apps.cli_3!.managedBy.appId = "cli_other"; });
  const first = await f.service.list(ctx);
  assert.deepEqual(first.rows.map(row => row.appId), ["cli_0", "cli_2", "cli_4", "cli_5", "cli_6"]);
  assert.equal(first.nextToken, undefined);
});

test("C1-返工1-R4 容量全被有效确认占用时明确拒绝，不丢失操作", async t => {
  const { readFile, writeFile } = await import("node:fs/promises");
  const f = await fixture(t);
  const generation = (await f.service.list(ctx)).rows[0]!.generation;
  await f.service.prepare(ctx, "disable", "cli_0", generation);
  await f.service.close();
  const path = join(f.root, "management.v1.json");
  const journal = JSON.parse(await readFile(path, "utf8"));
  const base = journal.operations[0];
  journal.operations = Array.from({ length: 10000 }, (_, n) => ({ ...base, token: n.toString(16).padStart(48, "0"), expires: Date.now() + 600_000 }));
  await writeFile(path, JSON.stringify(journal));
  const { ManagementService } = await import("../../server/bots/management.ts");
  const resumed = new ManagementService({ root: f.root, catalog: f.catalog, ownership: f.ownership, runtime: f.runtime });
  try {
    await resumed.load();
    await assert.rejects(resumed.prepare(ctx, "disable", "cli_0", generation), /capacity exhausted/);
    assert.equal(JSON.parse(await readFile(path, "utf8")).operations.length, 10000);
    await resumed.bindConfirmation(ctx, journal.operations[0].token, "still-valid");
  } finally { await resumed.close(); }
});

test("C4-03 确认显示准确数量并先停止任务；失败时保持连接及启用状态", async t => {
  const f = await fixture(t);
  const calls: string[] = [];
  Object.assign(f.runtime, { inFlightTasks: async () => ['j1', 'j2'], stopInFlight: async () => { calls.push('tasks'); throw new Error('cancel uncertain'); } });
  f.runtime.stop = async () => { calls.push('disconnect'); };
  const generation = (await f.service.list(ctx)).rows[0]!.generation;
  const op = await f.service.prepare(ctx, 'disable', 'cli_0', generation);
  assert.equal(op.inFlightCount, 2);
  await f.service.bindConfirmation(ctx, op.token, 'confirm-card');
  await assert.rejects(f.service.confirm({ ...ctx, messageId:'confirm-card' }, op.token), /cancel uncertain/);
  assert.deepEqual(calls, ['tasks']);
  assert.equal(f.catalog.get().apps.cli_0!.enabled, true);
});

test("C4-04 确认后出现新任务则旧确认永久失效，不断连", async t => {
  const f = await fixture(t); let tasks = ['old']; let stopped = false;
  f.runtime.inFlightTasks = async () => tasks;
  f.runtime.stopInFlight = async () => { stopped = true; };
  const op = await f.service.prepare(ctx, 'disable', 'cli_0', (await f.service.list(ctx)).rows[0]!.generation);
  await f.service.bindConfirmation(ctx, op.token, 'confirmation');
  tasks = ['old', 'new'];
  await assert.rejects(f.service.confirm({ ...ctx, messageId:'confirmation' }, op.token), /new confirmation/);
  tasks = ['old'];
  await assert.rejects(f.service.confirm({ ...ctx, messageId:'confirmation' }, op.token), /cancelled/);
  assert.equal(stopped, false); assert.equal(f.catalog.get().apps.cli_0!.enabled, true);
});

test("C4-05 本机列表和停用同一目录并核对代次和任务快照", async t => {
  const f = await fixture(t, 2); const calls: string[] = [];
  f.runtime.inFlightTasks = async id => id === 'cli_0' ? ['j1', 'j2'] : [];
  f.runtime.stopInFlight = async (id, jobs) => { calls.push(`tasks:${id}:${jobs.length}`); };
  f.runtime.stop = async id => { calls.push(`stop:${id}`); };
  const rows = await f.service.listLocal();
  const row = rows.find(x => x.appId === 'cli_0')!;
  assert.equal(row.inFlightCount, 2);
  await assert.rejects(f.service.disableLocal('cli_0', 'stale', row.inFlightGeneration));
  await f.service.disableLocal('cli_0', row.generation, row.inFlightGeneration);
  assert.deepEqual(calls, ['tasks:cli_0:2', 'stop:cli_0']);
  assert.equal(f.catalog.get().apps.cli_0!.enabled, false);
  assert.equal(f.catalog.get().apps.cli_1!.enabled, true);
});

test('C4-11 本机停用断连中断后重启恢复，不恢复旧代次', async t => {
  const f = await fixture(t); const row = (await f.service.listLocal())[0]!; let attempts = 0;
  f.runtime.stop = async () => { if (++attempts === 1) throw new Error('connection close interrupted'); };
  await assert.rejects(f.service.disableLocal('cli_0', row.generation, row.inFlightGeneration), /interrupted/);
  assert.equal(f.catalog.get().apps.cli_0!.enabled, false);
  await f.service.close();
  const {ManagementService} = await import('../../server/bots/management.ts');
  const service = new ManagementService({root:f.root,catalog:f.catalog,ownership:f.ownership,runtime:f.runtime});
  try { await service.load(); await service.recover(); assert.equal(attempts, 2);
    await assert.rejects(service.disableLocal('cli_0', row.generation, row.inFlightGeneration));
  } finally { await service.close(); }
});

test('C4-18 删除目录后终态写入中断可重试完成清理', async t => {
  const f=await fixture(t); let attempts=0;
  f.runtime.forget=async()=>{if(++attempts===1)throw new Error('forget interrupted');};
  const generation=(await f.service.list(ctx)).rows[0]!.generation;
  const op=await f.service.prepare(ctx,'delete','cli_0',generation); await f.service.bindConfirmation(ctx,op.token,'confirmation');
  await assert.rejects(f.service.confirm({...ctx,messageId:'confirmation'},op.token),/interrupted/);
  assert.equal(f.catalog.get().apps.cli_0,undefined);
  await f.service.confirm({...ctx,messageId:'confirmation'},op.token);
  assert.equal(attempts,2);
});

test('C4-19 关闭后迟到的任务清单不能创建新的确认', async t => {
  const f = await fixture(t); const entered=Promise.withResolvers<void>(), gate=Promise.withResolvers<void>();
  f.runtime.inFlightTasks=async()=>{entered.resolve();await gate.promise;return [];};
  const generation=(await f.service.list(ctx)).rows[0]!.generation;
  const preparing=f.service.prepare(ctx,'disable','cli_0',generation);
  await entered.promise; const closing=f.service.close(); gate.resolve();
  await assert.rejects(preparing,/closed|stopped/i); await closing;
  assert.equal(f.catalog.get().apps.cli_0!.enabled,true);
});

test('C4-21 关闭时在途停止迟到，不再修改目录或断连', async t => {
  const f=await fixture(t); const entered=Promise.withResolvers<void>(), gate=Promise.withResolvers<void>(); let disconnected=false;
  f.runtime.stopInFlight=async()=>{entered.resolve();await gate.promise;}; f.runtime.stop=async()=>{disconnected=true;};
  const generation=(await f.service.list(ctx)).rows[0]!.generation;
  const op=await f.service.prepare(ctx,'disable','cli_0',generation); await f.service.bindConfirmation(ctx,op.token,'confirmation');
  const confirming=f.service.confirm({...ctx,messageId:'confirmation'},op.token); await entered.promise;
  const closing=f.service.close(); gate.resolve();
  await assert.rejects(confirming,/stopped/i); await closing;
  assert.equal(f.catalog.get().apps.cli_0!.enabled,true); assert.equal(disconnected,false);
  const {ManagementService}=await import('../../server/bots/management.ts');
  f.runtime.stopInFlight=async()=>{};
  const resumed=new ManagementService({root:f.root,catalog:f.catalog,ownership:f.ownership,runtime:f.runtime});
  try {await resumed.load();await resumed.recover();assert.equal(f.catalog.get().apps.cli_0!.enabled,false);}
  finally {await resumed.close();}
});
