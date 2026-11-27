import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import * as setupCards from "../../server/bots/setup-cards.ts";
import { createSetupService } from "../../server/bots/manager-menu.ts";
import { acceptProvision } from "../../server/bots/provision.ts";
import { FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { ProvisionRegistration } from "../../server/channel/feishu/register-app.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import { FakeLark, wireCardAction } from "../fakes/fake-lark.ts";

const cardsApi = setupCards as Record<string, any>;
const credentials = { appId: "cli_0000000000000001", appSecret: "test" };
const verifiedAt = "2026-01-01T00:00:00Z";
const catalog = [{
  provider: "codex",
  label: "Codex",
  enabled: true,
  status: "ready",
  modes: [{ id: "auto", label: "Auto" }],
  models: [{ id: "model", label: "Model", thinkingOptions: [] }],
}];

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

test("Z1-04 i18n packs define formal m3Cancelled and expired keys in both languages", () => {
  assert.equal((zhCN as Record<string, unknown>).m3Cancelled, "已取消");
  assert.equal((en as Record<string, unknown>).m3Cancelled, "Cancelled");
  assert.equal(zhCN.expired, "已过期");
  assert.equal(en.expired, "Expired");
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

for (const locale of ["zh-CN", "en"] as const) {
  test(`Z1-05 ${locale} FeishuChannel + createSetupService new_bot_cancel returns toast + inline withdrawn card with zero patch calls`, async t => {
    const root = await mkdtemp(join(tmpdir(), "z1-inline-"));
    const store = new BotOperationsStore({ root });
    await store.load();

    const fake = new FakeLark();
    const channel = new FeishuChannel(credentials, fake.deps);
    let ready!: () => void;
    const linked = new Promise<void>(resolve => { ready = resolve; });

    const setup = await createSetupService({
      appId: credentials.appId,
      locale,
      store,
      identity: () => ({ appId: credentials.appId, openId: "owner", verifiedAt }),
      config: async () => ({ directories: { version: 1, directories: [{ key: "work", name: "Work", path: root }] } }),
      catalog: async () => catalog,
      send: async (_owner, card) => {
        const res = await channel.sendCard("chat-1", card);
        assert.equal(res.kind, "sent");
        return { messageId: res.messageId, chatId: "chat-1" };
      },
      update: async (messageId, card) => {
        const res = await channel.patchCard(messageId, card);
        assert.equal(res.kind, "sent");
      },
      secrets: () => ({ read: async () => null, write: async () => {} }),
      registerApp: async opts => {
        await opts.onQRCodeReady({ url: "https://example.test/confirm", expireIn: 3600 });
        ready();
        return await new Promise((_, reject) => {
          opts.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
      randomId: () => "op1",
      sweepIntervalMs: 15,
    });

    t.after(async () => {
      await setup.stop();
      await channel.stop();
      await store.close();
      await rm(root, { recursive: true, force: true });
    });

    await channel.start(
      async () => {},
      undefined,
      undefined,
      action => setup.action(action),
    );

    await setup.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
    const step = (revision: number, formValue: unknown) => wireCardAction(
      { action: "new_bot_submit", formId: "op1", revision, direction: "next" },
      { openId: "owner", chatId: "chat-1", messageId: "out-1", eventId: `evt-s-${revision}` },
    );
    const s1 = await fake.invoke({ ...step(0, {}), event: { ...step(0, {}).event, action: { ...step(0, {}).event.action, form_value: { role: "Bot", directoryKey: "work", provider: "codex" } } } }) as any;
    assert.equal(s1.card.type, "raw");
    const s2 = await fake.invoke({ ...step(1, {}), event: { ...step(1, {}).event, action: { ...step(1, {}).event.action, form_value: { model: "model" } } } }) as any;
    assert.equal(s2.card.type, "raw");
    const s3 = await fake.invoke({ ...step(2, {}), event: { ...step(2, {}).event, action: { ...step(2, {}).event.action, form_value: { modeId: "auto" } } } }) as any;
    assert.equal(s3.toast.type, "info");
    await linked;
    for (let i = 0; i < 50 && store.get().operations.op1?.confirmationMessageId !== "out-2"; i++) await delay(10);
    assert.equal(store.get().operations.op1.confirmationMessageId, "out-2");
    assert.equal(fake.patched.length, 0);

    const callbackResult: any = await fake.invoke(
      wireCardAction(
        { action: "new_bot_cancel", operationId: "op1" },
        { openId: "owner", chatId: "chat-1", messageId: "out-2", eventId: "evt-cancel" },
      ),
    );
    await delay(60); // Let sweep tick several times to prove no redundant patch fires.

    assert.equal(callbackResult?.toast?.type, "info");
    assert.equal(callbackResult?.card?.type, "raw");
    const inlineCard = callbackResult?.card?.data;
    assert.equal(inlineCard?.schema, "2.0");
    assert.equal(inlineCard?.config?.update_multi, true);
    assert.equal(inlineCard?.header?.template, "grey");
    assert.equal(inlineCard?.header?.title?.content, locale === "zh-CN" ? "已取消" : "Cancelled");
    assert.equal(hasInteractiveAction(inlineCard), false);
    assert.equal(fake.patched.length, 0, "new_bot_cancel inline response must not trigger an extra patch");
    assert.equal(store.get().operations.op1.confirmationClosedReason, "cancelled");
    assert.equal(store.get().operations.op1.phase, "cancelled");
  });
}

for (const locale of ["zh-CN", "en"] as const) {
  test(`Z1-06 ${locale} restart sweep withdraws closed operations using setupWithdrawnCard per confirmationClosedReason`, async t => {
    const root = await mkdtemp(join(tmpdir(), "z1-sweep-"));
    const store = new BotOperationsStore({ root });
    await store.load();
    await store.update(d => {
      d.operations.opCancel = {
        id: "opCancel",
        managerAppId: credentials.appId,
        managerOwnerOpenId: "owner",
        managerVerifiedAt: verifiedAt,
        formMessageId: "form1",
        formChatId: "private",
        confirmationMessageId: "confirm-cancel",
        confirmationClosedReason: "cancelled",
        phase: "needs_reconciliation",
        name: "Bot1",
        description: "",
        provider: "codex",
        model: "model",
        cwd: root,
      };
      d.operations.opExpire = {
        id: "opExpire",
        managerAppId: credentials.appId,
        managerOwnerOpenId: "owner",
        managerVerifiedAt: verifiedAt,
        formMessageId: "form2",
        formChatId: "private",
        confirmationMessageId: "confirm-expired",
        confirmationClosedReason: "expired",
        phase: "needs_reconciliation",
        name: "Bot2",
        description: "",
        provider: "codex",
        model: "model",
        cwd: root,
      };
    });

    const patched: { messageId: string; card: any }[] = [];
    const setup = await createSetupService({
      appId: credentials.appId,
      locale,
      store,
      identity: () => ({ appId: credentials.appId, openId: "owner", verifiedAt }),
      config: async () => ({ directories: {} }),
      catalog: async () => catalog,
      send: async () => ({ messageId: "unused", chatId: "private" }),
      update: async (messageId, card) => { patched.push({ messageId, card }); },
      secrets: () => ({ read: async () => null, write: async () => {} }),
      registerApp: async () => { throw new Error("must not register"); },
      sweepIntervalMs: 10,
    });

    t.after(async () => {
      await setup.stop();
      await store.close();
      await rm(root, { recursive: true, force: true });
    });

    for (let i = 0; i < 50 && patched.length < 2; i++) await delay(10);
    assert.equal(patched.length, 2);

    const byId = new Map(patched.map(item => [item.messageId, item.card]));
    const cancelCard = byId.get("confirm-cancel");
    const expireCard = byId.get("confirm-expired");
    for (const card of [cancelCard, expireCard]) {
      assert.equal(card?.schema, "2.0");
      assert.equal(card?.config?.update_multi, true);
      assert.equal(card?.header?.template, "grey");
      assert.equal(hasInteractiveAction(card), false);
    }
    assert.equal(cancelCard.header.title.content, locale === "zh-CN" ? "已取消" : "Cancelled");
    assert.equal(expireCard.header.title.content, locale === "zh-CN" ? "已过期" : "Expired");
  });
}
