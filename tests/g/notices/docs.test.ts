import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../../../", import.meta.url);

test("G6-08a the implementation document explains both producers, inbox delivery, eviction and the trust boundary", async () => {
  const doc = await readFile(new URL("docs/g-events.md", root), "utf8");
  for (const term of [
    "feishu_bots_notify", "requestId", "8 KiB", "events/", "64 KiB", "producerId", "eventId",
    "expiresAt", "destinationAlias", "capabilities.v1.json", "200 条待发通知", "最旧的 `pending`",
    "`sending` 项不参与淘汰", "同一事件只结算一次", "notices.json", "SEND_UNCERTAIN",
    "文件系统权限", "任何能写该目录的本机进程都可以投递声明允许的事件", "无法证明具体进程身份",
    "G4", "G5", "GEventConsumer", "M 阶段实测", "停机", "重连",
  ]) {
    assert.ok(doc.includes(term), term);
  }
});

test("G6-08b the README points at the notice document and the old watch path stays out of scope", async () => {
  const readme = await readFile(new URL("README.md", root), "utf8");
  assert.ok(readme.includes("docs/g-events.md"));
  assert.ok(readme.includes("feishu_bots_notify"));
  assert.ok(readme.includes("守望"));
  const doc = await readFile(new URL("docs/g-events.md", root), "utf8");
  for (const term of ["真实飞书群", "本机合成协调事件", "停止并重启插件", "断网", "换绑、解绑、换 App"]) {
    assert.ok(doc.includes(term), term);
  }
});
