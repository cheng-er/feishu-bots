import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as setupCards from "../../server/bots/setup-cards.ts";
import { acceptProvision } from "../../server/bots/provision.ts";
import { FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { ProvisionRegistration } from "../../server/channel/feishu/register-app.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { FakeLark, wireCardAction } from "../fakes/fake-lark.ts";

const cardsApi = setupCards as Record<string, any>;
const credentials = { appId: "cli_0000000000000001", appSecret: "test" };

function hasInteractiveAction(card: unknown): boolean {
  const json = JSON.stringify(card);
  return json.includes('"behaviors"') || json.includes('"open_url"') || json.includes('"button"');
}

test("Z1-01 confirmation, result, and withdrawn cards share schema 2.0 update_multi structure with bilingual labels", () => {
  assert.equal(typeof cardsApi.setupWithdrawnCard, "function");

  for (const locale of ["zh-CN", "en"] as const) {
    const confirm = setupCards.setupConfirmationCard({
      locale,
      operationId: "op-1",
      url: "https://example.test/confirm",
      expiresInSeconds: 3600,
    }) as Record<string, any>;
    assert.equal(confirm.schema, "2.0");
    assert.equal(confirm.config?.update_multi, true);
    assert.ok(confirm.header?.title?.content);

    const created = setupCards.setupResultCard({ locale, state: "created" }) as Record<string, any>;
    assert.equal(created.schema, "2.0");
    assert.equal(created.config?.update_multi, true);

    const cancelled = cardsApi.setupWithdrawnCard({ locale, reason: "cancelled" });
    const expired = cardsApi.setupWithdrawnCard({ locale, reason: "expired" });
    for (const [reason, card] of [["cancelled", cancelled], ["expired", expired]] as const) {
      assert.equal(card.schema, "2.0");
      assert.equal(card.config?.update_multi, true);
      assert.equal(card.header?.title?.tag, "plain_text");
      assert.equal(card.header?.template, "grey");
      assert.equal(hasInteractiveAction(card), false, `${locale} ${reason} must not retain buttons or behaviors`);
    }

    if (locale === "zh-CN") {
      assert.equal(cancelled.header.title.content, "已取消");
      assert.match(JSON.stringify(cancelled.body), /确认入口已关闭/);
      assert.equal(expired.header.title.content, "已过期");
      assert.match(JSON.stringify(expired.body), /确认入口已关闭/);
    } else {
      assert.equal(cancelled.header.title.content, "Cancelled");
      assert.match(JSON.stringify(cancelled.body), /Confirmation closed/);
      assert.equal(expired.header.title.content, "Expired");
      assert.match(JSON.stringify(expired.body), /Confirmation closed/);
    }
  }
});

for (const locale of ["zh-CN", "en"] as const) {
  for (const reason of ["cancelled", "expired"] as const) {
    test(`Z1-02 ${reason} withdraws original confirmation card with matching ${locale} status and update_multi`, async () => {
      const root = await mkdtemp(join(tmpdir(), "z1-reg-"));
      const store = new BotOperationsStore({ root });
      await store.load();
      await acceptProvision(store, {
        id: "op1",
        managerAppId: "cli_manager",
        managerOwnerOpenId: "owner",
        formMessageId: "form1",
        name: "Bot",
        description: "",
        provider: "codex",
        model: "model",
        cwd: "/work",
      });
      const updated: { id: string; card: any }[] = [];
      let ready!: () => void;
      const linked = new Promise<void>(resolve => { ready = resolve; });
      const svc = new ProvisionRegistration({
        store,
        locale,
        now: () => new Date("2026-01-01T00:00:00Z"),
        secrets: () => ({ read: async () => null, write: async () => {} }),
        cards: {
          send: async () => "confirm1",
          update: async (id, card) => { updated.push({ id, card }); },
        },
        registerApp: async opts => {
          await opts.onQRCodeReady({ url: "https://example.test/confirm", expireIn: 60 });
          ready();
          return await new Promise((_, reject) => {
            opts.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        },
      });
      try {
        const running = svc.start("op1");
        await linked;
        if (reason === "cancelled") {
          await svc.cancel({ operationId: "op1", managerAppId: "cli_manager", ownerOpenId: "owner", messageId: "confirm1" });
        } else {
          await svc.expire("op1", new Date("2026-01-01T00:02:00Z"));
        }
        await running;
        // Wait briefly for deferred cancel withdrawal microtask if scheduled after cancel return.
        for (let i = 0; i < 20 && updated.length === 0; i++) await new Promise(r => setTimeout(r, 10));
        assert.equal(updated.length, 1);
        const card = updated[0].card;
        assert.equal(card.schema, "2.0");
        assert.equal(card.config?.update_multi, true);
        assert.ok(card.header?.title?.content);
        assert.equal(hasInteractiveAction(card), false);
        const expected = locale === "zh-CN"
          ? (reason === "cancelled" ? /已取消/ : /已过期/)
          : (reason === "cancelled" ? /Cancelled/ : /Expired/);
        assert.match(card.header.title.content, expected);
      } finally {
        await store.close();
        await rm(root, { recursive: true, force: true });
      }
    });
  }
}

test("Z1-03 FeishuChannel card.action.trigger toast response does not revert cancelled confirmation card patch", async t => {
  const root = await mkdtemp(join(tmpdir(), "z1-ch-"));
  const store = new BotOperationsStore({ root });
  await store.load();
  await acceptProvision(store, {
    id: "op1",
    managerAppId: credentials.appId,
    managerOwnerOpenId: "owner",
    formMessageId: "form1",
    formChatId: "chat-1",
    name: "Bot",
    description: "",
    provider: "codex",
    model: "model",
    cwd: "/work",
  });

  const fake = new FakeLark();
  const visibleCards = new Map<string, any>();
  const snapshotsBeforeCallback = new Map<string, any>();
  let inFlightMessageId: string | null = null;
  let patchSettledDuringCallback = false;

  const baseCreateClient = fake.deps.createClient;
  const channel = new FeishuChannel(credentials, {
    ...fake.deps,
    createClient: (cred, signal, purpose) => {
      const client = baseCreateClient(cred, signal, purpose);
      const origCreate = client.im.v1.message.create;
      const origPatch = client.im.v1.message.patch;
      client.im.v1.message.create = async args => {
        const res: any = await origCreate(args);
        if (res?.code === 0 && res?.data?.message_id) {
          visibleCards.set(res.data.message_id, JSON.parse(args.data.content));
        }
        return res;
      };
      client.im.v1.message.patch = async args => {
        // Real Feishu OpenAPI HTTP patch latency (~25ms in fake) returns { code: 0 },
        // while callback finalization without a `card` payload reverts any patch that already committed.
        await new Promise(r => setTimeout(r, 25));
        const res: any = await origPatch(args);
        if (res?.code === 0) {
          visibleCards.set(args.path.message_id, JSON.parse(args.data.content));
          if (inFlightMessageId === args.path.message_id) {
            patchSettledDuringCallback = true;
          }
        }
        return res;
      };
      return client;
    },
  });
  t.after(async () => {
    await channel.stop();
    await store.close();
    await rm(root, { recursive: true, force: true });
  });

  let ready!: () => void;
  const linked = new Promise<void>(resolve => { ready = resolve; });
  const svc = new ProvisionRegistration({
    store,
    locale: "zh-CN",
    secrets: () => ({ read: async () => null, write: async () => {} }),
    cards: {
      send: async (_openId, card) => {
        const res = await channel.sendCard("chat-1", card);
        assert.equal(res.kind, "sent");
        return res.messageId;
      },
      update: async (messageId, card) => {
        const res = await channel.patchCard(messageId, card);
        assert.equal(res.kind, "sent");
      },
    },
    registerApp: async opts => {
      await opts.onQRCodeReady({ url: "https://example.test/confirm", expireIn: 3600 });
      ready();
      return await new Promise((_, reject) => {
        opts.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
  });

  await channel.start(
    async () => {},
    undefined,
    undefined,
    async action => {
      const value = action.value as Record<string, unknown>;
      if (value?.action === "new_bot_cancel" && typeof value.operationId === "string") {
        await svc.cancel({
          operationId: value.operationId,
          managerAppId: credentials.appId,
          ownerOpenId: action.operatorOpenId,
          messageId: action.messageId,
        });
        return { toast: { type: "info", content: "确认入口已关闭，创建结果待核对。" } };
      }
      return {};
    },
  );

  const running = svc.start("op1");
  await linked;
  const msgId = store.get().operations.op1.confirmationMessageId!;
  assert.equal(msgId, "out-1");
  assert.equal(visibleCards.get(msgId)?.config?.update_multi, true);

  inFlightMessageId = msgId;
  snapshotsBeforeCallback.set(msgId, structuredClone(visibleCards.get(msgId)));
  const callbackResult: any = await fake.invoke(
    wireCardAction({ action: "new_bot_cancel", operationId: "op1" }, { openId: "owner", chatId: "chat-1", messageId: msgId }),
  );
  inFlightMessageId = null;
  // Replicate real Feishu server behavior: when card.action.trigger responds with { toast } and no `card`,
  // any patch that finished before the callback response reverts back to the pre-callback card.
  if (patchSettledDuringCallback && !callbackResult?.card) {
    visibleCards.set(msgId, snapshotsBeforeCallback.get(msgId));
  }
  await running;
  for (let i = 0; i < 30 && hasInteractiveAction(visibleCards.get(msgId)); i++) {
    await new Promise(r => setTimeout(r, 15));
  }

  const finalCard = visibleCards.get(msgId);
  assert.equal(callbackResult?.toast?.type, "info");
  assert.equal(patchSettledDuringCallback, false, "patch must not settle before card.action.trigger returns toast");
  assert.equal(finalCard.schema, "2.0");
  assert.equal(finalCard.config?.update_multi, true);
  assert.match(finalCard.header?.title?.content ?? "", /已取消/);
  assert.equal(hasInteractiveAction(finalCard), false);
});
