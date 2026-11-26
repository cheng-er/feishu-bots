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
    finish({ client_id: "cli_created", client_secret: "fixture-secret", user_info: { open_id: "creator" } });
    for (let i = 0; i < 100 && store.get().operations.id.phase !== "verifying_owner"; i++) await delay(10);
    assert.equal(store.get().operations.id.phase, "verifying_owner");
    assert.deepEqual(credential, { appId: "cli_created", appSecret: "fixture-secret" });
    for (let i = 0; i < 100 && !patched.length; i++) await delay(10);
    assert.equal(patched[0].id, "msg2");
  } finally { finish({ client_id: "cli_created", client_secret: "fixture-secret", user_info: { open_id: "creator" } }); await svc.stop(); await store.close(); await rm(root, { recursive: true, force: true }); }
});

test("B4-12 restart retries a failed withdrawal for a closed confirmation", async () => {
  const factory = (api as any).createSetupService;
  const root = await mkdtemp(join(tmpdir(), "b4-withdraw-")); const store = new BotOperationsStore({ root }); await store.load();
  await store.update(d => { d.operations.op = { id: "op", managerAppId: "cli_manager", managerOwnerOpenId: "owner", managerVerifiedAt: "2026-01-01T00:00:00Z", formMessageId: "form", formChatId: "private", confirmationMessageId: "confirm", confirmationClosedReason: "cancelled", phase: "needs_reconciliation", name: "Bot", description: "", profileId: "p", profileFingerprint: "fp", cwd: root }; });
  let attempts = 0;
  const svc = await factory({ appId: "cli_manager", locale: "en", store, identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt: "2026-01-01T00:00:00Z" }),
    config: async () => ({}), send: async () => ({ messageId: "unused", chatId: "private" }),
    update: async () => { attempts++; if (attempts === 1) throw new Error("temporary"); },
    secrets: () => ({}), registerApp: async () => { throw new Error("must not register"); }, sweepIntervalMs: 10 });
  try {
    for (let i = 0; i < 200 && attempts < 2; i++) await delay(10);
    assert.equal(attempts, 2);
    await delay(40); assert.equal(attempts, 2);
    assert.equal(store.get().operations.op.phase, "needs_reconciliation");
  } finally { await svc.stop(); await store.close(); await rm(root, { recursive: true, force: true }); }
});

test("B4-15 confirmation is withheld when the owner's verification generation changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "b4-identity-")); const store = new BotOperationsStore({ root }); await store.load();
  let verifiedAt = "2026-01-01T00:00:00Z", sent = 0; let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const svc = await (api as any).createSetupService({ appId: "cli_manager", locale: "en", store,
    identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt }),
    config: async () => ({ profiles: [{ id: "p", name: "P", config: { provider: "codex" } }], directories: { version: 1, directories: [{ key: "w", name: "W", path: root }] } }),
    send: async (_: string, card: any) => { sent++; return { messageId: `msg${sent}`, chatId: "private", card }; }, update: async () => {},
    secrets: () => ({ read: async () => null, write: async () => {} }),
    registerApp: async (options: any) => { await gate; await options.onQRCodeReady({ url: "https://example.test/confirm", expireIn: 60 }); throw new Error("pending"); }, randomId: () => "id" });
  try {
    await svc.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
    const action = { operatorOpenId: "owner", chatId: "private", messageId: "msg1", value: { action: "new_bot_submit", formId: "id" }, formValue: { role: "Bot", profile: "p", cwd: "w" } };
    assert.equal((await svc.action(action)).toast.type, "info");
    verifiedAt = "2026-01-02T00:00:00Z"; release();
    for (let i = 0; i < 100 && store.get().operations.id.phase !== "needs_reconciliation"; i++) await delay(10);
    await delay(50); assert.equal(sent, 1); assert.equal(store.get().operations.id.phase, "needs_reconciliation");
  } finally { release(); await svc.stop(); await store.close(); await rm(root, { recursive: true, force: true }); }
});
