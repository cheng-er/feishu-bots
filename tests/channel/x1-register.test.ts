import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { acceptProvision } from "../../server/bots/provision.ts";
import { ProvisionRegistration } from "../../server/channel/feishu/register-app.ts";
import { waitUntil } from "../helpers/wait.ts";

const input = { id: "op1", managerAppId: "cli_manager", managerOwnerOpenId: "owner", formMessageId: "form1", name: "Bot", description: "", provider: "codex", model: "model", cwd: "/work" };
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "x1-"));
  const store = new BotOperationsStore({ root }); await store.load(); await acceptProvision(store, input);
  return { store, close: async () => { await store.close(); await rm(root, { recursive: true, force: true }); } };
}
for (const reason of ["cancelled", "expired"] as const) {
  test(`X1 SDK failure after ${reason} releases the next creation`, async () => {
    const f = await fixture();
    try {
      let ready!: () => void, fail!: (error: Error) => void;
      const linked = new Promise<void>(resolve => { ready = resolve; });
      const svc = new ProvisionRegistration({ store: f.store, locale: "en", now: () => new Date("2026-01-01T00:00:00Z"),
        secrets: () => { throw new Error("credentials must not be accessed"); },
        cards: { send: async () => "confirm1", update: async () => {} },
        registerApp: async options => { await options.onQRCodeReady({ url: "https://example.test", expireIn: 60 }); ready(); return await new Promise((_resolve, reject) => { fail = reject; }); } });
      const running = svc.start("op1"); await linked;
      if (reason === "cancelled") await svc.cancel({ operationId: "op1", managerAppId: "cli_manager", ownerOpenId: "owner", messageId: "confirm1" });
      else await svc.expire("op1", new Date("2026-01-01T00:01:01Z"));
      fail(new Error("SDK stopped"));
      assert.equal((await running).phase, reason);
      assert.equal((await acceptProvision(f.store, { ...input, id: "op2", formMessageId: "form2" })).kind, "accepted");
    } finally { await f.close(); }
  });
}
for (const phase of ["complete", "cancelled", "expired"] as const) {
  test(`X1 terminal ${phase} does not block creation`, async () => {
    const f = await fixture();
    try {
      await f.store.update(draft => { draft.operations.op1.phase = phase; });
      assert.equal((await acceptProvision(f.store, { ...input, id: "op2", formMessageId: "form2" })).kind, "accepted");
    } finally { await f.close(); }
  });
}

test("X1 cancellation aborts the registration call and permits another creation", async () => {
  const f = await fixture();
  try {
    let ready!: () => void; const linked = new Promise<void>(resolve => { ready = resolve; });
    let observed: AbortSignal | undefined;
    const svc = new ProvisionRegistration({ store: f.store, locale: "en", secrets: () => { throw new Error("unexpected credentials"); },
      cards: { send: async () => "confirm1", update: async () => {} },
      registerApp: async options => {
        observed = options.signal;
        await options.onQRCodeReady({ url: "https://example.test", expireIn: 60 }); ready();
        return await new Promise((_resolve, reject) => { options.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }); });
      } });
    const running = svc.start("op1"); await linked;
    await svc.cancel({ operationId: "op1", managerAppId: "cli_manager", ownerOpenId: "owner", messageId: "confirm1" });
    assert.equal(observed?.aborted, true);
    assert.equal((await running).phase, "cancelled");
    assert.equal((await acceptProvision(f.store, { ...input, id: "op2", formMessageId: "form2" })).kind, "accepted");
  } finally { await f.close(); }
});

test("X1 credentials arriving with cancellation are preserved", async () => {
  const f = await fixture();
  try {
    let ready!: () => void, finish!: (value: { client_id: string; client_secret: string }) => void;
    const linked = new Promise<void>(resolve => { ready = resolve; });
    let saved: unknown;
    const svc = new ProvisionRegistration({ store: f.store, locale: "en",
      secrets: () => ({ read: async () => null, write: async value => { saved = value; } }),
      cards: { send: async () => "confirm1", update: async () => {} },
      registerApp: async options => { await options.onQRCodeReady({ url: "https://example.test", expireIn: 60 }); ready(); return await new Promise(resolve => { finish = resolve; }); } });
    const running = svc.start("op1"); await linked;
    await svc.cancel({ operationId: "op1", managerAppId: "cli_manager", ownerOpenId: "owner", messageId: "confirm1" });
    finish({ client_id: "cli_new", client_secret: "test-secret" });
    const result = await running;
    assert.equal(result.appId, "cli_new");
    assert.deepEqual(saved, { appId: "cli_new", appSecret: "test-secret" });
  } finally { await f.close(); }
});

test("X1 SDK adapter combines lifecycle and operation abort signals", async () => {
  const { createRegistrationAdapter } = await import("../../server/bots/manager-menu.ts");
  for (const abort of ["lifecycle", "operation"] as const) {
    const lifecycle = new AbortController(), operation = new AbortController();
    let forwarded: AbortSignal | undefined;
    const adapter = createRegistrationAdapter({ registerApp: async options => { forwarded = options.signal; return { client_id: "cli_new", client_secret: "test-secret" } as any; } } as any, lifecycle.signal);
    await adapter({ source: "test", createOnly: true, appPreset: { name: "Bot", desc: "" }, signal: operation.signal, onQRCodeReady: async () => {} });
    assert.equal(forwarded?.aborted, false);
    (abort === "lifecycle" ? lifecycle : operation).abort();
    assert.equal(forwarded?.aborted, true);
  }
});

test("X1 expired unknown registration is recovered without blocking; uncertain credentials stay blocked", async () => {
  for (const code of ["REGISTRATION_UNKNOWN", "CREDENTIAL_SAVE_UNKNOWN"] as const) {
    const f = await fixture();
    try {
      await f.store.update(draft => { const op = draft.operations.op1; op.phase = "needs_reconciliation"; op.errorCode = code; op.expiresAt = "2026-01-01T00:00:00.000Z"; if (code === "CREDENTIAL_SAVE_UNKNOWN") op.appId = "cli_new"; });
      const diagnostics: unknown[] = []; const prior = console.warn; console.warn = (...args) => diagnostics.push(args);
      try {
        const { createSetupService } = await import("../../server/bots/manager-menu.ts");
        const service = await createSetupService({ appId: "cli_manager", locale: "en", store: f.store, identity: () => null,
          config: async () => ({ directories: {} }), send: async () => ({ messageId: "m", chatId: "c" }), update: async () => {},
          secrets: () => { throw new Error("unexpected credentials"); }, registerApp: async () => { throw new Error("unexpected registration"); } });
        try {
          assert.equal(f.store.get().operations.op1.phase, code === "REGISTRATION_UNKNOWN" ? "expired" : "needs_reconciliation");
          assert.equal((await acceptProvision(f.store, { ...input, id: "op2", formMessageId: "form2" })).kind, code === "REGISTRATION_UNKNOWN" ? "accepted" : "busy");
          if (code === "REGISTRATION_UNKNOWN") assert.match(JSON.stringify(diagnostics), /expired/i);
        } finally { await service.stop(); }
      } finally { console.warn = prior; }
    } finally { await f.close(); }
  }
});

test("X1 busy wizard reports reason and remaining confirmation time in both languages", async () => {
  const { createManagerMenu } = await import("../../server/bots/manager-menu.ts");
  for (const locale of ["zh-CN", "en"] as const) {
    const f = await fixture(); const root = f.store.getRoot();
    const now = Date.parse("2026-01-01T00:00:00Z");
    await f.store.update(d => { d.operations.op1.phase = "awaiting_confirmation"; d.operations.op1.expiresAt = "2026-01-01T00:01:00.000Z"; d.operations.op1.managerOwnerOpenId = "other-owner"; });
    const sent: object[] = []; let finished!: () => void; const feedback = new Promise<void>(resolve => { finished = resolve; });
    let id = 0;
    const wizard = createManagerMenu({ appId: "cli_manager", locale, store: f.store, now: () => now,
      identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt: "time" }),
      config: async () => ({ directories: { version: 1, directories: [{ key: "w", name: "Work", path: root }], autoCreateRoot: root } }),
      catalog: async () => [{ provider: "codex", label: "Codex", enabled: true, status: "ready", modes: [], models: [{ id: "m", label: "Model", isDefault: true, thinkingOptions: [] }] }],
      send: async (_owner, card) => { sent.push(card); if (sent.length > 1) finished(); return { messageId: "msg", chatId: "private" }; },
      start: async () => { throw new Error("unexpected start"); }, cancel: async () => {}, randomId: () => `id${++id}` });
    try {
      await wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
      const action = (revision: number, formValue: object) => ({ operatorOpenId: "owner", chatId: "private", messageId: "msg", value: { action: "new_bot_submit", formId: "id1", revision, direction: "next" }, formValue });
      await wizard.action(action(0, { role: "Bot", directoryKey: "w", providerModel: JSON.stringify(["codex", "m"]) }));
      await wizard.action(action(1, {}));
      await Promise.race([feedback, new Promise((_resolve, reject) => setTimeout(() => reject(new Error("no feedback")), 20_000))]);
      await waitUntil(() => !f.store.get().wizardForms?.id1?.pending, "X1 busy wizard form pending cleared");
      const card = JSON.stringify(sent.at(-1));
      assert.match(card, locale === "zh-CN" ? /上一个机器人还没建完/ : /previous bot isn’t finished/i);
      assert.match(card, locale === "zh-CN" ? /还剩 1 分钟有效/ : /expires in 1 min/);
      assert.doesNotMatch(card, locale === "zh-CN" ? /刚刚有变化/ : /just changed/i);
    } finally { await wizard.stop(); await f.close(); }
  }
});

test("Y1 M7a ProvisionRegistration.recover keeps expired CREDENTIAL_SAVE_UNKNOWN in needs_reconciliation", async () => {
  const f = await fixture();
  try {
    await f.store.update(draft => {
      const op = draft.operations.op1;
      op.phase = "needs_reconciliation";
      op.errorCode = "CREDENTIAL_SAVE_UNKNOWN";
      op.appId = "cli_new";
      op.expiresAt = "2026-01-01T00:00:00.000Z";
    });
    const svc = new ProvisionRegistration({
      store: f.store, locale: "en", now: () => new Date("2026-01-01T00:05:00.000Z"),
      secrets: () => { throw new Error("unexpected credentials"); },
      cards: { send: async () => "confirm1", update: async () => {} },
      registerApp: async () => { throw new Error("unexpected registration"); },
    });
    const recovered = await svc.recover("op1");
    assert.equal(recovered.phase, "needs_reconciliation");
    assert.equal(recovered.errorCode, "CREDENTIAL_SAVE_UNKNOWN");
    assert.equal(recovered.confirmationClosedReason, undefined);
    assert.equal(f.store.get().operations.op1.phase, "needs_reconciliation");
    assert.equal((await acceptProvision(f.store, { ...input, id: "op2", formMessageId: "form2" })).kind, "busy");
  } finally { await f.close(); }
});

test("Y1 M11 setup acceptance catch branch reports m3FailedBody rather than invalid selection or busy text", async () => {
  const { createManagerMenu } = await import("../../server/bots/manager-menu.ts");
  for (const locale of ["zh-CN", "en"] as const) {
    const f = await fixture(); const root = f.store.getRoot();
    const now = Date.parse("2026-01-01T00:00:00Z");
    await f.store.update(d => { delete d.operations.op1; });
    const sent: object[] = []; let finished!: () => void; const feedback = new Promise<void>(resolve => { finished = resolve; });
    let id = 0;
    const wizard = createManagerMenu({
      appId: "cli_manager", locale, store: f.store, now: () => now,
      identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt: "time" }),
      config: async () => ({ directories: { version: 1, directories: [{ key: "w", name: "Work", path: root }], autoCreateRoot: root } }),
      catalog: async () => [{ provider: "codex", label: "Codex", enabled: true, status: "ready", modes: [], models: [{ id: "m", label: "Model", isDefault: true, thinkingOptions: [] }] }],
      send: async (_owner, card) => { sent.push(card); if (sent.length > 1) finished(); return { messageId: "msg", chatId: "private" }; },
      start: async () => { throw new Error("unexpected start failure"); },
      cancel: async () => {},
      randomId: () => `id${++id}`,
    });
    try {
      await wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
      const action = (revision: number, formValue: object) => ({ operatorOpenId: "owner", chatId: "private", messageId: "msg", value: { action: "new_bot_submit", formId: "id1", revision, direction: "next" }, formValue });
      await wizard.action(action(0, { role: "Bot", directoryKey: "w", providerModel: JSON.stringify(["codex", "m"]) }));
      await wizard.action(action(1, {}));
      await Promise.race([feedback, new Promise((_resolve, reject) => setTimeout(() => reject(new Error("no feedback")), 20_000))]);
      await waitUntil(() => !f.store.get().wizardForms?.id1?.pending, "X1 busy wizard form pending cleared");
      const card = JSON.stringify(sent.at(-1));
      assert.match(card, locale === "zh-CN" ? /这次没有建成/ : /The bot wasn’t created/i);
      assert.doesNotMatch(card, locale === "zh-CN" ? /上一个机器人还没建完/ : /previous bot isn’t finished/i);
      assert.doesNotMatch(card, locale === "zh-CN" ? /刚刚有变化/ : /just changed/i);
    } finally { await wizard.stop(); await f.close(); }
  }
});

test("X1 unknown registration that expires after restart is released by the sweep", async () => {
  const f = await fixture();
  try {
    await f.store.update(d => { const op = d.operations.op1; op.phase = "needs_reconciliation"; op.errorCode = "REGISTRATION_UNKNOWN"; op.expiresAt = new Date(Date.now() + 60_000).toISOString(); });
    const { createSetupService } = await import("../../server/bots/manager-menu.ts");
    const svc = await createSetupService({ appId: "cli_manager", locale: "en", store: f.store, identity: () => null, sweepIntervalMs: 20,
      config: async () => ({ directories: {} }), send: async () => ({ messageId: "m", chatId: "c" }), update: async () => {},
      secrets: () => { throw new Error("unexpected"); }, registerApp: async () => { throw new Error("unexpected"); } });
    try {
      assert.equal(f.store.get().operations.op1.phase, "needs_reconciliation");
      await f.store.update(d => { d.operations.op1.expiresAt = new Date(Date.now() - 1000).toISOString(); });
      await waitUntil(() => f.store.get().operations.op1.phase === "expired", "X1 expired unknown registration released by sweep");
      assert.equal(f.store.get().operations.op1.phase, "expired");
    } finally { await svc.stop(); }
  } finally { await f.close(); }
});
