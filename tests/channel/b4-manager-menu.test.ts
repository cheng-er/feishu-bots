import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";

const api = await import("../../server/bots/manager-menu.ts").catch(() => ({})) as Record<string, any>;

test("B4-01 authenticated menu and form accept once while registration blocks", async () => {
  assert.equal(typeof api.createManagerMenu, "function");
  const root = await mkdtemp(join(tmpdir(), "b4-menu-"));
  const store = new BotOperationsStore({ root }); await store.load();
  try {
    const profiles = [{ id: "p", name: "Profile", config: { provider: "codex", model: "model" } }];
    const directories = { version: 1, directories: [{ key: "work", name: "Work", path: root }] };
    let form: any; let calls = 0; let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const menu = api.createManagerMenu({ appId: "cli_manager", locale: "en", store,
      identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt: "2026-01-01T00:00:00Z" }),
      config: async () => ({ profiles, directories }),
      send: async (_owner: string, card: any) => { form = card; return { messageId: "msg", chatId: "private" }; },
      privateChat: async (chat: string, owner: string) => chat === "private" && owner === "owner",
      start: async () => { calls++; await pending; }, randomId: () => "id" });
    await menu.menu({ eventKey: "new_bot", operatorOpenId: "other" });
    assert.equal(form, undefined);
    await menu.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
    const formId = form.body.elements[0].elements[3].behaviors[0].value.formId;
    const action = { operatorOpenId: "owner", chatId: "private", messageId: "msg", value: { action: "new_bot_submit", formId }, formValue: { role: "Bot", profile: "p", cwd: "work" } };
    assert.equal((await menu.action({ ...action, chatId: "group" })).toast.type, "error");
    assert.equal((await menu.action({ ...action, operatorOpenId: "other" })).toast.type, "error");
    assert.equal((await menu.action({ ...action, messageId: "old" })).toast.type, "error");
    assert.equal((await menu.action({ ...action, formValue: { ...action.formValue, cwd: "/forged" } })).toast.type, "error");
    assert.equal(Object.keys(store.get().operations).length, 0);
    const [one, two] = await Promise.all([menu.action(action), menu.action(action)]);
    assert.equal(one.toast.type, "info"); assert.equal(two.toast.type, "info");
    assert.equal(calls, 1); assert.equal(Object.keys(store.get().operations).length, 1);
    finish();
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

test("B4-05 accepted operation records private chat for authenticated replay", async () => {
  assert.equal(typeof api.createManagerMenu, "function");
  const root = await mkdtemp(join(tmpdir(), "b4-replay-"));
  const store = new BotOperationsStore({ root }); await store.load();
  try {
    let sent: any;
    const ports = { appId: "cli_manager", locale: "en", store,
      identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt: "2026-01-01T00:00:00Z" }),
      config: async () => ({ profiles: [{ id: "p", name: "P", config: { provider: "codex" } }], directories: { version: 1, directories: [{ key: "work", name: "W", path: root }] } }),
      send: async (_owner: string, card: any) => { sent = card; return { messageId: "msg", chatId: "private" }; },
      privateChat: async (chat: string) => chat === "private", start: async () => {}, randomId: () => "id" };
    const menu = api.createManagerMenu(ports);
    await menu.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
    const formId = sent.body.elements[0].elements[3].behaviors[0].value.formId;
    const action = { operatorOpenId: "owner", chatId: "private", messageId: "msg", value: { action: "new_bot_submit", formId }, formValue: { role: "Bot", profile: "p", cwd: "work" } };
    assert.equal((await menu.action(action)).toast.type, "info");
    assert.equal(store.get().operations.id.formChatId, "private");
    assert.equal(store.get().operations.id.directoryKey, "work");
    const restarted = api.createManagerMenu(ports);
    assert.equal((await restarted.action(action)).toast.type, "info");
    assert.equal((await restarted.action({ ...action, chatId: "group" })).toast.type, "error");
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

test("B4-07 cancel checks private chat, manager identity and original confirmation message", async () => {
  assert.equal(typeof api.createManagerMenu, "function");
  const root = await mkdtemp(join(tmpdir(), "b4-cancel-")); const store = new BotOperationsStore({ root }); await store.load();
  try {
    await store.update(d => { d.operations.op = { id: "op", managerAppId: "cli_manager", managerOwnerOpenId: "owner", managerVerifiedAt: "2026-01-01T00:00:00Z", formMessageId: "form", formChatId: "private", confirmationMessageId: "confirm", phase: "awaiting_confirmation", name: "Bot", description: "", profileId: "p", profileFingerprint: "fp", cwd: root }; });
    let calls = 0;
    const menu = api.createManagerMenu({ appId: "cli_manager", locale: "en", store, identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt: "2026-01-01T00:00:00Z" }),
      config: async () => ({}), send: async () => ({ messageId: "unused", chatId: "private" }), start: async () => {},
      cancel: async () => { calls++; } });
    const action = { operatorOpenId: "owner", chatId: "private", messageId: "confirm", value: { action: "new_bot_cancel", operationId: "op" } };
    assert.equal((await menu.action({ ...action, chatId: "group" })).toast.type, "error");
    assert.equal((await menu.action({ ...action, messageId: "wrong" })).toast.type, "error");
    assert.equal((await menu.action({ ...action, operatorOpenId: "other" })).toast.type, "error");
    assert.equal(calls, 0);
    assert.equal((await menu.action(action)).toast.type, "info"); assert.equal(calls, 1);
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

test("B4-10 old form cannot be submitted after owner identity generation changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "b4-generation-")); const store = new BotOperationsStore({ root }); await store.load();
  try {
    let verifiedAt = "2026-01-01T00:00:00Z", sent: any, calls = 0;
    const menu = api.createManagerMenu({ appId: "cli_manager", locale: "en", store,
      identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt }),
      config: async () => ({ profiles: [{ id: "p", name: "P", config: { provider: "codex" } }], directories: { version: 1, directories: [{ key: "w", name: "W", path: root }] } }),
      send: async (_: string, card: any) => { sent = card; return { messageId: "form", chatId: "private" }; },
      start: async () => { calls++; }, cancel: async () => {}, randomId: () => "id" });
    await menu.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
    const formId = sent.body.elements[0].elements[3].behaviors[0].value.formId;
    verifiedAt = "2026-01-02T00:00:00Z";
    const result = await menu.action({ operatorOpenId: "owner", chatId: "private", messageId: "form", value: { action: "new_bot_submit", formId }, formValue: { role: "Bot", profile: "p", cwd: "w" } });
    assert.equal(result.toast.type, "error"); assert.equal(calls, 0); assert.equal(Object.keys(store.get().operations).length, 0);
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

test("B4-14 missing setup options send an explicit failure card to the verified owner", async () => {
  const root = await mkdtemp(join(tmpdir(), "b4-config-")); const store = new BotOperationsStore({ root }); await store.load();
  try {
    const sent: any[] = [];
    const menu = api.createManagerMenu({ appId: "cli_manager", locale: "en", store,
      identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt: "2026-01-01T00:00:00Z" }),
      config: async () => { throw new Error("missing config"); },
      send: async (_: string, card: any) => { sent.push(card); return { messageId: "msg", chatId: "private" }; },
      start: async () => {}, cancel: async () => {} });
    await assert.doesNotReject(menu.menu({ eventKey: "new_bot", operatorOpenId: "owner" }));
    assert.match(JSON.stringify(sent), /Creation needs attention/); assert.equal(Object.keys(store.get().operations).length, 0);
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});
