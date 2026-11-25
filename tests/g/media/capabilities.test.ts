import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createMediaCapabilities } from "../../../server/media/capabilities.ts";
import { appId, declaration, installDeclaration } from "./media-support.ts";

const binding = { agentId: "agent-question", chatId: "chat-question", boundAt: "2026-01-01T00:00:00.000Z", ownerOpenId: "owner" };

async function root(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "feishu-g1-caps-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return join(home, "plugin-data", "feishu-bots");
}

test("G1-08c media capabilities are off without the declaration and reject other apps or bindings", async t => {
  const base = await root(t);
  const missing = createMediaCapabilities(base);
  await missing.load();
  assert.deepEqual(missing.snapshot(), { status: "disabled" });
  assert.equal(missing.approve(binding, appId, "receive_media"), null);

  await installDeclaration(base, declaration(binding.agentId, binding.chatId, binding.boundAt));
  const loaded = createMediaCapabilities(base);
  await loaded.load();
  assert.equal(loaded.snapshot().status, "loaded");
  assert.notEqual(loaded.approve(binding, appId, "receive_media"), null);
  assert.notEqual(loaded.approve(binding, appId, "send_file"), null);
  assert.equal(loaded.approve(binding, "cli_00000000000000b2", "receive_media"), null);
  assert.equal(loaded.approve({ ...binding, boundAt: "2026-02-01T00:00:00.000Z" }, appId, "receive_media"), null);
  // The declaration pins agent, chat and generation; owner changes are caught
  // by the job snapshot and the tool's binding recheck.
  assert.notEqual(loaded.approve({ ...binding, ownerOpenId: "other" }, appId, "receive_media"), null);
  assert.equal(loaded.approve({ ...binding, agentId: "agent-other" }, appId, "receive_media"), null);
});

test("G1-08d a declaration without the grant or a malformed file disables only media", async t => {
  const base = await root(t);
  const fixed = declaration(binding.agentId, binding.chatId, binding.boundAt);
  await installDeclaration(base, { ...fixed, capabilities: [{ bindingId: "question", capability: "notify" }] });
  const ungranted = createMediaCapabilities(base);
  await ungranted.load();
  assert.equal(ungranted.snapshot().status, "loaded");
  assert.equal(ungranted.approve(binding, appId, "receive_media"), null);

  await writeFile(join(base, "extensions", "capabilities.v1.json"), "{broken", "utf8");
  const warn = t.mock.method(console, "warn", () => {});
  const invalid = createMediaCapabilities(base);
  await invalid.load();
  assert.deepEqual(invalid.snapshot(), {
    status: "invalid", diagnostic: { operation: "load-capabilities", code: "G_CONFIG_INVALID" },
  });
  assert.equal(invalid.approve(binding, appId, "send_file"), null);
  assert.deepEqual(warn.mock.calls.at(-1)?.arguments, ["[feishu-bots]", "G_CONFIG_INVALID", { operation: "load-capabilities" }]);
});

test("G1-08e a declaration one byte over 64 KiB is rejected", async t => {
  const base = await root(t);
  await mkdir(join(base, "extensions"), { recursive: true });
  const json = JSON.stringify(declaration(binding.agentId, binding.chatId, binding.boundAt));
  const oversized = json + " ".repeat(65536 - Buffer.byteLength(json) + 1);
  await writeFile(join(base, "extensions", "capabilities.v1.json"), oversized, "utf8");
  t.mock.method(console, "warn", () => {});
  const caps = createMediaCapabilities(base);
  await caps.load();
  assert.equal(caps.snapshot().status, "invalid");
});
