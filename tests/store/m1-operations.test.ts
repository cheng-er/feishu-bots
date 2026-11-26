import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

async function scratch(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "m1-operations-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function moduleUnderTest() {
  try { return await import("../../server/store/bot-operations.ts"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND") return {} as typeof import("../../server/store/bot-operations.ts");
    throw error;
  }
}
function operation(id: string) {
  return { id, managerAppId: "cli_manager", managerOwnerOpenId: "owner", formMessageId: "form", phase: "starting" as const,
    name: "test", description: "description", profileId: "profile", profileFingerprint: "fingerprint", cwd: "D:/test" };
}
test("M1-06 操作记录并发写入与重启恢复", async t => {
  const root = await scratch(t);
  const { BotOperationsStore } = await moduleUnderTest();
  assert.equal(typeof BotOperationsStore, "function");
  const store = new BotOperationsStore({ root });
  await store.load();
  await Promise.all(Array.from({length: 8}, (_, i) => store.update(d => { d.operations["op" + i] = operation("op" + i); })));
  await store.close();
  const reloaded = new BotOperationsStore({ root });
  await reloaded.load();
  assert.equal(Object.keys(reloaded.get().operations).length, 8);
  assert.equal(reloaded.get().operations.op0?.phase, "starting");
  await reloaded.close();
});
test("M1-07 操作记录严格校验，坏数据保留且不被覆盖", async t => {
  const root = await scratch(t);
  const { BotOperationsStore } = await moduleUnderTest();
  assert.equal(typeof BotOperationsStore, "function");
  const store = new BotOperationsStore({ root });
  await store.load();
  await assert.rejects(store.update(d => { d.operations.bad = { ...operation("different"), appSecret: "forbidden" } as never; }));
  await store.close();
  const path = join(root, "bot-operations.v1.json");
  await writeFile(path, "corrupt marker");
  const reload = new BotOperationsStore({ root });
  await assert.rejects(reload.load());
  await assert.rejects(reload.update(() => {}));
  assert.equal(await readFile(path, "utf8"), "corrupt marker");
  await reload.close();
});
test("M1-08 操作记录卸载后拒绝写入且保留最近状态", async t => {
  const root = await scratch(t);
  const { BotOperationsStore } = await moduleUnderTest();
  assert.equal(typeof BotOperationsStore, "function");
  const store = new BotOperationsStore({ root });
  await store.load();
  await store.update(d => { d.operations.op = operation("op"); });
  await store.close();
  await assert.rejects(store.update(d => { delete d.operations.op; }));
  const reload = new BotOperationsStore({ root });
  await reload.load();
  assert.equal(reload.get().operations.op?.id, "op");
  await reload.close();
});

test("M1-13 操作记录发布失败时内存不前进", async t => {
  const root = await scratch(t);
  const { BotOperationsStore } = await moduleUnderTest();
  const store = new BotOperationsStore({ root });
  await store.load();
  await mkdir(join(root, "bot-operations.v1.json"));
  await assert.rejects(store.update(d => { d.operations.op = operation("op"); }));
  assert.deepEqual(store.get().operations, {});
  await store.close();
});
