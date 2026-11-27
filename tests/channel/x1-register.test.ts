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
