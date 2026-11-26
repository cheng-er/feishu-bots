import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { acceptProvision } from "../../server/bots/provision.ts";

test("B4-11 a duplicate cannot cross the stored chat or identity generation", async () => {
  const root = await mkdtemp(join(tmpdir(), "b4-accept-")); const store = new BotOperationsStore({ root }); await store.load();
  const input = { id: "op1", managerAppId: "cli_manager", managerOwnerOpenId: "owner", managerVerifiedAt: "2026-01-01T00:00:00Z", formMessageId: "msg", formChatId: "private", name: "Bot", description: "", profileId: "p", profileFingerprint: "fp", cwd: root };
  try {
    await acceptProvision(store, input);
    await assert.rejects(acceptProvision(store, { ...input, id: "op2", formChatId: "group" }));
    await assert.rejects(acceptProvision(store, { ...input, id: "op3", managerVerifiedAt: "2026-01-02T00:00:00Z" }));
    assert.equal(Object.keys(store.get().operations).length, 1);
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});
