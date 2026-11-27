import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { acceptProvision } from "../../server/bots/provision.ts";
import { ProvisionRegistration } from "../../server/channel/feishu/register-app.ts";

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
