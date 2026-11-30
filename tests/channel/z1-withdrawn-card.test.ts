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
import { systemClock } from "../../server/paseo/deadline.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import { FakeLark, wireCardAction } from "../fakes/fake-lark.ts";
import { waitUntil } from "../helpers/wait.ts";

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
      assert.equal(cancelled.header.title.content, "已取消创建");
      assert.match(JSON.stringify(cancelled.body), /如果你已经在飞书页面上点了确认/);
      assert.equal(expired.header.title.content, "确认链接已过期");
      assert.match(JSON.stringify(expired.body), /如果你已经在飞书页面上点了确认/);
    } else {
      assert.equal(cancelled.header.title.content, "Setup cancelled");
      assert.match(JSON.stringify(cancelled.body), /If you already confirmed/);
      assert.equal(expired.header.title.content, "Confirmation link expired");
      assert.match(JSON.stringify(expired.body), /If you already confirmed/);
    }
  }
});

test("Z1-04 i18n packs define formal m3Cancelled and expired keys in both languages", () => {
  assert.equal((zhCN as Record<string, unknown>).m3Cancelled, "已取消创建");
  assert.equal((en as Record<string, unknown>).m3Cancelled, "Setup cancelled");
  assert.equal(zhCN.m3LinkExpiredTitle, "确认链接已过期");
  assert.equal(en.m3LinkExpiredTitle, "Confirmation link expired");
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
          : (reason === "cancelled" ? /Setup cancelled/ : /Confirmation link expired/);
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
      config: async () => ({ directories: { version: 1, directories: [{ key: "work", name: "Work", path: root }], autoCreateRoot: root } }),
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
    const s1 = await fake.invoke({ ...step(0, {}), event: { ...step(0, {}).event, action: { ...step(0, {}).event.action, form_value: { role: "Bot", directoryKey: "work", providerModel: JSON.stringify(["codex", "model"]) } } } }) as any;
    assert.equal(s1.card.type, "raw");
    const s2 = await fake.invoke({ ...step(1, {}), event: { ...step(1, {}).event, action: { ...step(1, {}).event.action, form_value: { modeId: "auto" } } } }) as any;
    assert.equal(s2.toast.type, "info");
    await linked;
    await waitUntil(() => store.get().operations.op1?.confirmationMessageId === "out-1", "Z1-05 confirmationMessageId persisted as out-1");
    assert.equal(store.get().operations.op1.confirmationMessageId, "out-1");
    assert.equal(fake.patched.length, 1, "confirmation link patched onto form card");

    const callbackResult: any = await fake.invoke(
      wireCardAction(
        { action: "new_bot_cancel", operationId: "op1" },
        { openId: "owner", chatId: "chat-1", messageId: "out-1", eventId: "evt-cancel" },
      ),
    );
    await waitUntil(() => store.get().operations.op1.phase === "cancelled", "Z1-05 cancelled phase persisted");
    await delay(60); // Let sweep tick several times to prove no redundant patch fires.

    assert.equal(callbackResult?.toast?.type, "info");
    assert.equal(callbackResult?.card?.type, "raw");
    const inlineCard = callbackResult?.card?.data;
    assert.equal(inlineCard?.schema, "2.0");
    assert.equal(inlineCard?.config?.update_multi, true);
    assert.equal(inlineCard?.header?.template, "grey");
    assert.equal(inlineCard?.header?.title?.content, locale === "zh-CN" ? "已取消创建" : "Setup cancelled");
    assert.equal(hasInteractiveAction(inlineCard), false);
    assert.equal(fake.patched.length, 1, "new_bot_cancel inline response must not trigger an extra patch");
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

    await waitUntil(() => patched.length >= 2, "Z1-06 restart sweep withdraws both closed operations");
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
    assert.equal(cancelCard.header.title.content, locale === "zh-CN" ? "已取消创建" : "Setup cancelled");
    assert.equal(expireCard.header.title.content, locale === "zh-CN" ? "确认链接已过期" : "Confirmation link expired");
  });
}

async function createTimingFixture(
  t: { after(fn: () => Promise<void>): void },
  opts: { active: boolean; locale?: "zh-CN" | "en"; initialNowMs?: number; abortOnSignal?: boolean },
) {
  const root = await mkdtemp(join(tmpdir(), "z1-rw1-"));
  const store = new BotOperationsStore({ root });
  await store.load();
  let nowMs = opts.initialNowMs ?? 1_000_000;
  let savedSecret: unknown = null;
  if (!opts.active) {
    await store.update(d => {
      d.operations.op1 = {
        id: "op1",
        managerAppId: credentials.appId,
        managerOwnerOpenId: "owner",
        managerVerifiedAt: verifiedAt,
        formMessageId: "form1",
        formChatId: "chat-1",
        confirmationMessageId: "confirm",
        phase: "needs_reconciliation",
        name: "Bot",
        description: "",
        provider: "codex",
        model: "model",
        cwd: root,
      };
    });
  }

  const fake = new FakeLark();
  const channel = new FeishuChannel(credentials, fake.deps);
  const lateResult = Promise.withResolvers<any>();
  const linkReady = Promise.withResolvers<void>();
  let customPatch: ((messageId: string, card: any) => Promise<void>) | undefined;
  let patchCount = 0;

  const makeService = async () => {
    const setup = await createSetupService({
      appId: credentials.appId,
      locale: opts.locale ?? "en",
      store,
      now: () => nowMs,
      identity: () => ({ appId: credentials.appId, openId: "owner", verifiedAt }),
      config: async () => ({ directories: { version: 1, directories: [{ key: "work", name: "Work", path: root }], autoCreateRoot: root } }),
      catalog: async () => catalog,
      send: async (_owner, card) => {
        const res = await channel.sendCard("chat-1", card);
        assert.equal(res.kind, "sent");
        return { messageId: res.messageId, chatId: "chat-1" };
      },
      update: async (messageId, card) => {
        if (customPatch) {
          await customPatch(messageId, card);
          return;
        }
        patchCount++;
        const res = await channel.patchCard(messageId, card);
        assert.equal(res.kind, "sent");
      },
      secrets: () => ({ read: async () => null, write: async value => { savedSecret = value; } }),
      registerApp: async sdkOpts => {
        if (opts.abortOnSignal) {
          sdkOpts.signal?.addEventListener("abort", () => lateResult.reject(new Error("aborted")), { once: true });
        }
        await sdkOpts.onQRCodeReady({ url: "https://example.test/confirm", expireIn: 3600 });
        linkReady.resolve();
        return lateResult.promise;
      },
      randomId: () => "op1",
      sweepIntervalMs: 10,
    });
    return setup;
  };

  let setup = await makeService();
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    if (opts.active) lateResult.reject(new Error("fixture stopped"));
    await setup.stop();
    await channel.stop();
    await store.close();
    await rm(root, { recursive: true, force: true });
  };
  t.after(cleanup);

  await channel.start(async () => {}, undefined, undefined, action => setup.action(action));

  if (opts.active) {
    await setup.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
    for (const [revision, form_value] of [
      { role: "Bot", directoryKey: "work", providerModel: JSON.stringify(["codex", "model"]) },
      { modeId: "auto" },
    ].entries()) {
      const raw = wireCardAction(
        { action: "new_bot_submit", formId: "op1", revision, direction: "next" },
        { openId: "owner", chatId: "chat-1", messageId: "out-1", eventId: `evt-s-${revision}` },
      );
      (raw.event.action as Record<string, unknown>).form_value = form_value;
      await fake.invoke(raw);
    }
    await linkReady.promise;
    await waitUntil(() => store.get().operations.op1?.confirmationMessageId === "out-1", "fixture confirmationMessageId persisted as out-1");
    assert.equal(store.get().operations.op1.confirmationMessageId, "out-1");
    // Reset patch tracking after the initial confirmation-link PATCH so timing tests count withdrawal PATCHes cleanly.
    fake.patched.length = 0;
    patchCount = 0;
  }

  return {
    fake,
    store,
    lateResult,
    channel,
    getNow: () => nowMs,
    setNow: (ms: number) => { nowMs = ms; },
    advance: (ms: number) => { nowMs += ms; },
    getSavedSecret: () => savedSecret,
    getPatchCount: () => patchCount,
    setCustomPatch: (fn: ((messageId: string, card: any) => Promise<void>) | undefined) => { customPatch = fn; },
    holdNextStoreUpdate: (ms: number) => {
      const origUpdate = store.update.bind(store);
      let once = true;
      store.update = async (...args) => {
        if (once) {
          once = false;
          await delay(ms);
        }
        return origUpdate(...args);
      };
    },
    restartSetup: async () => {
      await setup.stop();
      await store.load();
      setup = await makeService();
      return setup;
    },
    invokeCancel: (messageId: string) => fake.invoke(
      wireCardAction(
        { action: "new_bot_cancel", operationId: "op1" },
        { openId: "owner", chatId: "chat-1", messageId, eventId: "evt-cancel" },
      ),
    ),
  };
}

test("Z1-返工1-Timing1 slow cancel inside 2500ms sends 0 PATCH before 10s and 1 confirmation PATCH after 10s", async t => {
  const f = await createTimingFixture(t, { active: false });
  f.holdNextStoreUpdate(2100);
  const response: any = await f.invokeCancel("confirm");
  assert.equal(response?.card?.type, "raw");
  assert.equal(response?.card?.data?.header?.title?.content, "Setup cancelled");

  const closedAt = f.getNow();
  await delay(60);
  assert.equal(f.fake.patched.length, 0, "must not PATCH immediately after slow callback");

  f.setNow(closedAt + 9_999);
  await delay(40);
  assert.equal(f.fake.patched.length, 0, "must not PATCH before 10s window expires");

  f.setNow(closedAt + 10_000);
  await waitUntil(() => f.fake.patched.length >= 1, "Timing1 confirmation PATCH after 10s gate");
  assert.equal(f.fake.patched.length, 1);
  assert.equal((f.fake.patched[0].card as any).header?.title?.content, "Setup cancelled");
  assert.equal(hasInteractiveAction(f.fake.patched[0].card), false);
  await delay(40);
  assert.equal(f.fake.patched.length, 1, "must not PATCH a second time");
});

test("Z1-返工1-Timing2 timeout >2500ms returns processing toast, sends 0 PATCH before 10s/peer receipt, and patches once >=10s", async t => {
  const f = await createTimingFixture(t, { active: false });
  f.holdNextStoreUpdate(2610);
  const response = await f.invokeCancel("confirm");
  assert.deepEqual(response, { toast: { type: "info", content: "正在处理，请稍候…" } });
  const closedAt = f.getNow();

  // Delayed transport peer receives the toast well before the 10s confirmation PATCH fires.
  await delay(340);
  assert.equal(f.fake.patched.length, 0, "sweep must not race ahead of delayed callback timeout receipt");

  f.setNow(closedAt + 9_999);
  await delay(40);
  assert.equal(f.fake.patched.length, 0);

  f.setNow(closedAt + 10_000);
  await waitUntil(() => f.fake.patched.length >= 1, "Timing2 confirmation PATCH after 10s gate");
  assert.equal(f.fake.patched.length, 1);
  assert.equal((f.fake.patched[0].card as any).header?.title?.content, "Setup cancelled");
  await delay(40);
  assert.equal(f.fake.patched.length, 1);
});

test("Z1-返工1-Timing3 missed inline card recovers via single PATCH >=10s and enforces 10s across restart", async t => {
  const f = await createTimingFixture(t, { active: false });
  const closedAt = f.getNow();
  const response: any = await f.invokeCancel("confirm");
  assert.equal(response?.card?.type, "raw");
  // Simulate dropped WS callback frame; check before 10s, across restart, and after 10s.
  f.advance(4_000);
  await delay(40);
  assert.equal(f.fake.patched.length, 0);

  await f.restartSetup();
  f.setNow(closedAt + 9_999);
  await delay(40);
  assert.equal(f.fake.patched.length, 0, "restarted sweep must honor persisted closedAt + 10s");

  f.setNow(closedAt + 10_000);
  await waitUntil(() => f.fake.patched.length >= 1, "Timing3 confirmation PATCH after 10s gate across restart");
  assert.equal(f.fake.patched.length, 1);
  assert.equal((f.fake.patched[0].card as any).header?.title?.content, "Setup cancelled");
  await delay(40);
  assert.equal(f.fake.patched.length, 1);
});

test("Z1-返工1-Timing4 late registration success after fast inline cancel preserves credentials and sends 0 early PATCH, total <=1", async t => {
  const f = await createTimingFixture(t, { active: true });
  const closedAt = f.getNow();
  const response: any = await f.invokeCancel("out-1");
  assert.equal(response?.card?.type, "raw");
  assert.equal(f.fake.patched.length, 0);

  f.advance(10);
  f.lateResult.resolve({ client_id: "cli_0000000000000011", client_secret: "fixture", user_info: { open_id: "creator" } });
  await waitUntil(
    () => f.store.get().operations.op1.phase === "needs_reconciliation" && Boolean(f.store.get().operations.op1.appId) && f.getSavedSecret() !== null,
    "Timing4 late registration credentials and needs_reconciliation persisted",
  );
  assert.equal(f.store.get().operations.op1.phase, "needs_reconciliation");
  assert.deepEqual(f.getSavedSecret(), { appId: "cli_0000000000000011", appSecret: "fixture" });
  await delay(40);
  assert.equal(f.fake.patched.length, 0, "late registration must obey shared earliest PATCH time (closedAt + 10s)");

  f.setNow(closedAt + 10_000);
  await waitUntil(() => f.fake.patched.length >= 1, "Timing4 confirmation PATCH after 10s gate");
  assert.equal(f.fake.patched.length, 1);
  assert.equal((f.fake.patched[0].card as any).header?.title?.content, "Setup cancelled");
  await delay(40);
  assert.equal(f.fake.patched.length, 1);
});

test("Z1-返工1-Timing5 slow cancel + late success + concurrent in-flight sweep deduplicates to 1 PATCH total", async t => {
  const f = await createTimingFixture(t, { active: true });

  // Drive both the 2500ms cardActionHandler callback budget and the 2100ms (>2000ms) slow store write
  // on a shared virtual clock so host I/O jitter cannot race the 400ms wall-clock margin.
  let vNow = 0;
  let nextTimerId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let budgetTimerId: number | null = null;
  let budgetMsSeen = 0;
  let budgetCleared = false;
  const vSetTimeout = (fn: () => void, ms: number) => {
    const id = nextTimerId++;
    timers.set(id, { at: vNow + ms, fn });
    if (ms === 2500) {
      budgetTimerId = id;
      budgetMsSeen = ms;
    }
    return id;
  };
  const vClearTimeout = (handle: unknown) => {
    if (handle === budgetTimerId) budgetCleared = true;
    timers.delete(handle as number);
  };
  const advanceVirtual = (ms: number) => {
    vNow += ms;
    for (;;) {
      let due: [number, { at: number; fn: () => void }] | undefined;
      for (const entry of timers.entries()) {
        if (entry[1].at <= vNow && (!due || entry[1].at < due[1].at)) due = entry;
      }
      if (!due) break;
      timers.delete(due[0]);
      due[1].fn();
    }
  };

  const origSetTimeout = systemClock.setTimeout;
  const origClearTimeout = systemClock.clearTimeout;
  const restoreClock = () => {
    systemClock.setTimeout = origSetTimeout;
    systemClock.clearTimeout = origClearTimeout;
  };
  t.after(restoreClock);

  const origUpdate = f.store.update.bind(f.store);
  const holdEntered = Promise.withResolvers<void>();
  let holdReleased = false;
  let heldOnce = false;
  f.store.update = async (...args) => {
    if (!heldOnce) {
      heldOnce = true;
      await new Promise<void>(resolve => {
        vSetTimeout(() => {
          holdReleased = true;
          resolve();
        }, 2100);
        holdEntered.resolve();
      });
    }
    return origUpdate(...args);
  };

  let response: any;
  systemClock.setTimeout = vSetTimeout;
  systemClock.clearTimeout = vClearTimeout;
  try {
    const responsePromise = f.invokeCancel("out-1");
    await holdEntered.promise;
    assert.equal(budgetMsSeen, 2500, "cardActionHandler must schedule the 2500ms callback budget");

    // Past the old 2000ms threshold: 2100ms slow write is still pending and 2500ms budget has not expired.
    advanceVirtual(2000);
    assert.equal(holdReleased, false, "2100ms slow write must still be pending past 2000ms");
    assert.equal(budgetCleared, false);

    // At 2100ms (< 2500ms budget): release slow write while virtual time remains inside budget during real fsync.
    advanceVirtual(100);
    assert.equal(holdReleased, true);
    response = await responsePromise;
    assert.equal(budgetCleared, true, "callback must finish inside the 2500ms budget");
  } finally {
    restoreClock();
    f.store.update = origUpdate;
  }

  assert.equal(response?.card?.type, "raw");
  const closedAt = f.getNow();
  assert.equal(f.fake.patched.length, 0, "no PATCH before callback finishes");

  f.advance(40);
  f.lateResult.resolve({ client_id: "cli_0000000000000011", client_secret: "fixture", user_info: { open_id: "creator" } });
  await waitUntil(
    () => f.store.get().operations.op1.phase === "needs_reconciliation" && Boolean(f.store.get().operations.op1.appId) && f.getSavedSecret() !== null,
    "Timing5 late registration credentials and needs_reconciliation persisted",
  );
  assert.equal(f.store.get().operations.op1.phase, "needs_reconciliation");
  assert.deepEqual(f.getSavedSecret(), { appId: "cli_0000000000000011", appSecret: "fixture" });
  await delay(40);
  assert.equal(f.fake.patched.length, 0, "must not PATCH before closedAt + 10s");

  // Hold the first PATCH in-flight while multiple sweep ticks run to prove in-flight dedupe.
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  f.setCustomPatch(async (messageId, card) => {
    calls++;
    entered.resolve();
    await release.promise;
    await f.channel.patchCard(messageId, card);
  });
  f.setNow(closedAt + 10_000);
  await entered.promise;
  await delay(40);
  assert.equal(calls, 1, "must not launch a second PATCH while first PATCH is in-flight");
  release.resolve();
  await waitUntil(() => f.fake.patched.length >= 1, "Timing5 in-flight PATCH completed");
  await delay(40);
  assert.equal(calls, 1);
  assert.equal(f.fake.patched.length, 1);
});

test("Z1-返工1-SweepRetry sweep retries after transient PATCH failure and stops once succeeded", async t => {
  const f = await createTimingFixture(t, { active: false });
  const closedAt = f.getNow();
  await f.invokeCancel("confirm");

  let attempts = 0;
  f.setCustomPatch(async (messageId, card) => {
    attempts++;
    if (attempts === 1) throw new Error("temporary network failure");
    await f.channel.patchCard(messageId, card);
  });

  f.setNow(closedAt + 10_000);
  await waitUntil(() => f.fake.patched.length >= 1, "SweepRetry succeeded after transient PATCH failure");
  await delay(50);
  assert.equal(attempts, 2);
  assert.equal(f.fake.patched.length, 1);
});

test("Z1-返工2-01 persisted confirmationWithdrawn blocks duplicate PATCH across service restart", async t => {
  const f = await createTimingFixture(t, { active: false });
  const response: any = await f.invokeCancel("confirm");
  assert.equal(response?.card?.type, "raw");
  const opBefore = f.store.get().operations.op1;
  assert.ok(opBefore.confirmationNextAt);

  f.setNow(opBefore.confirmationNextAt);
  await waitUntil(
    () => f.fake.patched.length >= 1 && Boolean(f.store.get().operations.op1.confirmationWithdrawn),
    "Z1-返工2-01 PATCH and confirmationWithdrawn persisted",
  );
  assert.equal(f.fake.patched.length, 1);

  await f.restartSetup();
  const opReloaded = f.store.get().operations.op1 as Record<string, any>;
  assert.deepEqual(opReloaded.confirmationWithdrawn, { messageId: "confirm", reason: "cancelled" });
  await delay(80);
  assert.equal(f.fake.patched.length, 1, "restarted service must not resend a persisted withdrawn confirmation PATCH");
});

test("Z1-返工2-02 failed confirmation PATCH retries on next sweep tick while registration remains active", async t => {
  const f = await createTimingFixture(t, { active: true });
  const response: any = await f.invokeCancel("out-1");
  assert.equal(response?.card?.type, "raw");
  const deadline = f.store.get().operations.op1.confirmationNextAt!;

  let attempts = 0;
  f.setCustomPatch(async (messageId, card) => {
    attempts++;
    if (attempts === 1) throw new Error("injected transient PATCH failure");
    await f.channel.patchCard(messageId, card);
  });

  f.setNow(deadline);
  await waitUntil(() => f.fake.patched.length >= 1, "Z1-返工2-02 failed PATCH retried and succeeded while registration active");
  assert.equal(attempts, 2, "sweep must retry failed PATCH immediately on next tick even with active registration");
  assert.equal(f.fake.patched.length, 1);

  // Release late registration after retry already succeeded: credentials persist and no extra PATCH fires.
  f.lateResult.resolve({ client_id: "cli_0000000000000011", client_secret: "fixture", user_info: { open_id: "creator" } });
  await waitUntil(
    () => f.store.get().operations.op1.phase === "needs_reconciliation" && Boolean(f.store.get().operations.op1.appId) && f.getSavedSecret() !== null,
    "Z1-返工2-02 late registration persisted credentials",
  );
  assert.deepEqual(f.getSavedSecret(), { appId: "cli_0000000000000011", appSecret: "fixture" });
  await delay(40);
  assert.equal(attempts, 2);
  assert.equal(f.fake.patched.length, 1);
});

test("Z1-返工2-03 once confirmationClosedReason is set, recover() after REGISTRATION_UNKNOWN expiry keeps reason and emits 0 extra PATCH", async t => {
  const f = await createTimingFixture(t, { active: false });
  await f.store.update(d => {
    d.operations.op1.errorCode = "REGISTRATION_UNKNOWN";
    d.operations.op1.expiresAt = new Date(f.getNow() + 11_000).toISOString();
  });

  const response: any = await f.invokeCancel("confirm");
  assert.equal(response?.card?.type, "raw");
  const deadline = f.store.get().operations.op1.confirmationNextAt!;
  f.setNow(deadline);
  await waitUntil(
    () => f.fake.patched.length >= 1 && Boolean(f.store.get().operations.op1.confirmationWithdrawn),
    "Z1-返工2-03 cancelled PATCH and confirmationWithdrawn persisted",
  );
  assert.equal(f.fake.patched.length, 1);
  assert.equal((f.fake.patched[0].card as any).header?.title?.content, "Setup cancelled");

  // Advance past original expiresAt; sweep calls recover(), finalizing phase to expired while keeping cancelled reason, REGISTRATION_UNKNOWN, confirmationWithdrawn, and emitting 0 extra PATCH.
  f.advance(2_000);
  await waitUntil(() => f.store.get().operations.op1.phase === "expired", "Z1-返工2-03 sweep recover finalized phase to expired");
  await delay(40);
  const op = f.store.get().operations.op1;
  assert.equal(op.confirmationClosedReason, "cancelled");
  assert.equal(op.phase, "expired");
  assert.equal(op.errorCode, "REGISTRATION_UNKNOWN");
  assert.deepEqual(op.confirmationWithdrawn, { messageId: "confirm", reason: "cancelled" });
  assert.equal(f.fake.patched.length, 1, "expired recovery must not re-PATCH an already cancelled confirmation");
});

function acceptNext(store: BotOperationsStore, op: Record<string, any>, id = "next-op") {
  return acceptProvision(store, {
    id,
    managerAppId: op.managerAppId,
    managerOwnerOpenId: op.managerOwnerOpenId,
    managerVerifiedAt: op.managerVerifiedAt,
    formMessageId: `${id}-form`,
    formChatId: op.formChatId,
    name: "Next Bot",
    description: op.description,
    provider: op.provider,
    model: op.model,
    cwd: op.cwd,
  });
}

test("Z1-返工3-S1 cancelled REGISTRATION_UNKNOWN without appId finalizes to expired after expiresAt via sweep and startup recover, unblocking new provision", async t => {
  // Path A: sweep finalizes after expiresAt and restart preserves final state without extra PATCH.
  const f = await createTimingFixture(t, { active: false });
  const expiresAt = f.getNow() + 11_000;
  await f.store.update(d => {
    d.operations.op1.errorCode = "REGISTRATION_UNKNOWN";
    d.operations.op1.expiresAt = new Date(expiresAt).toISOString();
  });

  const response: any = await f.invokeCancel("confirm");
  assert.equal(response?.card?.type, "raw");
  const deadline = f.store.get().operations.op1.confirmationNextAt!;
  f.setNow(deadline);
  await waitUntil(
    () => f.fake.patched.length >= 1 && Boolean(f.store.get().operations.op1.confirmationWithdrawn),
    "Z1-返工3-S1 cancelled PATCH and confirmationWithdrawn persisted",
  );
  assert.equal(f.fake.patched.length, 1);

  f.setNow(expiresAt + 1_000);
  await waitUntil(() => f.store.get().operations.op1.phase === "expired", "Z1-返工3-S1 sweep finalized phase to expired");
  await delay(50);

  const afterSweep = f.store.get().operations.op1;
  assert.equal(afterSweep.phase, "expired");
  assert.equal(afterSweep.confirmationClosedReason, "cancelled");
  assert.equal(afterSweep.errorCode, "REGISTRATION_UNKNOWN");
  assert.deepEqual(afterSweep.confirmationWithdrawn, { messageId: "confirm", reason: "cancelled" });
  assert.equal(f.fake.patched.length, 1, "sweep finalization must not re-PATCH original card");

  const acceptedBeforeRestart = await acceptNext(f.store, afterSweep, "next-op-1");
  assert.equal(acceptedBeforeRestart.kind, "accepted");

  // Clean up accepted test op so post-restart acceptance also checks op1 directly.
  await f.store.update(d => { delete d.operations["next-op-1"]; });
  await f.restartSetup();
  await delay(60);

  const afterRestart = f.store.get().operations.op1;
  assert.equal(afterRestart.phase, "expired");
  assert.equal(afterRestart.confirmationClosedReason, "cancelled");
  assert.equal(afterRestart.errorCode, "REGISTRATION_UNKNOWN");
  assert.deepEqual(afterRestart.confirmationWithdrawn, { messageId: "confirm", reason: "cancelled" });
  assert.equal(f.fake.patched.length, 1, "restart after finalization must not re-PATCH");

  const acceptedAfterRestart = await acceptNext(f.store, afterRestart, "next-op-2");
  assert.equal(acceptedAfterRestart.kind, "accepted");

  // Path B: startup recover() finalizes directly when disk already has expired cancelled REGISTRATION_UNKNOWN.
  const f2 = await createTimingFixture(t, { active: false });
  await f2.store.update(d => {
    const op = d.operations.op1;
    op.phase = "needs_reconciliation";
    op.errorCode = "REGISTRATION_UNKNOWN";
    op.confirmationClosedReason = "cancelled";
    op.confirmationWithdrawn = { messageId: "confirm", reason: "cancelled" };
    op.expiresAt = new Date(f2.getNow() - 1_000).toISOString();
  });
  await f2.restartSetup();
  await delay(50);
  const recovered = f2.store.get().operations.op1;
  assert.equal(recovered.phase, "expired");
  assert.equal(recovered.confirmationClosedReason, "cancelled");
  assert.equal(recovered.errorCode, "REGISTRATION_UNKNOWN");
  assert.deepEqual(recovered.confirmationWithdrawn, { messageId: "confirm", reason: "cancelled" });
  assert.equal(f2.fake.patched.length, 0, "startup recover must not PATCH already-withdrawn card");
  const acceptedStartup = await acceptNext(f2.store, recovered, "next-op-startup");
  assert.equal(acceptedStartup.kind, "accepted");
});

test("Z1-返工3-S2 cancelled REGISTRATION_UNKNOWN before expiresAt stays untouched with 0 extra PATCH", async t => {
  const f = await createTimingFixture(t, { active: false });
  const expiresAt = f.getNow() + 60_000;
  await f.store.update(d => {
    d.operations.op1.errorCode = "REGISTRATION_UNKNOWN";
    d.operations.op1.expiresAt = new Date(expiresAt).toISOString();
  });

  const response: any = await f.invokeCancel("confirm");
  assert.equal(response?.card?.type, "raw");
  const deadline = f.store.get().operations.op1.confirmationNextAt!;
  f.setNow(deadline);
  await waitUntil(
    () => f.fake.patched.length >= 1 && Boolean(f.store.get().operations.op1.confirmationWithdrawn),
    "Z1-返工3-S2 cancelled PATCH and confirmationWithdrawn persisted",
  );
  assert.equal(f.fake.patched.length, 1);

  f.setNow(expiresAt - 1);
  await delay(60);
  await f.restartSetup();
  await delay(60);

  const op = f.store.get().operations.op1;
  assert.equal(op.phase, "needs_reconciliation");
  assert.equal(op.confirmationClosedReason, "cancelled");
  assert.equal(op.errorCode, "REGISTRATION_UNKNOWN");
  assert.deepEqual(op.confirmationWithdrawn, { messageId: "confirm", reason: "cancelled" });
  assert.equal(f.fake.patched.length, 1, "must not emit extra PATCH before expiresAt");
  const acceptance = await acceptNext(f.store, op, "next-op-before-expiry");
  assert.equal(acceptance.kind, "busy");
});

test("Z1-返工3-S3 in-flight cancelled registration completing after expiresAt preserves appId/credentials in needs_reconciliation with 1 confirmation PATCH", async t => {
  const f = await createTimingFixture(t, { active: true });
  const response: any = await f.invokeCancel("out-1");
  assert.equal(response?.card?.type, "raw");
  const opBefore = f.store.get().operations.op1;
  assert.ok(opBefore.confirmationNextAt);
  assert.ok(opBefore.expiresAt);

  f.setNow(opBefore.confirmationNextAt);
  await waitUntil(
    () => f.fake.patched.filter(p => p.messageId === "out-1").length >= 1 && Boolean(f.store.get().operations.op1.confirmationWithdrawn),
    "Z1-返工3-S3 out-1 PATCH and confirmationWithdrawn persisted",
  );
  assert.equal(f.fake.patched.filter(p => p.messageId === "out-1").length, 1);

  // Advance past expiresAt while registration is still in flight: must NOT finalize to expired.
  f.setNow(Date.parse(opBefore.expiresAt) + 5_000);
  await delay(60);
  assert.equal(f.store.get().operations.op1.phase, "needs_reconciliation");
  assert.equal(f.store.get().operations.op1.confirmationClosedReason, "cancelled");

  // Late registration succeeds after expiry.
  f.lateResult.resolve({ client_id: "cli_0000000000000022", client_secret: "late-secret", user_info: { open_id: "creator" } });
  await waitUntil(
    () => f.store.get().operations.op1.appId === "cli_0000000000000022" && f.store.get().operations.op1.phase === "needs_reconciliation" && f.getSavedSecret() !== null,
    "Z1-返工3-S3 late registration persisted appId, secret, and needs_reconciliation",
  );
  await delay(60);

  const opAfter = f.store.get().operations.op1;
  assert.equal(opAfter.appId, "cli_0000000000000022");
  assert.deepEqual(f.getSavedSecret(), { appId: "cli_0000000000000022", appSecret: "late-secret" });
  assert.equal(opAfter.phase, "needs_reconciliation");
  assert.equal(opAfter.confirmationClosedReason, "cancelled");
  assert.deepEqual(opAfter.confirmationWithdrawn, { messageId: "out-1", reason: "cancelled" });
  assert.equal(f.fake.patched.filter(p => p.messageId === "out-1").length, 1, "original confirmation card must be PATCHed only once");
});

test("Z1-返工3-S4 cancelled REGISTRATION_UNKNOWN with existing appId is NOT finalized to expired after expiresAt", async t => {
  const f = await createTimingFixture(t, { active: false });
  await f.store.update(d => {
    const op = d.operations.op1;
    op.appId = "cli_0000000000000044";
    op.phase = "needs_reconciliation";
    op.errorCode = "REGISTRATION_UNKNOWN";
    op.confirmationClosedReason = "cancelled";
    op.confirmationWithdrawn = { messageId: "confirm", reason: "cancelled" };
    op.expiresAt = new Date(f.getNow() - 5_000).toISOString();
  });

  await delay(60);
  await f.restartSetup();
  await delay(60);

  const op = f.store.get().operations.op1;
  assert.equal(op.phase, "needs_reconciliation");
  assert.equal(op.appId, "cli_0000000000000044");
  assert.equal(op.confirmationClosedReason, "cancelled");
  assert.equal(op.errorCode, "REGISTRATION_UNKNOWN");
  assert.equal(f.fake.patched.length, 0);
  const acceptance = await acceptNext(f.store, op, "next-op-with-appid");
  assert.equal(acceptance.kind, "busy");
});

test("Z1-返工3-S5 uncancelled awaiting_confirmation expiry sets phase=expired, closedReason=expired, and withdraws card once", async t => {
  // Path A: active registration aborts on expiry sweep.
  const fActive = await createTimingFixture(t, { active: true, abortOnSignal: true });
  const expiresAt = Date.parse(fActive.store.get().operations.op1.expiresAt!);
  fActive.setNow(expiresAt + 1_000);
  await waitUntil(
    () => fActive.store.get().operations.op1.phase === "expired" &&
      fActive.fake.patched.filter(p => p.messageId === "out-1").length >= 1 &&
      Boolean(fActive.store.get().operations.op1.confirmationWithdrawn),
    "Z1-返工3-S5 Path A phase=expired, out-1 PATCH, and confirmationWithdrawn persisted",
  );
  await delay(50);

  const activeOp = fActive.store.get().operations.op1;
  assert.equal(activeOp.phase, "expired");
  assert.equal(activeOp.confirmationClosedReason, "expired");
  assert.deepEqual(activeOp.confirmationWithdrawn, { messageId: "out-1", reason: "expired" });
  const activeConfirmPatches = fActive.fake.patched.filter(p => p.messageId === "out-1");
  assert.equal(activeConfirmPatches.length, 1);
  assert.equal((activeConfirmPatches[0].card as any).header?.title?.content, "Confirmation link expired");
  assert.equal(hasInteractiveAction(activeConfirmPatches[0].card), false);

  // Path B: persisted awaiting_confirmation recovered after expiresAt on restart.
  const fDisk = await createTimingFixture(t, { active: false });
  await fDisk.store.update(d => {
    const op = d.operations.op1;
    op.phase = "awaiting_confirmation";
    delete op.confirmationClosedReason;
    delete op.errorCode;
    op.expiresAt = new Date(fDisk.getNow() - 1_000).toISOString();
  });
  await fDisk.restartSetup();
  await waitUntil(
    () => fDisk.fake.patched.length >= 1 && Boolean(fDisk.store.get().operations.op1.confirmationWithdrawn),
    "Z1-返工3-S5 Path B expired PATCH and confirmationWithdrawn persisted",
  );
  await delay(50);

  const diskOp = fDisk.store.get().operations.op1;
  assert.equal(diskOp.phase, "expired");
  assert.equal(diskOp.confirmationClosedReason, "expired");
  assert.deepEqual(diskOp.confirmationWithdrawn, { messageId: "confirm", reason: "expired" });
  assert.equal(fDisk.fake.patched.length, 1);
  assert.equal((fDisk.fake.patched[0].card as any).header?.title?.content, "Confirmation link expired");
  assert.equal(hasInteractiveAction(fDisk.fake.patched[0].card), false);
  const acceptance = await acceptNext(fDisk.store, diskOp, "next-op-after-expire");
  assert.equal(acceptance.kind, "accepted");
});

test("Z1-返工3-S6 confirmationWithdrawn persist failures log diagnostics and retry disk write without extra PATCH, then survive restart", async t => {
  const f = await createTimingFixture(t, { active: false });
  const response: any = await f.invokeCancel("confirm");
  assert.equal(response?.card?.type, "raw");
  const deadline = f.store.get().operations.op1.confirmationNextAt!;

  const realUpdate = f.store.update.bind(f.store);
  let persistAttempts = 0;
  f.store.update = (...args) => {
    persistAttempts++;
    if (persistAttempts <= 3) return Promise.reject(new Error(`injected persist failure #${persistAttempts}`));
    return realUpdate(...args);
  };

  const warnings: unknown[][] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args); };
  t.after(() => { console.warn = origWarn; });

  f.setNow(deadline);
  await waitUntil(() => Boolean(f.store.get().operations.op1.confirmationWithdrawn), "Z1-返工3-S6 confirmationWithdrawn persisted after 3 transient failures");
  await delay(60);

  assert.equal(f.fake.patched.length, 1, "must NOT re-PATCH in the same process when only persistence fails");
  assert.equal(persistAttempts, 4, "must retry persisting confirmationWithdrawn across consecutive failed ticks until it succeeds");
  assert.deepEqual(f.store.get().operations.op1.confirmationWithdrawn, { messageId: "confirm", reason: "cancelled" });

  const persistDiags = warnings.filter(
    args => args[0] === "[feishu-bots]" && args[1] === "INTERNAL" && (args[2] as any)?.operation === "bot.persistWithdrawal",
  );
  assert.equal(persistDiags.length, 3, "each failed confirmationWithdrawn write must emit a diagnostic");

  // After persistence succeeds, restart must emit 0 additional PATCHes.
  f.store.update = realUpdate;
  await f.restartSetup();
  await delay(70);
  assert.equal(f.fake.patched.length, 1, "restarted service must not re-PATCH once confirmationWithdrawn is persisted");
});

test("Z1-返工3-S7 process crash between successful PATCH and persistence allows at most 1 re-PATCH after restart (identical when locale unchanged)", async t => {
  const f = await createTimingFixture(t, { active: false });
  const response: any = await f.invokeCancel("confirm");
  assert.equal(response?.card?.type, "raw");
  const deadline = f.store.get().operations.op1.confirmationNextAt!;

  const realUpdate = f.store.update.bind(f.store);
  let persistAttempts = 0;
  f.store.update = () => {
    persistAttempts++;
    return Promise.reject(new Error("simulated crash before marker persisted"));
  };

  const origWarn = console.warn;
  console.warn = () => {};
  t.after(() => { console.warn = origWarn; });

  f.setNow(deadline);
  await waitUntil(() => f.fake.patched.length >= 1 && persistAttempts >= 1, "Z1-返工3-S7 first PATCH sent and persist attempt rejected");
  assert.equal(f.fake.patched.length, 1);
  assert.equal(f.store.get().operations.op1.confirmationWithdrawn, undefined);

  // Simulate process crash & restart with healthy disk before persistence ever succeeded.
  // Per ruling, re-PATCH renders using the current locale; with locale unchanged, card body matches the first PATCH.
  f.store.update = realUpdate;
  await f.restartSetup();
  await waitUntil(() => Boolean(f.store.get().operations.op1.confirmationWithdrawn), "Z1-返工3-S7 post-restart re-PATCH and confirmationWithdrawn persisted");
  await delay(60);

  assert.equal(f.fake.patched.length, 2, "crash before persistence allows at most 1 re-PATCH after restart");
  assert.equal(f.fake.patched[1].messageId, f.fake.patched[0].messageId);
  assert.deepEqual(f.fake.patched[1].card, f.fake.patched[0].card, "with unchanged locale, re-PATCH card body must match the first PATCH");
  assert.deepEqual(f.store.get().operations.op1.confirmationWithdrawn, { messageId: "confirm", reason: "cancelled" });

  // Once persisted after restart, another restart emits 0 more PATCHes.
  await f.restartSetup();
  await delay(60);
  assert.equal(f.fake.patched.length, 2);
});

test("Z1-续接1-S4b expired REGISTRATION_UNKNOWN with existing appId triggers 0 recover() calls across periodic sweeps", async t => {
  const f = await createTimingFixture(t, { active: false });
  const originalRecover = ProvisionRegistration.prototype.recover;
  let recoverCalls = 0;
  ProvisionRegistration.prototype.recover = function (id, ...rest) {
    if (id === "op1") recoverCalls++;
    return originalRecover.call(this, id, ...rest);
  };
  const restoreRecover = () => { ProvisionRegistration.prototype.recover = originalRecover; };
  t.after(restoreRecover);

  try {
    await f.store.update(d => {
      const op = d.operations.op1;
      op.appId = "cli_0000000000000044";
      op.phase = "needs_reconciliation";
      op.errorCode = "REGISTRATION_UNKNOWN";
      op.confirmationClosedReason = "cancelled";
      op.confirmationWithdrawn = { messageId: "confirm", reason: "cancelled" };
      op.expiresAt = new Date(f.getNow() - 5_000).toISOString();
    });

    await delay(100);
    assert.equal(f.store.get().operations.op1.phase, "needs_reconciliation");
    assert.equal(f.fake.patched.length, 0);
    assert.equal(recoverCalls, 0, "periodic sweep must not invoke recover() for an operation that already has appId");
  } finally {
    restoreRecover();
  }
});
