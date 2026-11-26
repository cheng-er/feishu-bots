import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { emptyState } from "../../shared/state.ts";

async function modules() {
  try { return await import("../../server/store/bot-catalog.ts"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND") return {} as typeof import("../../server/store/bot-catalog.ts");
    throw error;
  }
}
async function scratch(t: import("node:test").TestContext) {
  const root = await mkdtemp(join(tmpdir(), "m1-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
test("M1-01 v1 原地识别并重启不重复登记", async t => {
  const root = await scratch(t);
  const original = JSON.stringify({ ...emptyState(), seen: ["message-old"] });
  await writeFile(join(root, "state.json"), original);
  const { BotCatalogStore } = await modules();
  assert.equal(typeof BotCatalogStore, "function");
  const first = new BotCatalogStore({ root });
  await first.load();
  assert.deepEqual(first.get(), { version: 2, legacy: { layout: "root" }, apps: {} });
  await first.close();
  const second = new BotCatalogStore({ root });
  await second.load();
  assert.deepEqual(second.get(), { version: 2, legacy: { layout: "root" }, apps: {} });
  assert.equal(await readFile(join(root, "state.json"), "utf8"), original);
  await second.close();
});
test("M1-02 应用目录隔离，路径别名和损坏索引拒绝且保留", async t => {
  const root = await scratch(t);
  const { BotCatalogStore, appDataRoot } = await modules();
  assert.equal(typeof BotCatalogStore, "function");
  assert.notEqual(appDataRoot(root, "cli_ABC"), appDataRoot(root, "cli_DEF"));
  assert.throws(() => appDataRoot(root, "../other"));
  const store = new BotCatalogStore({ root });
  await store.load();
  const role = (appId: string) => ({ appId, name: "n", description: "d", origin: "import" as const, managedBy: { appId: "cli_manager", openId: "owner" }, enabled: false, target: null });
  await store.update(d => { d.apps.cli_ABC = role("cli_ABC"); });
  await assert.rejects(store.update(d => { d.apps.cli_abc = role("cli_abc"); }));
  await store.close();
  await writeFile(join(root, "bots.v2.json"), "broken");
  const broken = new BotCatalogStore({ root });
  await assert.rejects(broken.load());
  assert.equal(await readFile(join(root, "bots.v2.json"), "utf8"), "broken");
});
test("M1-03 关闭后延迟写入被拒且原索引可重载", async t => {
  const root = await scratch(t);
  const { BotCatalogStore } = await modules();
  assert.equal(typeof BotCatalogStore, "function");
  const store = new BotCatalogStore({ root });
  await store.load();
  await store.update(d => { d.legacy = { layout: "root" }; });
  await store.close();
  await assert.rejects(store.update(d => { d.legacy = null; }));
  const next = new BotCatalogStore({ root });
  await next.load();
  assert.deepEqual(next.get().legacy, { layout: "root" });
  await next.close();
});

test("M1-04 损坏的旧状态保留，不发布空目录", async t => {
  const root = await scratch(t);
  const path = join(root, "state.json");
  await writeFile(path, "invalid legacy");
  const { BotCatalogStore } = await modules();
  const store = new BotCatalogStore({ root });
  await assert.rejects(store.load());
  await assert.rejects(readFile(join(root, "bots.v2.json")));
  assert.equal(await readFile(path, "utf8"), "invalid legacy");
  await store.close();
});
test("M1-05 仅有旧凭据时保留兼容入口", async t => {
  const root = await scratch(t);
  await mkdir(join(root, "secrets"));
  await writeFile(join(root, "secrets", "app.json"), "opaque legacy credential");
  const { BotCatalogStore } = await modules();
  const store = new BotCatalogStore({ root });
  await store.load();
  assert.deepEqual(store.get().legacy, { layout: "root" });
  await store.close();
});
