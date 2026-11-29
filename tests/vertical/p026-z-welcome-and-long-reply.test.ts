import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import axios from "axios";
import { createBotCoordinator } from "../../server/bots/coordinator.ts";
import { setupConfirmationCard, setupWelcomeCard } from "../../server/bots/setup-cards.ts";
import { createFeishuDeps, FeishuChannel, type FeishuDeps } from "../../server/channel/feishu/feishu-channel.ts";
import { loadLark, type LarkModule } from "../../server/channel/feishu/runtime-loader.ts";
import { resetReplyFollowUpStateForTest } from "../../server/channel/feishu/follow-up.ts";
import { isSettingsCommand } from "../../server/commands/settings.ts";
import { decorateReplyCards, renderReply, REPLY_DECORATION_HEADROOM_BYTES, replyCards } from "../../server/core/render.ts";
import { createMediaCapabilities } from "../../server/media/capabilities.ts";
import { createRoleRuntime, createRuntime } from "../../server/runtime.ts";
import type { PreferenceSource } from "../../server/settings/preferences.ts";
import { BotCatalogStore } from "../../server/store/bot-catalog.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import type { Locale } from "../../shared/settings.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { readJsonIfPresent } from "../helpers/wait.ts";

const managerAppId = "cli_0000000000002600";
const roleAppId = "cli_0000000000002601";
const verifiedAt = "2026-11-29T08:00:00.000Z";
const graphemes = new Intl.Segmenter("und", { granularity: "grapheme" });

const SAMPLE_CATALOG = [{
  provider: "antigravity",
  label: "Antigravity",
  enabled: true,
  status: "ready",
  modes: [
    { id: "default", label: "Ask" },
    { id: "full-access", label: "Full access" },
  ],
  models: [{
    id: "gemini-4-hydrogen",
    label: "Gemini 4 Hydrogen",
    isDefault: true,
    thinkingOptions: [{ id: "high", label: "High" }],
    defaultThinkingOptionId: "high",
  }],
}];

type FollowUpCall = { messageId: string; followUps: string[] };
type FileUploadCall = { fileType: string; fileName: string; bytes: Uint8Array };
type FileSendCall = { chatId: string; fileKey: string; uuid: string; replyToMessageId?: string; replyInThread?: boolean };
type CardSendCall = { receiveIdType: string; receiveId: string; card: Record<string, unknown>; uuid: string };

function prefsFor(locale: Locale): PreferenceSource {
  return {
    read: async () => ({ status: "ready", values: { locale } }),
    subscribe: () => () => {},
  } as unknown as PreferenceSource;
}

const larkSdk = await loadLark();

function attachMediaAndFollowUpSpy(
  lark: FakeLark,
  opts: {
    onPushFollowUp?: (call: FollowUpCall) => unknown | Promise<unknown>;
    onFileUpload?: (call: FileUploadCall) => unknown | Promise<unknown>;
    onFileSend?: (call: FileSendCall) => unknown | Promise<unknown>;
  } = {},
) {
  const followUps: FollowUpCall[] = [];
  const fileUploads: FileUploadCall[] = [];
  const fileSends: FileSendCall[] = [];
  const cards: CardSendCall[] = [];
  const baseDeps = lark.deps;
  let seq = 0;

  const deps: FeishuDeps = {
    ...baseDeps,
    createClient: (cred, signal, purpose) => {
      const baseClient = baseDeps.createClient(cred, signal, purpose);
      const origCreate = baseClient.im.v1.message.create;
      const dispatchMessage = async (req: {
        params: { receive_id_type: "chat_id" | "open_id" };
        data: { receive_id: string; msg_type: "interactive" | "text" | "image" | "file"; content: string; uuid: string };
      }) => {
        if (req.data.msg_type === "file") {
          const parsed = JSON.parse(req.data.content) as { file_key: string };
          const call: FileSendCall = { chatId: req.data.receive_id, fileKey: parsed.file_key, uuid: req.data.uuid };
          fileSends.push(call);
          if (opts.onFileSend) return await opts.onFileSend(call);
          return { code: 0, data: { message_id: `file-msg-${fileSends.length}` } };
        }
        if (req.params.receive_id_type === "open_id") {
          const card = JSON.parse(req.data.content) as Record<string, unknown>;
          cards.push({ receiveIdType: "open_id", receiveId: req.data.receive_id, card, uuid: req.data.uuid });
          return { code: 0, data: { message_id: `dm-card-${++seq}`, chat_id: "oc_owner_dm" } };
        }
        const res = await origCreate(req);
        if (req.data.msg_type === "interactive") {
          cards.push({
            receiveIdType: req.params.receive_id_type,
            receiveId: req.data.receive_id,
            card: JSON.parse(req.data.content) as Record<string, unknown>,
            uuid: req.data.uuid,
          });
        }
        return res;
      };
      baseClient.im.v1.file = {
        create: async ({ data }) => {
          const call: FileUploadCall = {
            fileType: data.file_type,
            fileName: data.file_name,
            bytes: new Uint8Array(data.file),
          };
          fileUploads.push(call);
          if (opts.onFileUpload) return await opts.onFileUpload(call);
          return { file_key: `file_key_${fileUploads.length}` };
        },
      };
      baseClient.im.v1.message.pushFollowUp = async ({ path, data }) => {
        const call: FollowUpCall = {
          messageId: path.message_id,
          followUps: data.follow_ups.map(item => item.content),
        };
        followUps.push(call);
        if (opts.onPushFollowUp) return await opts.onPushFollowUp(call);
        return { code: 0, msg: "success", data: {} };
      };
      if (purpose === "f7Card") {
        // Run f7Card / guarded media messages through real createFeishuDeps Axios wire guard.
        const http = axios.create({
          adapter: async config => {
            const data = JSON.parse(config.data);
            const replyMatch = typeof config.url === "string"
              ? /\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/.exec(config.url)
              : null;
            if (replyMatch && data.msg_type === "file") {
              const parsed = JSON.parse(data.content) as { file_key: string };
              const call: FileSendCall = {
                chatId: "",
                fileKey: parsed.file_key,
                uuid: data.uuid,
                replyToMessageId: replyMatch[1],
                replyInThread: data.reply_in_thread,
              };
              fileSends.push(call);
              const result = opts.onFileSend
                ? await opts.onFileSend(call)
                : { code: 0, data: { message_id: `file-reply-${fileSends.length}` } };
              return { status: 200, statusText: "OK", headers: {}, config, data: result };
            }
            const result = await dispatchMessage({ params: { receive_id_type: "chat_id" }, data });
            return { status: 200, statusText: "OK", headers: {}, config, data: result };
          },
        });
        http.interceptors.response.use(response =>
          (response.config as { $return_headers?: boolean }).$return_headers ? response : response.data,
        );
        class SpyClient {
          constructor(options: { httpInstance: { request(opts: object): Promise<unknown> } }) {
            baseClient.im.v1.message.create = ({ data }) => options.httpInstance.request({
              method: "POST", url: "/open-apis/im/v1/messages", data,
            });
            baseClient.im.v1.message.reply = ({ path, data }) => options.httpInstance.request({
              method: "POST", url: `/open-apis/im/v1/messages/${path.message_id}/reply`, data,
            });
            return baseClient as unknown as SpyClient;
          }
        }
        const sdk = { ...larkSdk, Client: SpyClient, defaultHttpInstance: http } as unknown as LarkModule;
        return createFeishuDeps(sdk).createClient(cred, signal, purpose);
      }
      baseClient.im.v1.message.create = dispatchMessage;
      return baseClient;
    },
  };
  return { deps, followUps, fileUploads, fileSends, cards };
}

function textEvent(opts: {
  id: string;
  chatId: string;
  chatType: "p2p" | "group";
  senderOpenId?: string;
  text: string;
  appId?: string;
  mentions?: unknown[];
}) {
  const raw = wireEvent({
    sender: { sender_id: { open_id: opts.senderOpenId ?? "creator" }, sender_type: "user" },
    message: {
      message_id: opts.id,
      chat_id: opts.chatId,
      chat_type: opts.chatType,
      message_type: "text",
      create_time: "1767225600000",
      content: JSON.stringify({ text: opts.text }),
      mentions: opts.mentions ?? [],
    },
  });
  return opts.appId ? { ...raw, header: { ...raw.header, app_id: opts.appId } } : raw;
}

function allTexts(card: unknown): string[] {
  const out: string[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (node && typeof node === "object") {
      const rec = node as Record<string, unknown>;
      if ((rec.tag === "plain_text" || rec.tag === "markdown") && typeof rec.content === "string") {
        out.push(rec.content);
      }
      Object.values(rec).forEach(walk);
    }
  };
  walk(card);
  return out;
}

function makeChineseReplyForPages(targetPages: number): string {
  // Each paragraph is ~300 bytes in UTF-8 (100 CJK chars), well under 60000 UTF-16 chars even at 5 pages.
  const para = "这是一段用于测试飞书长回复分页与超长文件转存的中文段落内容包含标点符号和数字编号一二三四五六七八九十零测试文本。\n\n";
  let text = para.repeat(50);
  while (renderReply(text, { foldCode: false }).length < targetPages) {
    text += para.repeat(20);
  }
  // Trim down if overshot
  while (renderReply(text, { foldCode: false }).length > targetPages && text.length > para.length) {
    text = text.slice(0, text.length - para.length);
  }
  return text;
}

async function waitUntil(cond: () => boolean | Promise<boolean>, timeoutMs = 10_000, label = "timeout") {
  const end = performance.now() + timeoutMs;
  while (performance.now() < end) {
    if (await cond()) return;
    await delay(15);
  }
  assert.fail(label);
}

async function seedRoleProvisionFixture(
  t: TestContext,
  opts: {
    locale?: Locale;
    cwd?: string;
    modeId?: string;
    name?: string;
    welcomeMessageId?: string;
    onPushFollowUp?: (call: FollowUpCall) => unknown | Promise<unknown>;
  } = {},
) {
  resetReplyFollowUpStateForTest();
  const root = await mkdtemp(join(tmpdir(), "p026z-prov-"));
  const legacyStorage = assembleStorage(root);
  await legacyStorage.secrets.write({ appId: managerAppId, appSecret: "manager-secret" });
  await legacyStorage.state.update(draft => {
    draft.f6AppId = managerAppId;
    draft.verifiedFeishuIdentity = { appId: managerAppId, openId: "manager-owner", verifiedAt };
  });
  await legacyStorage.close();

  const roleStorage = assembleStorage(root, roleAppId);
  await roleStorage.secrets.write({ appId: roleAppId, appSecret: "role-secret" });
  await roleStorage.state.update(draft => {
    draft.f6AppId = roleAppId;
    draft.verifiedFeishuIdentity = { appId: roleAppId, openId: "creator", verifiedAt };
  });
  await roleStorage.close();

  const cwd = opts.cwd ?? join(root, "bots", "研发助手-3ef3145f3f10ca0e9ee499ce7ba68ca1");
  await writeFile(join(root, "bot-dirs.v1.json"), JSON.stringify({
    version: 1,
    directories: [{ key: "w", name: "工作区", path: join(root, "work") }],
    autoCreateRoot: join(root, "bots"),
  }));

  const botName = opts.name ?? "研发助手";
  const catalog = new BotCatalogStore({ root });
  await catalog.update(state => {
    state.apps[roleAppId] = {
      appId: roleAppId,
      name: botName,
      description: "",
      enabled: true,
      origin: "register",
      managedBy: { appId: managerAppId, openId: "manager-owner" },
      target: { agentId: "role-agent", cwd, ownerOpenId: "creator", boundAt: verifiedAt },
    };
  });
  await catalog.close();

  const operations = new BotOperationsStore({ root });
  await operations.update(state => {
    state.operations.op1 = {
      id: "op1",
      appId: roleAppId,
      managerAppId,
      managerOwnerOpenId: "manager-owner",
      managerVerifiedAt: verifiedAt,
      phase: opts.welcomeMessageId ? "complete" : "connecting",
      formMessageId: "form-1",
      formChatId: "mgr-dm",
      confirmationMessageId: "confirm-1",
      name: botName,
      description: "",
      cwd,
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      ...(opts.modeId !== undefined ? { modeId: opts.modeId } : { modeId: "full-access" }),
      creatorOpenId: "creator",
      agentOwnerOpenId: "creator",
      plannedAgentId: "role-agent",
      nameCheckedAt: verifiedAt,
      ...(opts.welcomeMessageId ? { welcomeMessageId: opts.welcomeMessageId, welcomeChatId: "oc_owner_dm" } : {}),
    };
  });
  await operations.close();

  const managerLark = new FakeLark();
  const roleLark = new FakeLark();
  const managerSpy = attachMediaAndFollowUpSpy(managerLark);
  const roleSpy = attachMediaAndFollowUpSpy(roleLark, { onPushFollowUp: opts.onPushFollowUp });
  const clock = new FakeClock();
  const paseo = new FakePaseo(clock);
  paseo.receipts = true;
  const sentPrompts: string[] = [];

  const coordinator = createBotCoordinator({
    root,
    home: root,
    clock,
    statusCards: false,
    preferences: prefsFor(opts.locale ?? "zh-CN"),
    feishu: managerSpy.deps,
    feishuForApp: async appId => (appId === roleAppId ? roleSpy.deps : managerSpy.deps),
    claimApplication: async () => async () => {},
    connect: async () => paseo,
    botSettingsPort: {
      readCatalog: async () => SAMPLE_CATALOG,
      readConfig: async () => ({
        provider: "antigravity",
        model: "gemini-4-hydrogen",
        thinkingOptionId: "high",
        modeId: opts.modeId ?? "full-access",
        archived: false,
      }),
      supportsAgentConfigApply: () => true,
      applyAgentConfig: async () => undefined,
      setAgentModel: async () => {},
      setAgentThinkingOption: async () => undefined,
      setAgentMode: async () => undefined,
    },
    connectRole: async () => ({
      connected: () => true,
      close: async () => {},
      agent: {
        receiptsSupported: async () => true,
        snapshot: async () => ({ archived: false, busy: false }),
        tail: async () => ({ epoch: "e", seq: 0 }),
        submitted: async () => "missing",
        send: async (_id, text) => {
          sentPrompts.push(text);
          return "accepted";
        },
        permissions: async () => [],
        finalReply: async () => ({ kind: "reply", text: "好的，已收到。" }),
      },
    }),
  }, createRuntime);

  t.after(async () => {
    resetReplyFollowUpStateForTest();
    await coordinator.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  await coordinator.start();
  return { root, coordinator, roleLark, roleSpy, managerLark, sentPrompts, clock };
}

async function createRoleReplyFixture(
  t: TestContext,
  opts: {
    chatId: string;
    chatType: "p2p" | "group";
    locale?: Locale;
    replyText: string;
    privateMedia?: boolean;
    groupSendFileGrant?: boolean;
    statusCards?: boolean;
    onFileUpload?: (call: FileUploadCall) => unknown | Promise<unknown>;
    onFileSend?: (call: FileSendCall) => unknown | Promise<unknown>;
  },
) {
  resetReplyFollowUpStateForTest();
  const root = await mkdtemp(join(tmpdir(), "p026z-role-"));
  const storage = assembleStorage(root, roleAppId);
  await storage.secrets.write({ appId: roleAppId, appSecret: "role-secret" });
  await storage.state.update(draft => {
    draft.f6AppId = roleAppId;
    draft.verifiedFeishuIdentity = { appId: roleAppId, openId: "creator", verifiedAt };
    if (opts.chatType === "group") {
      draft.bindings.push({ chatId: opts.chatId, agentId: "role-agent", ownerOpenId: "creator", boundAt: verifiedAt });
    }
  });

  if (opts.groupSendFileGrant) {
    await mkdir(join(storage.sidecarRoot, "extensions"), { recursive: true });
    await writeFile(join(storage.sidecarRoot, "extensions", "capabilities.v1.json"), JSON.stringify({
      version: 1,
      appId: roleAppId,
      bindings: [{ bindingId: "b1", agentId: "role-agent", chatId: opts.chatId, boundAt: verifiedAt }],
      roleSlots: [],
      capabilities: [{ bindingId: "b1", capability: "send_file" }],
      routes: [],
      producers: [],
    }));
  }

  const lark = new FakeLark();
  const spy = attachMediaAndFollowUpSpy(lark, {
    onFileUpload: opts.onFileUpload,
    onFileSend: opts.onFileSend,
  });
  const clock = new FakeClock();

  const roleRuntime = createRoleRuntime(
    {
      appId: roleAppId,
      name: "研发助手",
      description: "",
      enabled: true,
      origin: "register",
      managedBy: { appId: managerAppId, openId: "manager-owner" },
      target: { agentId: "role-agent", cwd: root, ownerOpenId: "creator", boundAt: verifiedAt },
    },
    storage,
    {
      home: root,
      root,
      clock,
      statusCards: opts.statusCards ?? false,
      mediaLocale: () => opts.locale ?? "zh-CN",
      feishuForApp: async () => spy.deps,
      claimApplication: async () => async () => {},
      mediaCapabilitiesForApp: async () => createMediaCapabilities(storage.sidecarRoot),
      provisionedPrivateMedia: opts.privateMedia
        ? () => ({
          operationId: "op1",
          appId: roleAppId,
          agentId: "role-agent",
          ownerOpenId: "creator",
          welcomeChatId: opts.chatType === "p2p" ? opts.chatId : undefined,
        })
        : undefined,
      connectRole: async () => ({
        connected: () => true,
        close: async () => {},
        agent: {
          receiptsSupported: async () => true,
          snapshot: async () => ({ archived: false, busy: false }),
          agentInfo: async () => ({ archived: false, cwd: root }),
          tail: async () => ({ epoch: "e", seq: 0 }),
          submitted: async () => "missing",
          send: async () => "accepted",
          permissions: async () => [],
          finalReply: async () => ({ kind: "reply", text: opts.replyText }),
        },
      }),
    },
  );

  t.after(async () => {
    resetReplyFollowUpStateForTest();
    await roleRuntime.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  await roleRuntime.start(() => true);
  const statePath = join(storage.sidecarRoot, "state.json");
  const waitJobSettled = async (jobId: string) => {
    await waitUntil(async () => {
      const state = await readJsonIfPresent<{ jobs: Array<{ id: string; reply?: { state: string } | null }> }>(statePath);
      const job = state?.jobs.find(j => j.id === jobId);
      return job?.reply?.state === "sent" || job?.reply?.state === "failed";
    }, 15_000, `job ${jobId} did not settle`);
  };
  return { root, lark, spy, clock, roleRuntime, statePath, waitJobSettled };
}

// =========================================================================
// Z1 & Z2: Welcome card, bubbles, settings command, confirmation copy
// =========================================================================

test("P026-Z-01 新建机器人配置齐全：欢迎卡 5 行和 Z1 一致，并挂 3 个开场气泡", async t => {
  const f = await seedRoleProvisionFixture(t, { locale: "zh-CN", modeId: "full-access" });
  await waitUntil(() => f.roleSpy.cards.length === 1 && f.roleSpy.followUps.length === 1, 10_000, "welcome card and bubbles sent");

  const welcomeCard = f.roleSpy.cards[0].card;
  const body = (welcomeCard as { body: { elements: Array<{ text?: { content?: string } }> } }).body.elements[0]?.text?.content ?? "";
  assert.equal(body, [
    "你好，我是研发助手。",
    "模型：Antigravity · Gemini 4 Hydrogen · 目录：研发助手（自动新建） · 操作：直接执行",
    "直接给我发消息就行。拉我进群后，@我 提问，群里的人都能看到我的回复。",
    "发「设置」可以换模型，发「停止」可以停下正在做的事。",
    "我在你电脑上的 Paseo 里干活，电脑要开着。",
  ].join("\n"));

  assert.equal(f.roleSpy.followUps.length, 1);
  assert.deepEqual(f.roleSpy.followUps[0].followUps, [
    "看看目录里有什么",
    "你能帮我做什么？",
    "打开设置",
  ]);
});

test("P026-Z-02 拿不到目录：第 2 行省掉「目录：…」那段，不出现「未知」或 undefined", () => {
  const card = (setupWelcomeCard as (locale: Locale, name?: string, details?: { model?: string; directory?: string; mode?: string }) => unknown)(
    "zh-CN",
    "研发助手",
    { model: "Antigravity · Gemini 4 Hydrogen", mode: "每步先问我" },
  );
  const body = (card as { body: { elements: Array<{ text?: { content?: string } }> } }).body.elements[0]?.text?.content ?? "";
  const lines = body.split("\n");
  assert.equal(lines.length, 5);
  assert.equal(lines[0], "你好，我是研发助手。");
  assert.equal(lines[1], "模型：Antigravity · Gemini 4 Hydrogen · 操作：每步先问我");
  assert.equal(body.includes("目录："), false);
  assert.equal(body.includes("未知"), false);
  assert.equal(body.includes("undefined"), false);
});

test("P026-Z-03 点「打开设置」气泡：走「设置」命令路径，弹设置卡，不转给 agent", async t => {
  assert.equal(isSettingsCommand("打开设置"), true);
  assert.equal(isSettingsCommand("  打开设置 \n"), true);
  assert.equal(isSettingsCommand("Open settings"), true);
  assert.equal(isSettingsCommand("open settings"), true);
  assert.equal(isSettingsCommand("打开设置页面"), false);

  const f = await seedRoleProvisionFixture(t, { locale: "zh-CN", welcomeMessageId: "om_old_welcome" });
  const beforeCards = f.roleSpy.cards.length;
  await f.roleLark.invoke(textEvent({
    id: "om_bubble_settings",
    chatId: "oc_owner_dm",
    chatType: "p2p",
    text: "打开设置",
    appId: roleAppId,
  }));
  await waitUntil(() => f.roleSpy.cards.length > beforeCards, 5_000, "settings card sent");
  const settingsCard = f.roleSpy.cards.at(-1)!.card as { header?: { title?: { content?: string } } };
  assert.equal(settingsCard.header?.title?.content, "设置");
  assert.equal(f.sentPrompts.length, 0, "opening settings must not dispatch to agent");
});

test("P026-Z-04 点「看看目录里有什么」：作为一次提问发给 agent", async t => {
  const f = await seedRoleProvisionFixture(t, { locale: "zh-CN" });
  await waitUntil(() => f.roleSpy.followUps.length === 1, 10_000, "welcome follow-ups pushed");
  const bubbleText = f.roleSpy.followUps[0].followUps[0];
  assert.equal(bubbleText, "看看目录里有什么");

  await f.roleLark.invoke(textEvent({
    id: "om_bubble_browse",
    chatId: "oc_owner_dm",
    chatType: "p2p",
    text: bubbleText,
    appId: roleAppId,
  }));
  await waitUntil(() => f.sentPrompts.length === 1, 5_000, "prompt dispatched to agent");
  assert.ok(f.sentPrompts[0].includes("看看目录里有什么"));
});

test("P026-Z-05 气泡过期、重复点及旧欢迎卡：照 follow-up 现有规则处理", async t => {
  const warnings: unknown[][] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args); };
  t.after(() => { console.warn = origWarn; });

  // 1) pushFollowUp returns expired/rejected error -> logged once, welcome still completes.
  const f = await seedRoleProvisionFixture(t, {
    locale: "zh-CN",
    onPushFollowUp: async () => ({ code: 230099, msg: "message expired" }),
  });
  await waitUntil(() => f.roleSpy.followUps.length === 1, 10_000, "pushFollowUp attempted");
  await delay(50);
  const ops = await readJsonIfPresent<{ operations: Record<string, { phase: string; welcomeMessageId?: string }> }>(
    join(f.root, "bot-operations.v1.json"),
  );
  assert.equal(ops?.operations.op1?.phase, "complete", "follow-up rejection must not block completion");
  const followLogs = warnings.filter(w => (w[2] as Record<string, unknown> | undefined)?.operation === "reply.followUp");
  assert.equal(followLogs.length, 1, "follow-up error logged once via existing rule");

  // 2) Duplicate tap event with same message_id -> deduplicated (only 1 settings card).
  const beforeCards = f.roleSpy.cards.length;
  const dupEvent = textEvent({
    id: "om_dup_settings",
    chatId: "oc_owner_dm",
    chatType: "p2p",
    text: "打开设置",
    appId: roleAppId,
  });
  await f.roleLark.invoke(dupEvent);
  await f.roleLark.invoke(dupEvent);
  await waitUntil(() => f.roleSpy.cards.length === beforeCards + 1, 5_000, "first settings card sent");
  await delay(80);
  assert.equal(f.roleSpy.cards.length, beforeCards + 1, "duplicate tap must not send a second settings card");
});

test("P026-Z-06 新建确认卡：文案写实为 Z2 指定句子（中英文同步）", () => {
  const zhCard = setupConfirmationCard({
    locale: "zh-CN",
    operationId: "op-z6",
    url: "https://open.feishu.cn/page/launcher?user_code=Z6",
    expiresInSeconds: 600,
    name: "研发助手",
  });
  const zhTexts = allTexts(zhCard).join("\n");
  assert.ok(
    zhTexts.includes("点「去确认」，在打开的飞书页面上按提示点三次确认，看到「创建成功」后关掉页面，回到这里等一会儿。"),
    `unexpected zh-CN confirmation copy: ${zhTexts}`,
  );

  const enCard = setupConfirmationCard({
    locale: "en",
    operationId: "op-z6-en",
    url: "https://open.feishu.cn/page/launcher?user_code=Z6",
    expiresInSeconds: 600,
    name: "Dev Bot",
  });
  const enTexts = allTexts(enCard).join("\n");
  assert.match(enTexts, /three times/i);
});

// =========================================================================
// Z3 & Z5 & Z-16: Pagination labels, overflow re-pagination, summary, degradation
// =========================================================================

test("P026-Z-07 回复分 3 张：每张第一行有「（第 k 张，共 3 张）」，去掉标号后正文与原文逐字一致", () => {
  const text = makeChineseReplyForPages(3);
  const rawCards = renderReply(text, { foldCode: false }) as Array<{
    body: { elements: Array<{ tag: string; content: string }> };
  }>;
  assert.equal(rawCards.length, 3);
  const cards = decorateReplyCards(rawCards) as Array<{
    body: { elements: Array<{ tag: string; content: string }> };
    config: { summary?: { content: string } };
  }>;
  assert.equal(cards.length, 3);
  const stripped: string[] = [];
  for (let i = 0; i < cards.length; i++) {
    assert.equal(cards[i].body.elements.length, 1, "must stay single markdown element");
    assert.equal(cards[i].body.elements[0].tag, "markdown");
    const content = cards[i].body.elements[0].content;
    const expectedPrefix = `<font color='grey'>（第 ${i + 1} 张，共 3 张）</font>\n`;
    assert.ok(content.startsWith(expectedPrefix), `card ${i + 1} missing label prefix`);
    assert.ok(Buffer.byteLength(JSON.stringify(cards[i])) <= 18000 + REPLY_DECORATION_HEADROOM_BYTES);
    assert.equal(content.slice(expectedPrefix.length), rawCards[i].body.elements[0].content);
    stripped.push(content.slice(expectedPrefix.length));
  }
  assert.equal(stripped.join(""), text);
});

test("P026-Z-08 回复只有 1 张：没有分页标号，且设置 config.summary", () => {
  const text = "这是一条单卡回复，包含 `main` 分支说明。";
  const cards = decorateReplyCards(renderReply(text)) as Array<{
    body: { elements: Array<{ tag: string; content: string }> };
    config: { summary?: { content: string } };
  }>;
  assert.equal(cards.length, 1);
  assert.equal(cards[0].body.elements.length, 1);
  assert.equal(cards[0].body.elements[0].content, text);
  assert.equal(cards[0].body.elements[0].content.includes("第 1 张"), false);
  assert.equal(cards[0].config.summary?.content, "这是一条单卡回复，包含 main 分支说明。");
});

test("P026-Z-09 某张加标号后超限：装饰余量 512 字节内每张不超限，内容不丢不重", () => {
  const maxBytes = 600;
  const line = "甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉。\n";
  const text = line.repeat(24);
  const rawCards = renderReply(text, { maxBytes, foldCode: false }) as Array<{
    body: { elements: Array<{ tag: string; content: string }> };
  }>;
  const cards = decorateReplyCards(rawCards, { maxBytes }) as Array<{
    body: { elements: Array<{ tag: string; content: string }> };
    config: { summary?: { content: string } };
  }>;
  assert.equal(cards.length, rawCards.length);
  assert.ok(cards.length >= 2);
  const stripped: string[] = [];
  for (let i = 0; i < cards.length; i++) {
    const serializedBytes = Buffer.byteLength(JSON.stringify(cards[i]));
    assert.ok(serializedBytes <= maxBytes + REPLY_DECORATION_HEADROOM_BYTES, `card ${i + 1} bytes ${serializedBytes}`);
    assert.equal(cards[i].body.elements.length, 1);
    const content = cards[i].body.elements[0].content;
    const prefix = `<font color='grey'>（第 ${i + 1} 张，共 ${cards.length} 张）</font>\n`;
    assert.ok(content.startsWith(prefix), `card ${i + 1} must keep pagination label`);
    assert.ok(cards[i].config.summary?.content, `card ${i + 1} must have summary`);
    stripped.push(content.slice(prefix.length));
  }
  assert.equal(stripped.join(""), text);
});

test("P026-Z-15 回复开头有行内代码、加粗、链接：config.summary 去记号且不超 60 字，正文不变", () => {
  const shortText = "## 检查结果\n当前位于 `main` 分支，**构建通过**，详情见 [发布文档](https://example.test/doc)。\n\n第二段不会进入摘要。";
  const shortCards = decorateReplyCards(renderReply(shortText)) as Array<{
    body: { elements: Array<{ content: string }> };
    config: { summary?: { content: string } };
  }>;
  assert.equal(shortCards.length, 1);
  assert.equal(shortCards[0].body.elements[0].content, shortText, "body text must remain byte-for-byte unchanged");
  const shortSummary = shortCards[0].config.summary?.content ?? "";
  assert.ok(shortSummary.includes("main"), "inline code text must be kept");
  assert.ok(shortSummary.includes("构建通过"), "bold inner text must be kept");
  assert.ok(shortSummary.includes("发布文档"), "link label must be kept");
  assert.equal(/[`*#\[\]]/.test(shortSummary), false, `markdown markers must be stripped: ${shortSummary}`);
  assert.equal(shortSummary.includes("https://example.test"), false, "link url must be stripped");
  assert.equal(shortSummary.includes("第二段"), false, "only opening paragraph goes into summary");
  assert.ok([...graphemes.segment(shortSummary)].length <= 60);

  const longOpening = "这是一段超过六十个字的长开头，用来验证包含 `main` 与 **加粗** 和 [链接](https://example.test) 的超长首段在预览摘要中会被正确截断到最多六十个字并且以省略号结尾。";
  const longCards = decorateReplyCards(renderReply(longOpening)) as Array<{
    body: { elements: Array<{ content: string }> };
    config: { summary?: { content: string } };
  }>;
  assert.equal(longCards[0].body.elements[0].content, longOpening);
  const longSummary = longCards[0].config.summary?.content ?? "";
  assert.ok(longSummary.endsWith("…"), `truncated summary must end with …: ${longSummary}`);
  assert.equal([...graphemes.segment(longSummary)].length, 60);
  assert.equal(/[`*#\[\]]/.test(longSummary), false);
});

test("P026-Z-16 renderReply 与 22c6b917 完全一致，decorateReplyCards 在 maxBytes+512 内独立装饰", () => {
  const overhead = Buffer.byteLength(JSON.stringify(renderReply("")[0]));
  const tiny1 = renderReply("11111\n\n2\n33333", { maxBytes: overhead + 12 }) as Array<{
    body: { elements: Array<{ content: string }> };
    config: { summary?: { content: string } };
  }>;
  assert.deepEqual(tiny1.map(c => c.body.elements[0].content), ["11111\n\n", "2\n33333"]);
  assert.equal(tiny1[0].config.summary, undefined);
  assert.equal(tiny1[1].config.summary, undefined);

  const tiny2 = renderReply("aaaa\nbbbbbb", { maxBytes: overhead + 8 }) as Array<{
    body: { elements: Array<{ content: string }> };
    config: { summary?: { content: string } };
  }>;
  assert.deepEqual(tiny2.map(c => c.body.elements[0].content), ["aaaa\n", "bbbbbb"]);
  assert.equal(tiny2[0].config.summary, undefined);

  // Decorated cards include summary within maxBytes + 512 headroom.
  const decorated = decorateReplyCards(renderReply("11111\n\n2\n33333")) as Array<{
    config: { summary?: { content: string } };
  }>;
  assert.equal(decorated[0].config.summary?.content, "11111");
});

// =========================================================================
// Z4: 4+ pages long reply -> card 1 -> .md file -> patch card 1 & 3 outcomes
// =========================================================================

test("P026-Z-10 回复分 5 张、私聊、能发文件：先发首卡、再发 .md 文件并原地改尾注，内容逐字一致，状态卡不泄正文", async t => {
  const replyText = makeChineseReplyForPages(5);
  assert.equal(renderReply(replyText, { foldCode: false }).length, 5);

  const f = await createRoleReplyFixture(t, {
    chatId: "oc_dm_z10",
    chatType: "p2p",
    replyText,
    privateMedia: true,
    statusCards: true,
  });

  await f.lark.invoke(textEvent({
    id: "om_z10",
    chatId: "oc_dm_z10",
    chatType: "p2p",
    text: "请输出长报告",
    appId: roleAppId,
  }));
  await f.waitJobSettled("om_z10");

  const replyCardsSent = f.spy.cards.filter(c => c.uuid.startsWith("om_z10:"));
  assert.equal(replyCardsSent.length, 1, "must send only 1 reply card");
  const patchedReply = f.lark.patched.find(p => allTexts(p.card).join("\n").includes("全文较长，完整内容在下面的文件里。"));
  assert.ok(patchedReply, "first card must be patched in place with Z4 file hint");
  assert.equal(allTexts(patchedReply.card).join("\n").includes("（第 1 张"), false, "patched card must not keep multi-card label");

  assert.equal(f.spy.fileUploads.length, 1, "must upload exactly 1 .md file");
  assert.match(f.spy.fileUploads[0].fileName, /^回复全文-\d{4}\.md$/);
  assert.equal(Buffer.from(f.spy.fileUploads[0].bytes).toString("utf8"), replyText, "file content must match original reply verbatim");

  assert.equal(f.spy.fileSends.length, 1, "must send exactly 1 file message");
  assert.equal(f.spy.fileSends[0].chatId, "oc_dm_z10");
  assert.equal(f.spy.fileSends[0].fileKey, "file_key_1");

  // L-FORMAL-REPLY-ONE-SCANNER: status card must not contain formal reply text.
  const statusPayloads = JSON.stringify(f.lark.cardkitCalls);
  assert.equal(statusPayloads.includes("测试飞书长回复分页"), false, "status card must not leak formal reply body");
});

test("P026-Z-11 同 Z-10，文件发送失败：退回 5 张多卡分页", async t => {
  const replyText = makeChineseReplyForPages(5);
  const f = await createRoleReplyFixture(t, {
    chatId: "oc_dm_z11",
    chatType: "p2p",
    replyText,
    privateMedia: true,
    onFileSend: async () => ({ code: 230002, msg: "rejected" }),
  });

  await f.lark.invoke(textEvent({
    id: "om_z11",
    chatId: "oc_dm_z11",
    chatType: "p2p",
    text: "请输出长报告",
    appId: roleAppId,
  }));
  await f.waitJobSettled("om_z11");

  const replyCardsSent = f.spy.cards.filter(c => c.uuid.startsWith("om_z11:"));
  assert.equal(replyCardsSent.length, 5, "failed file send must fall back to 5 paginated cards");
  assert.equal(f.lark.patched.length, 0, "failed file send must not patch card 1 with file footer");
  for (let i = 0; i < 5; i++) {
    const body = (replyCardsSent[i].card as { body: { elements: Array<{ content: string }> } }).body.elements[0].content;
    assert.ok(body.startsWith(`<font color='grey'>（第 ${i + 1} 张，共 5 张）</font>\n`));
  }

  // Also verify upload failure (im.v1.file.create rejected) falls back to 5 paginated cards cleanly.
  const fUploadFail = await createRoleReplyFixture(t, {
    chatId: "oc_dm_z11_upload",
    chatType: "p2p",
    replyText,
    privateMedia: true,
    onFileUpload: async () => ({ code: 234001, msg: "upload rejected" }),
  });
  await fUploadFail.lark.invoke(textEvent({
    id: "om_z11_up",
    chatId: "oc_dm_z11_upload",
    chatType: "p2p",
    text: "请输出长报告",
    appId: roleAppId,
  }));
  await fUploadFail.waitJobSettled("om_z11_up");
  assert.equal(fUploadFail.spy.fileSends.length, 0, "rejected upload must not attempt file message send");
  assert.equal(fUploadFail.spy.cards.filter(c => c.uuid.startsWith("om_z11_up:")).length, 5);
});

test("P026-Z-12 同 Z-10，文件发送结果不确定：首卡原地改 Z4 不确定提示，没有多卡，不重发", async t => {
  const replyText = makeChineseReplyForPages(5);
  const f = await createRoleReplyFixture(t, {
    chatId: "oc_dm_z12",
    chatType: "p2p",
    replyText,
    privateMedia: true,
    onFileSend: async () => { throw new Error("socket hang up"); },
  });

  await f.lark.invoke(textEvent({
    id: "om_z12",
    chatId: "oc_dm_z12",
    chatType: "p2p",
    text: "请输出长报告",
    appId: roleAppId,
  }));
  await f.waitJobSettled("om_z12");
  await delay(60);

  const replyCardsSent = f.spy.cards.filter(c => c.uuid.startsWith("om_z12:"));
  assert.equal(replyCardsSent.length, 1, "uncertain file send must emit only the first card, never multi-cards");
  const patchedUncertain = f.lark.patched.find(p =>
    allTexts(p.card).join("\n").includes("完整内容的文件可能没发出去，可以让我再发一次。"),
  );
  assert.ok(patchedUncertain, "first card must be patched in place with Z4 uncertain footer");
  assert.equal(f.spy.fileUploads.length, 1, "must not re-upload file");
  assert.equal(f.spy.fileSends.length, 1, "must not resend file");
});

test("P026-Z-13 群里没有发文件授权、回复分 5 张：直接多卡分页，不尝试发文件", async t => {
  const replyText = makeChineseReplyForPages(5);
  const f = await createRoleReplyFixture(t, {
    chatId: "oc_group_z13",
    chatType: "group",
    replyText,
    privateMedia: true,
    groupSendFileGrant: false,
  });

  await f.lark.invoke(textEvent({
    id: "om_z13",
    chatId: "oc_group_z13",
    chatType: "group",
    text: "@_bot 请输出长报告",
    mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
    appId: roleAppId,
  }));
  await f.waitJobSettled("om_z13");

  assert.equal(f.spy.fileUploads.length, 0, "must not attempt file upload without group send_file grant");
  assert.equal(f.spy.fileSends.length, 0, "must not attempt file send without group send_file grant");
  const replyCardsSent = f.spy.cards.filter(c => c.uuid.startsWith("om_z13:"));
  assert.equal(replyCardsSent.length, 5, "must deliver 5 paginated cards directly");

  // Positive control: group WITH send_file grant sends 1 card + 1 file.
  const fGranted = await createRoleReplyFixture(t, {
    chatId: "oc_group_z13_ok",
    chatType: "group",
    replyText,
    privateMedia: false,
    groupSendFileGrant: true,
  });
  await fGranted.lark.invoke(textEvent({
    id: "om_z13_ok",
    chatId: "oc_group_z13_ok",
    chatType: "group",
    text: "@_bot 请输出长报告",
    mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
    appId: roleAppId,
  }));
  await fGranted.waitJobSettled("om_z13_ok");
  assert.equal(fGranted.spy.fileUploads.length, 1, "group with send_file grant should upload .md file");
  assert.equal(fGranted.spy.fileSends.length, 1, "group with send_file grant should send .md file");
  assert.equal(fGranted.spy.fileSends[0].replyToMessageId, "om_z13_ok", "group file message must reply in same thread");
  assert.equal(fGranted.spy.fileSends[0].replyInThread, true, "group file message must preserve replyInThread");
  assert.equal(fGranted.spy.cards.filter(c => c.uuid.startsWith("om_z13_ok:")).length, 1);
});

test("P026-Z-14 回复分 3 张：照多卡分页（Z3），不发文件", async t => {
  const replyText = makeChineseReplyForPages(3);
  assert.equal(renderReply(replyText, { foldCode: false }).length, 3);

  const f = await createRoleReplyFixture(t, {
    chatId: "oc_dm_z14",
    chatType: "p2p",
    replyText,
    privateMedia: true,
  });

  await f.lark.invoke(textEvent({
    id: "om_z14",
    chatId: "oc_dm_z14",
    chatType: "p2p",
    text: "请输出三页回复",
    appId: roleAppId,
  }));
  await f.waitJobSettled("om_z14");

  assert.equal(f.spy.fileUploads.length, 0, "3-page reply must not upload file");
  assert.equal(f.spy.fileSends.length, 0, "3-page reply must not send file");
  const replyCardsSent = f.spy.cards.filter(c => c.uuid.startsWith("om_z14:"));
  assert.equal(replyCardsSent.length, 3);
  for (let i = 0; i < 3; i++) {
    const body = (replyCardsSent[i].card as { body: { elements: Array<{ content: string }> } }).body.elements[0].content;
    assert.ok(body.startsWith(`<font color='grey'>（第 ${i + 1} 张，共 3 张）</font>\n`));
  }
});

test("P026-Z-17 内存态丢失（重启后恢复 pending 长回复）与旧单应用路径正常降级，不报错不卡住", async t => {
  const replyText = makeChineseReplyForPages(5);
  const root = await mkdtemp(join(tmpdir(), "p026z-legacy-"));
  const storage = assembleStorage(root);
  const appId = "cli_0000000000002699";
  await storage.secrets.write({ appId, appSecret: "legacy-secret" });
  const clock = new FakeClock();
  const boundAt = clock.now();
  await storage.state.update(draft => {
    draft.bindings.push({ chatId: "oc_legacy_dm", agentId: "agent-legacy", ownerOpenId: "creator", boundAt });
    // Seed a restarted job with cardsSent: 2 (mid-multicard from before restart -> must resume cards 3..5 without switching to file).
    draft.jobs.push({
      id: "om_restarted_mid",
      chatId: "oc_legacy_dm",
      agentId: "agent-legacy",
      text: "resume",
      createdAt: boundAt,
      dispatch: "sent",
      after: { epoch: "e1", seq: 0 },
      reply: { text: replyText, state: "pending", attempts: 0, cardsSent: 2, nextAt: boundAt, code: null, messageId: "om_prev", outcome: "reply" },
      card: null,
      boundAt,
      appId,
      ownerOpenId: "creator",
    });
  });
  await storage.close();

  await mkdir(join(root, "extensions"), { recursive: true });
  await writeFile(join(root, "extensions", "capabilities.v1.json"), JSON.stringify({
    version: 1,
    appId,
    bindings: [{ bindingId: "b-leg", agentId: "agent-legacy", chatId: "oc_legacy_dm", boundAt }],
    roleSlots: [],
    capabilities: [{ bindingId: "b-leg", capability: "send_file" }],
    routes: [],
    producers: [],
  }));

  const lark = new FakeLark();
  const spy = attachMediaAndFollowUpSpy(lark);
  const paseo = new FakePaseo(clock);
  paseo.receipts = true;
  paseo.response = replyText;
  const mediaCapabilities = createMediaCapabilities(root);

  const runtime = createRuntime({
    home: root,
    root,
    clock,
    preferences: prefsFor("zh-CN"),
    statusCards: false,
    mediaCapabilities,
    connect: async () => paseo,
    channel: cred => new FeishuChannel(cred, spy.deps),
  });
  t.after(async () => {
    await runtime.stop();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  await runtime.start();

  const statePath = join(root, "state.json");
  // 1) Restarted mid-pagination job resumes remaining cards 2..4 cleanly without touching file upload.
  await waitUntil(async () => {
    clock.advance(0);
    const state = await readJsonIfPresent<{ jobs: Array<{ id: string; reply?: { state: string } | null }> }>(statePath);
    return state?.jobs.find(j => j.id === "om_restarted_mid")?.reply?.state === "sent";
  }, 10_000, "restarted job settled");
  assert.equal(spy.fileUploads.length, 0, "resumed mid-multicard job must not switch to file mode");
  assert.equal(spy.cards.filter(c => c.uuid.startsWith("om_restarted_mid:")).length, 3);

  // 2) Fresh 5-page reply on legacy runtime with send_file grant uses Z4 first card + .md file.
  await lark.invoke(textEvent({
    id: "om_legacy_fresh",
    chatId: "oc_legacy_dm",
    chatType: "p2p",
    text: "请输出长报告",
    appId,
  }));
  await waitUntil(async () => {
    clock.advance(0);
    const state = await readJsonIfPresent<{ jobs: Array<{ id: string; reply?: { state: string } | null }> }>(statePath);
    return state?.jobs.find(j => j.id === "om_legacy_fresh")?.reply?.state === "sent";
  }, 10_000, "fresh legacy job settled");
  assert.equal(spy.fileUploads.length, 1);
  assert.equal(spy.fileSends.length, 1);
  assert.equal(spy.cards.filter(c => c.uuid.startsWith("om_legacy_fresh:")).length, 1);
});
