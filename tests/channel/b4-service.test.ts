import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import * as api from "../../server/bots/manager-menu.ts";

test("B4-08 menu to SDK sends confirmation and stores returned credentials once", async () => {
  const factory = (api as any).createSetupService;
  assert.equal(typeof factory, "function");
  const root = await mkdtemp(join(tmpdir(), "b4-service-")); const store = new BotOperationsStore({ root }); await store.load();
  let finish!: (value: unknown) => void; let calls = 0; const sent: any[] = []; const patched: any[] = []; let credential: any;
  const sdkResult = new Promise(resolve => { finish = resolve; });
  const svc = await factory({ root, appId: "cli_manager", locale: "en", store,
    identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt: "2026-01-01T00:00:00Z" }),
    config: async () => ({ profiles: [{ id: "p", name: "P", config: { provider: "codex" } }], directories: { version: 1, directories: [{ key: "work", name: "W", path: root }] } }),
    send: async (_owner: string, card: any) => { sent.push(card); return { messageId: `msg${sent.length}`, chatId: "private" }; },
    update: async (id: string, card: any) => { patched.push({ id, card }); },
    secrets: () => ({ read: async () => null, write: async (value: any) => { credential = value; } }),
    registerApp: async (options: any) => { calls++; await options.onQRCodeReady({ url: "https://example.test/setup", expireIn: 60 }); return sdkResult; },
    randomId: () => "id" });
  try {
    await svc.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
    const formId = sent[0].body.elements[0].elements[3].behaviors[0].value.formId;
    const action = { operatorOpenId: "owner", chatId: "private", messageId: "msg1", value: { action: "new_bot_submit", formId }, formValue: { role: "Bot", profile: "p", cwd: "work" } };
    assert.equal((await svc.action(action)).toast.type, "info");
    for (let i = 0; i < 100 && store.get().operations.id?.confirmationMessageId !== "msg2"; i++) await delay(10);
    assert.equal(sent.length, 2); assert.equal(calls, 1); assert.equal(store.get().operations.id.confirmationMessageId, "msg2");
    finish({ client_id: "cli_created", client_secret: "fixture-secret" });
    for (let i = 0; i < 100 && store.get().operations.id.phase !== "verifying_owner"; i++) await delay(10);
    assert.equal(store.get().operations.id.phase, "verifying_owner");
    assert.deepEqual(credential, { appId: "cli_created", appSecret: "fixture-secret" });
    for (let i = 0; i < 100 && !patched.length; i++) await delay(10);
    assert.equal(patched[0].id, "msg2");
  } finally { finish({ client_id: "cli_created", client_secret: "fixture-secret" }); await svc.stop(); await store.close(); await rm(root, { recursive: true, force: true }); }
});
