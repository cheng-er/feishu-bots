import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { StateStore } from "../../server/store/state-store.ts";
import { BotCatalogStore } from "../../server/store/bot-catalog.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import type { BotCatalog } from "../../shared/bots.ts";

async function scratch(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "m1-agent-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const target = (agentId: string) => ({ agentId, cwd: "D:/work", ownerOpenId: "owner", boundAt: "generation" });
function addRoles(d: BotCatalog) {
  for (const appId of ["cli_a", "cli_b"]) d.apps[appId] = { appId, name: appId, description: "", origin: "import", managedBy: { appId: "cli_manager", openId: "owner" }, enabled: false, target: null };
}
const operationsByCatalog = new WeakMap<BotCatalogStore, BotOperationsStore>();
async function ownership(catalog: BotCatalogStore, legacy: StateStore, root: string, t: TestContext) {
  const module = await import("../../server/store/bot-catalog.ts");
  const Constructor = module.AgentOwnership;
  assert.equal(typeof Constructor, "function");
  let operations = operationsByCatalog.get(catalog);
  if (!operations) {
    operations = new BotOperationsStore({root}); await operations.load();
    operationsByCatalog.set(catalog, operations);
    const opened = operations;
    t.after(() => opened.close());
  }
  return new Constructor({catalog, legacy, operations});
}
test("M1-09 并发占用同一 agent 最多一个，重启后仍拒绝", async t => {
  const root = await scratch(t);
  const catalog = new BotCatalogStore({root}); const legacy = new StateStore({root});
  await catalog.load(); await legacy.load(); await catalog.update(addRoles);
  const owners = await ownership(catalog, legacy, root, t);
  const results = await Promise.allSettled([owners.assignRole("cli_a", target("agent")), owners.assignRole("cli_b", target("agent"))]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(results.filter(r => r.status === "rejected").length, 1);
  await catalog.close(); await legacy.close();
  const c2 = new BotCatalogStore({root}); const s2 = new StateStore({root}); await c2.load(); await s2.load();
  const owners2 = await ownership(c2,s2,root,t);
  const loser = Object.values(c2.get().apps).find(app => app.target === null)!;
  await assert.rejects(owners2.assignRole(loser.appId, target("agent")));
  await c2.close(); await s2.close();
});
test("M1-10 兼容绑定和有效配对预留阻止角色占用，角色阻止兼容写入", async t => {
  const root = await scratch(t);
  const catalog = new BotCatalogStore({root}); const legacy = new StateStore({root});
  await catalog.load(); await legacy.load(); await catalog.update(addRoles);
  const owners = await ownership(catalog,legacy,root,t);
  await owners.updateLegacy((draft: ReturnType<StateStore["get"]>) => {
    draft.bindings.push({chatId:"chat",agentId:"bound",ownerOpenId:"owner",boundAt:"time"});
    draft.pairings.push({agentId:"reserved",codeHash:"a".repeat(64),createdAt:"2026-01-01T00:00:00Z",expiresAt:"2099-01-01T00:00:00Z"});
  });
  await assert.rejects(owners.assignRole("cli_a",target("bound")));
  await assert.rejects(owners.assignRole("cli_a",target("reserved")));
  await owners.assignRole("cli_a",target("role"));
  await assert.rejects(owners.updateLegacy((draft: ReturnType<StateStore["get"]>) => {
    draft.bindings.push({chatId:"other",agentId:"role",ownerOpenId:"owner",boundAt:"time"});
  }));
  assert.equal(legacy.get().bindings.length,1);
  await catalog.close(); await legacy.close();
});
test("M1-11 同一目录的两个协调器竞争仍只有一个成功", async t => {
  const root = await scratch(t);
  const catalog = new BotCatalogStore({root}); const legacy = new StateStore({root});
  await catalog.load(); await legacy.load(); await catalog.update(addRoles);
  const first = await ownership(catalog,legacy,root,t); const second = await ownership(catalog,legacy,root,t);
  const outcomes = await Promise.allSettled([first.assignRole("cli_a",target("agent")), second.assignRole("cli_b",target("agent"))]);
  assert.equal(outcomes.filter(r => r.status === "fulfilled").length, 1);
  await catalog.close(); await legacy.close();
});
test("M1-12 两协调器的角色占用与兼容绑定竞争只允许一方成功", async t => {
  const root = await scratch(t);
  const catalog = new BotCatalogStore({root}); const legacy = new StateStore({root});
  await catalog.load(); await legacy.load(); await catalog.update(addRoles);
  const first = await ownership(catalog,legacy,root,t); const second = await ownership(catalog,legacy,root,t);
  const outcomes = await Promise.allSettled([
    first.assignRole("cli_a", target("agent")),
    second.updateLegacy((draft: ReturnType<StateStore["get"]>) => { draft.bindings.push({chatId:"chat",agentId:"agent",ownerOpenId:"owner",boundAt:"time"}); }),
  ]);
  assert.equal(outcomes.filter(r => r.status === "fulfilled").length, 1);
  await catalog.close(); await legacy.close();
});
test("M1-14 两个应用使用相同消息键及独立凭据后重载", async t => {
  const root = await scratch(t);
  const { appDataRoot } = await import("../../server/store/bot-catalog.ts");
  const { readAppSecret, writeAppSecret } = await import("../../server/store/secret-store.ts");
  const ids = ["cli_A", "cli_B"];
  for (const [index, appId] of ids.entries()) {
    const appRoot = appDataRoot(root,appId);
    const store = new StateStore({root:appRoot});
    await store.load(); await store.update(draft => { draft.seen.push("same-message"); }); await store.close();
    await writeAppSecret(appRoot,{appId,appSecret:["first", "second"][index]!});
  }
  for (const [index, appId] of ids.entries()) {
    const appRoot = appDataRoot(root,appId);
    const store = new StateStore({root:appRoot}); await store.load();
    assert.deepEqual(store.get().seen,["same-message"]);
    assert.equal((await readAppSecret(appRoot))?.appId,appId);
    assert.equal((await readAppSecret(appRoot))?.appSecret,["first", "second"][index]!);
    await store.close();
  }
});

test("M1-22 planned agents reserve ownership and compete through the shared coordinator", async t => {
  const root = await scratch(t);
  const { AgentOwnership } = await import("../../server/store/bot-catalog.ts");
  const { BotOperationsStore } = await import("../../server/store/bot-operations.ts");
  const catalog = new BotCatalogStore({root}); const legacy = new StateStore({root}); const operations = new BotOperationsStore({root});
  await Promise.all([catalog.load(), legacy.load(), operations.load()]); await catalog.update(addRoles);
  const owners = new AgentOwnership({catalog, legacy, operations} as never) as any;
  assert.equal(typeof owners.updateOperations, "function");
  const op = { id: "op", managerAppId: "cli_manager", managerOwnerOpenId: "owner", formMessageId: "form", phase: "starting", name: "n", description: "", profileId: "p", profileFingerprint: "f", cwd: "D:/work", plannedAgentId: "agent" };
  const outcomes = await Promise.allSettled([
    owners.assignRole("cli_a", target("agent")),
    owners.updateOperations((draft: any) => { draft.operations.op = op; }),
  ]);
  assert.equal(outcomes.filter(r => r.status === "fulfilled").length, 1);
  await Promise.all([catalog.close(), legacy.close(), operations.close()]);
});

test("M1-24 persisted reservation blocks another role and legacy binding after restart", async t => {
  const root = await scratch(t);
  const { AgentOwnership } = await import("../../server/store/bot-catalog.ts");
  const { BotOperationsStore } = await import("../../server/store/bot-operations.ts");
  const catalog = new BotCatalogStore({root}); const legacy = new StateStore({root}); const operations = new BotOperationsStore({root});
  await Promise.all([catalog.load(), legacy.load(), operations.load()]); await catalog.update(addRoles);
  const owners = new AgentOwnership({catalog, legacy, operations});
  await owners.updateOperations(d => { d.operations.op = { id: "op", managerAppId: "cli_manager", managerOwnerOpenId: "owner", formMessageId: "form", phase: "starting", name: "n", description: "", profileId: "p", profileFingerprint: "f", cwd: "D:/work", appId: "cli_a", plannedAgentId: "agent" }; });
  await owners.assignRole("cli_a", target("agent"));
  await Promise.all([catalog.close(), legacy.close(), operations.close()]);
  const c = new BotCatalogStore({root}); const s = new StateStore({root}); const o = new BotOperationsStore({root});
  await Promise.all([c.load(), s.load(), o.load()]);
  const next = new AgentOwnership({catalog: c, legacy: s, operations: o});
  await assert.rejects(next.assignRole("cli_b", target("agent")));
  await assert.rejects(next.updateLegacy(d => { d.bindings.push({chatId:"chat", agentId:"agent", ownerOpenId:"owner", boundAt:"time"}); }));
  await Promise.all([c.close(), s.close(), o.close()]);
});

test("M1-28 coordinator cannot silently omit the reservation store", async t => {
  const root = await scratch(t);
  const { AgentOwnership } = await import("../../server/store/bot-catalog.ts");
  const catalog = new BotCatalogStore({ root }); const legacy = new StateStore({ root });
  assert.throws(() => new AgentOwnership({ catalog, legacy } as never), /Operations store is required/);
  await Promise.all([catalog.close(), legacy.close()]);
});
