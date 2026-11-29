import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import axios from "axios";
import { createFeishuDeps, type FeishuDeps } from "../../server/channel/feishu/feishu-channel.ts";
import { loadLark, type LarkModule } from "../../server/channel/feishu/runtime-loader.ts";
import { createBotCoordinator } from "../../server/bots/coordinator.ts";
import { createRuntime } from "../../server/runtime.ts";
import { BotCatalogStore } from "../../server/store/bot-catalog.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { GCapabilitiesV1Schema } from "../../shared/g-common.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { PNG, TEXT } from "../g/media/media-support.ts";

const managerAppId = "cli_0000000000000910";
const roleAppId = "cli_0000000000000911";
const verifiedAt = "2026-11-27T15:00:00.000Z";
const lark = await loadLark();

async function waitUntil(condition: () => boolean | Promise<boolean>, timeoutMs: number, label: string) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await condition()) return;
    await delay(15);
  }
  assert.fail(label);
}

type OutboundMsg = { receiveIdType: string; receiveId: string; msgType: string; content: Record<string, unknown>; uuid: string };

function createRoleMediaFeishu(base: FakeLark, resources: Record<string, { bytes: Uint8Array; contentType: string }>) {
  const resourceReads: { messageId: string; fileKey: string; type: string }[] = [];
  const fileUploads: { fileName: string; bytes: Uint8Array }[] = [];
  const outboundMessages: OutboundMsg[] = [];
  const baseDeps = base.deps;

  const deps: FeishuDeps = {
    ...baseDeps,
    supportsStopGuard: true,
    createClient(cred, signal, purpose) {
      const inner = baseDeps.createClient(cred, signal, purpose);
      const http = axios.create({
        adapter: async config => {
          const parsedData = JSON.parse(config.data);
          const receiveIdType = (config.params?.receive_id_type as string | undefined) ?? "chat_id";
          outboundMessages.push({
            receiveIdType,
            receiveId: parsedData.receive_id,
            msgType: parsedData.msg_type,
            content: JSON.parse(parsedData.content),
            uuid: parsedData.uuid,
          });
          if (parsedData.msg_type === "interactive") {
            base.sent.push({ chatId: parsedData.receive_id, card: JSON.parse(parsedData.content), uuid: parsedData.uuid });
          }
          return {
            status: 200, statusText: "OK", headers: {}, config,
            data: { code: 0, data: { message_id: `msg-${outboundMessages.length}`, chat_id: parsedData.receive_id } },
          };
        },
      });
      http.interceptors.response.use(response => response.data);

      class RoleClient {
        request = inner.request;
        cardkit = inner.cardkit;
        im = {
          v1: {
            ...inner.im.v1,
            message: {
              create: ({ params, data }: { params: { receive_id_type: string }; data: Record<string, unknown> }) =>
                http.request({ method: "POST", url: "/open-apis/im/v1/messages", params, data }),
              patch: inner.im.v1.message.patch,
            },
            messageResource: {
              get: async ({ path, params }: { path: { message_id: string; file_key: string }; params: { type: string } }) => {
                resourceReads.push({ messageId: path.message_id, fileKey: path.file_key, type: params.type });
                const hit = resources[`${path.message_id}:${path.file_key}:${params.type}`];
                if (!hit) throw Object.assign(new Error("not found"), { response: { status: 404, data: { code: 234001 } } });
                return {
                  headers: { "content-type": hit.contentType, "content-length": String(hit.bytes.length) },
                  getReadableStream: () => Readable.from([Buffer.from(hit.bytes)]),
                };
              },
            },
            file: {
              create: async ({ data }: { data: { file_name: string; file: Buffer } }) => {
                fileUploads.push({ fileName: data.file_name, bytes: new Uint8Array(data.file) });
                return { file_key: `file-key-${fileUploads.length}` };
              },
            },
          },
        };
        constructor() {
          return this;
        }
      }
      const sdk = { ...lark, Client: RoleClient, defaultHttpInstance: http } as unknown as LarkModule;
      return createFeishuDeps(sdk).createClient(cred, signal, purpose);
    },
  };

  return { deps, resourceReads, fileUploads, outboundMessages };
}

async function seedCompletedProvisionBot(root: string, options: {
  phase?: "complete" | "sending_welcome";
  origin?: "register" | "import";
  agentId?: string;
  ownerOpenId?: string;
  groupChatId?: string;
  capabilities?: unknown;
} = {}) {
  const phase = options.phase ?? "complete";
  const origin = options.origin ?? "register";
  const agentId = options.agentId ?? "role-agent-1";
  const ownerOpenId = options.ownerOpenId ?? "creator";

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
    draft.verifiedFeishuIdentity = { appId: roleAppId, openId: ownerOpenId, verifiedAt };
    if (options.groupChatId) {
      draft.bindings.push({ chatId: options.groupChatId, agentId, ownerOpenId, boundAt: verifiedAt });
      draft.roleSessions = [{ chatId: options.groupChatId, generation: "gen-grp-1", active: true }];
    }
  });
  await roleStorage.close();

  if (options.capabilities) {
    const parsed = GCapabilitiesV1Schema.parse(options.capabilities);
    const extDir = join(root, "apps", roleAppId, "extensions");
    await mkdir(extDir, { recursive: true });
    await writeFile(join(extDir, "capabilities.v1.json"), JSON.stringify(parsed));
  }

  const catalog = new BotCatalogStore({ root });
  await catalog.update(state => {
    state.apps[roleAppId] = {
      appId: roleAppId,
      name: "DM Media Bot",
      description: "",
      enabled: true,
      origin,
      managedBy: { appId: managerAppId, openId: "manager-owner" },
      target: { agentId, cwd: root, ownerOpenId, boundAt: verifiedAt },
    };
  });
  await catalog.close();

  if (origin === "register") {
    const operations = new BotOperationsStore({ root });
    await operations.update(state => {
      state.operations["op-provision-1"] = {
        id: "op-provision-1",
        managerAppId,
        managerOwnerOpenId: "manager-owner",
        managerVerifiedAt: verifiedAt,
        formMessageId: "form-1",
        formChatId: "mgr-dm",
        confirmationMessageId: "confirm-1",
        phase,
        name: "DM Media Bot",
        description: "",
        provider: "antigravity",
        model: "gemini-4-hydrogen",
        cwd: root,
        appId: roleAppId,
        creatorOpenId: ownerOpenId,
        plannedAgentId: agentId,
        agentOwnerOpenId: ownerOpenId,
        welcomeUuid: "11111111-1111-4111-8111-111111111111",
        welcomeStartedAt: verifiedAt,
        ...(phase === "complete" ? { welcomeMessageId: "welcome-msg-1" } : {}),
      };
    });
    await operations.close();
  }
}

test("P019-续接1-01 completed provisioned bot accepts owner DM image/file and supports send_file back to creator DM without capabilities.v1.json", async t => {
  const root = await mkdtemp(join(tmpdir(), "p019-c1-01-"));
  await seedCompletedProvisionBot(root, { phase: "complete", origin: "register" });
  await writeFile(join(root, "outbound-report.txt"), "hello creator dm");

  const managerLark = new FakeLark();
  const roleLark = new FakeLark();
  const roleFake = createRoleMediaFeishu(roleLark, {
    "dm-img-1:img_key_1:image": { bytes: PNG, contentType: "image/png" },
    "dm-file-1:file_key_1:file": { bytes: TEXT, contentType: "text/plain" },
  });

  const uploadedToAgent: { fileName: string; mimeType: string; bytes: Uint8Array }[] = [];
  const sentToAgent: { agentId: string; text: string; files: unknown[] }[] = [];
  let coordinator: ReturnType<typeof createBotCoordinator> | undefined;
  t.after(async () => {
    await coordinator?.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  coordinator = createBotCoordinator({
    root, home: root, clock: new FakeClock(), statusCards: false,
    feishu: managerLark.deps,
    feishuForApp: async () => roleFake.deps,
    claimApplication: async () => async () => {},
    connect: async () => new FakePaseo(new FakeClock()),
    connectRole: async () => ({
      connected: () => true,
      close: async () => {},
      uploadFile: async input => {
        uploadedToAgent.push({ fileName: input.fileName, mimeType: input.mimeType, bytes: new Uint8Array(input.bytes) });
        return {
          kind: "uploaded",
          file: { id: `up-${uploadedToAgent.length}`, fileName: input.fileName, mimeType: input.mimeType, size: input.bytes.length, path: `/tmp/${input.fileName}` },
        };
      },
      agent: {
        receiptsSupported: async () => true,
        snapshot: async () => ({ archived: false, busy: false }),
        agentInfo: async () => ({ archived: false, cwd: root }),
        tail: async () => ({ epoch: "e", seq: 0 }),
        send: async (agentId, text, _key, _sig, files) => {
          sentToAgent.push({ agentId, text, files: files ?? [] });
          return "accepted";
        },
        permissions: async () => [],
        finalReply: async () => ({ kind: "reply", text: "received" }),
      },
    }),
  }, createRuntime);

  await coordinator.start();
  await waitUntil(() => coordinator!.status(roleAppId)?.connection === "ready", 3000, "role ready");

  // 1. Owner sends an image and a file in private DM ("dm-creator") without any capabilities.v1.json.
  const emitDm = (messageId: string, messageType: "image" | "file", content: object) => {
    const raw = wireEvent({
      sender: { sender_type: "user", sender_id: { open_id: "creator" } },
      message: {
        message_id: messageId, chat_id: "dm-creator", chat_type: "p2p", message_type: messageType,
        content: JSON.stringify(content), mentions: [], create_time: String(Date.now()),
      },
    });
    return roleLark.emit({ ...raw, header: { ...raw.header, app_id: roleAppId, event_id: "ev-" + messageId } });
  };

  await emitDm("dm-img-1", "image", { image_key: "img_key_1" });
  await emitDm("dm-file-1", "file", { file_key: "file_key_1", file_name: "spec.txt" });

  await waitUntil(() => sentToAgent.length === 2, 3000, "owner DM image and file delivered to agent");
  assert.equal(roleFake.resourceReads.length, 2);
  assert.equal(uploadedToAgent.length, 2);
  assert.deepEqual(Array.from(uploadedToAgent[0].bytes), Array.from(PNG));
  assert.equal(uploadedToAgent[1].fileName, "spec.txt");
  assert.deepEqual(Array.from(uploadedToAgent[1].bytes), Array.from(TEXT));
  assert.equal((sentToAgent[0].files as { id: string }[]).length, 1);
  assert.equal((sentToAgent[1].files as { id: string }[]).length, 1);

  // 2. Agent sends a file back to the creator's DM via feishu_bots_send_file.
  await waitUntil(() => coordinator!.mediaToolsFor("role-agent-1").length === 1, 2000, "send_file tool granted for creator DM");
  const tools = coordinator.mediaToolsFor("role-agent-1");
  const tool = tools[0];
  const res = await tool.execute(
    tool.input.parse({ requestId: "12345678-9abc-4def-8abc-123456789abc", relativePath: "outbound-report.txt" }),
    { agent: { id: "role-agent-1" }, signal: new AbortController().signal },
  );
  assert.equal((res.structuredContent as { status: string }).status, "confirmed");
  assert.equal(roleFake.fileUploads.length, 1);
  assert.equal(roleFake.fileUploads[0].fileName, "outbound-report.txt");
  const sentFile = roleFake.outboundMessages.find(m => m.msgType === "file");
  assert.ok(sentFile, "expected file message posted to Feishu");
  assert.equal(sentFile.receiveId, "dm-creator");
  assert.equal(sentFile.receiveIdType, "chat_id");
});

test("P019-续接1-02 creator DM grant stays private while the owner can attach group media after mentioning the bot", async t => {
  const root = await mkdtemp(join(tmpdir(), "p019-c1-02-"));
  await seedCompletedProvisionBot(root, { phase: "complete", origin: "register", groupChatId: "oc_undeclared_grp" });
  await writeFile(join(root, "grp-secret.txt"), "do not leak");

  const managerLark = new FakeLark();
  const roleLark = new FakeLark();
  const roleFake = createRoleMediaFeishu(roleLark, {
    "dm-ok:img_ok:image": { bytes: PNG, contentType: "image/png" },
    "grp-img-1:img_grp:image": { bytes: PNG, contentType: "image/png" },
  });

  const sentToAgent: { text: string; files: unknown[] }[] = [];
  let coordinator: ReturnType<typeof createBotCoordinator> | undefined;
  t.after(async () => {
    await coordinator?.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  coordinator = createBotCoordinator({
    root, home: root, clock: new FakeClock(), statusCards: false,
    feishu: managerLark.deps,
    feishuForApp: async () => roleFake.deps,
    claimApplication: async () => async () => {},
    connect: async () => new FakePaseo(new FakeClock()),
    connectRole: async () => ({
      connected: () => true,
      close: async () => {},
      uploadFile: async input => ({
        kind: "uploaded",
        file: { id: "up-1", fileName: input.fileName, mimeType: input.mimeType, size: input.bytes.length, path: "/tmp/1" },
      }),
      agent: {
        receiptsSupported: async () => true,
        snapshot: async () => ({ archived: false, busy: false }),
        agentInfo: async () => ({ archived: false, cwd: root }),
        tail: async () => ({ epoch: "e", seq: 0 }),
        send: async (_agentId, text, _key, _sig, files) => {
          sentToAgent.push({ text, files: files ?? [] });
          return "accepted";
        },
        permissions: async () => [],
        finalReply: async () => ({ kind: "reply", text: "ok" }),
      },
    }),
  }, createRuntime);

  await coordinator.start();
  await waitUntil(() => coordinator!.status(roleAppId)?.connection === "ready", 3000, "role ready");

  // 1. Non-owner sends image in private DM -> completely silent reject, zero download/upload/notice.
  const nonOwnerDm = wireEvent({
    sender: { sender_type: "user", sender_id: { open_id: "stranger" } },
    message: {
      message_id: "dm-stranger", chat_id: "dm-stranger-chat", chat_type: "p2p", message_type: "image",
      content: JSON.stringify({ image_key: "img_stranger" }), mentions: [], create_time: String(Date.now()),
    },
  });
  await roleLark.emit({ ...nonOwnerDm, header: { ...nonOwnerDm.header, app_id: roleAppId, event_id: "ev-stranger" } });
  await delay(50);
  assert.equal(roleFake.resourceReads.length, 0);
  assert.equal(roleLark.sent.length, 0);

  // 2. Owner sends a group image without a mention. It stays pending until the next question.
  const grpImg = wireEvent({
    sender: { sender_type: "user", sender_id: { open_id: "creator" } },
    message: {
      message_id: "grp-img-1", chat_id: "oc_undeclared_grp", chat_type: "group", message_type: "image",
      content: JSON.stringify({ image_key: "img_grp" }), mentions: [], create_time: String(Date.now()),
    },
  });
  await roleLark.emit({ ...grpImg, header: { ...grpImg.header, app_id: roleAppId, event_id: "ev-grp-img" } });
  assert.equal(roleLark.sent.length, 0);
  assert.equal(roleFake.resourceReads.length, 0);
  assert.equal(sentToAgent.length, 0);

  // 3. Even if creator DM already happened, a group turn cannot use DM grant to send_file (tool rejected & not granted).
  const creatorDmImg = wireEvent({
    sender: { sender_type: "user", sender_id: { open_id: "creator" } },
    message: {
      message_id: "dm-ok", chat_id: "dm-creator", chat_type: "p2p", message_type: "image",
      content: JSON.stringify({ image_key: "img_ok" }), mentions: [], create_time: String(Date.now()),
    },
  });
  await roleLark.emit({ ...creatorDmImg, header: { ...creatorDmImg.header, app_id: roleAppId, event_id: "ev-dm-ok" } });
  await waitUntil(() => sentToAgent.length === 1 && coordinator!.mediaToolsFor("role-agent-1").length === 1, 3000, "dm ok");
  const dmTool = coordinator.mediaToolsFor("role-agent-1")[0];

  // Now owner starts a turn in the undeclared group.
  const grpText = wireEvent({
    sender: { sender_type: "user", sender_id: { open_id: "creator" } },
    message: {
      message_id: "grp-txt-1", chat_id: "oc_undeclared_grp", chat_type: "group", message_type: "text",
      content: JSON.stringify({ text: "@_bot send file" }),
      mentions: [{ key: "@_bot", name: "Bot", id: { open_id: "bot" } }],
      create_time: String(Date.now()),
    },
  });
  await roleLark.emit({ ...grpText, header: { ...grpText.header, app_id: roleAppId, event_id: "ev-grp-txt" } });
  await waitUntil(() => sentToAgent.length === 2, 3000, "group turn dispatched");
  assert.equal(sentToAgent[1].files.length, 1);
  assert.deepEqual(roleFake.resourceReads.at(-1), { messageId: "grp-img-1", fileKey: "img_grp", type: "image" });
  assert.equal(coordinator.mediaToolsFor("role-agent-1").length, 0, "group turn must not expose send_file without declaration");
  const grpAttempt = await dmTool.execute(
    dmTool.input.parse({ requestId: "22345678-9abc-4def-8abc-123456789abc", relativePath: "grp-secret.txt" }),
    { agent: { id: "role-agent-1" }, signal: new AbortController().signal },
  );
  assert.equal((grpAttempt.structuredContent as { status: string }).status, "rejected");
  assert.equal((grpAttempt.structuredContent as { code: string }).code, "G_NOT_AUTHORIZED");
  assert.equal(roleFake.fileUploads.length, 0);
});

test("P019-续接1-02b provisioned bot with explicit group capabilities.v1.json still allows group inbound & outbound media", async t => {
  const root = await mkdtemp(join(tmpdir(), "p019-c1-02b-"));
  await seedCompletedProvisionBot(root, {
    phase: "complete", origin: "register", groupChatId: "oc_declared_grp",
    capabilities: {
      version: 1, appId: roleAppId,
      bindings: [{ bindingId: "grp", agentId: "role-agent-1", chatId: "oc_declared_grp", boundAt: verifiedAt }],
      roleSlots: [],
      capabilities: [{ bindingId: "grp", capability: "receive_media" }, { bindingId: "grp", capability: "send_file" }],
      routes: [], producers: [],
    },
  });
  await writeFile(join(root, "grp-out.txt"), "declared group file");

  const managerLark = new FakeLark();
  const roleLark = new FakeLark();
  const roleFake = createRoleMediaFeishu(roleLark, {
    "grp-ok:img_grp_ok:image": { bytes: PNG, contentType: "image/png" },
  });
  const sentToAgent: unknown[] = [];
  let coordinator: ReturnType<typeof createBotCoordinator> | undefined;
  t.after(async () => {
    await coordinator?.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  coordinator = createBotCoordinator({
    root, home: root, clock: new FakeClock(), statusCards: false,
    feishu: managerLark.deps,
    feishuForApp: async () => roleFake.deps,
    claimApplication: async () => async () => {},
    connect: async () => new FakePaseo(new FakeClock()),
    connectRole: async () => ({
      connected: () => true,
      close: async () => {},
      uploadFile: async input => ({
        kind: "uploaded",
        file: { id: "up-grp", fileName: input.fileName, mimeType: input.mimeType, size: input.bytes.length, path: "/tmp/g" },
      }),
      agent: {
        receiptsSupported: async () => true,
        snapshot: async () => ({ archived: false, busy: false }),
        agentInfo: async () => ({ archived: false, cwd: root }),
        tail: async () => ({ epoch: "e", seq: 0 }),
        send: async (_agentId, _t, _k, _s, files) => { sentToAgent.push(files ?? []); return "accepted"; },
        permissions: async () => [],
        finalReply: async () => ({ kind: "reply", text: "ok" }),
      },
    }),
  }, createRuntime);

  await coordinator.start();
  await waitUntil(() => coordinator!.status(roleAppId)?.connection === "ready", 3000, "role ready");
  const grpImg = wireEvent({
    sender: { sender_type: "user", sender_id: { open_id: "creator" } },
    message: {
      message_id: "grp-ok", chat_id: "oc_declared_grp", chat_type: "group", message_type: "image",
      content: JSON.stringify({ image_key: "img_grp_ok" }), mentions: [], create_time: String(Date.now()),
    },
  });
  await roleLark.emit({ ...grpImg, header: { ...grpImg.header, app_id: roleAppId, event_id: "ev-grp-ok" } });
  assert.deepEqual(roleFake.resourceReads, []);
  assert.deepEqual(sentToAgent, []);
  const question = wireEvent({
    sender: { sender_type: "user", sender_id: { open_id: "creator" } },
    message: {
      message_id: "grp-ask", chat_id: "oc_declared_grp", chat_type: "group", message_type: "text",
      content: JSON.stringify({ text: "@_bot inspect" }),
      mentions: [{ key: "@_bot", name: "Bot", id: { open_id: "bot" } }], create_time: String(Date.now()),
    },
  });
  await roleLark.emit({ ...question, header: { ...question.header, app_id: roleAppId, event_id: "ev-grp-ask" } });
  await waitUntil(() => sentToAgent.length === 1, 3000, "declared group image delivered");
  assert.equal((sentToAgent[0] as unknown[]).length, 1);
  assert.equal(coordinator.mediaToolsFor("role-agent-1").length, 1);
  const tool = coordinator.mediaToolsFor("role-agent-1")[0];
  const res = await tool.execute(
    tool.input.parse({ requestId: "32345678-9abc-4def-8abc-123456789abc", relativePath: "grp-out.txt" }),
    { agent: { id: "role-agent-1" }, signal: new AbortController().signal },
  );
  assert.equal((res.structuredContent as { status: string }).status, "confirmed");
  const sentFile = roleFake.outboundMessages.find(m => m.msgType === "file");
  assert.equal(sentFile?.receiveId, "oc_declared_grp");
});

test("P019-续接1-03 incomplete phase stays unauthorized with explicit notice, and disable/delete/owner change revoke DM authorization", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  // Part A: phase !== "complete" stays denied and emits mediaDisabled notice.
  {
    const root = await mkdtemp(join(tmpdir(), "p019-c1-03a-"));
    await seedCompletedProvisionBot(root, { phase: "sending_welcome", origin: "register" });
    const managerLark = new FakeLark();
    const roleLark = new FakeLark();
    const roleFake = createRoleMediaFeishu(roleLark, {});
    const coordinator = createBotCoordinator({
      root, home: root, clock: new FakeClock(), statusCards: false,
      feishu: managerLark.deps,
      feishuForApp: async () => roleFake.deps,
      claimApplication: async () => async () => {},
      connect: async () => new FakePaseo(new FakeClock()),
      connectRole: async () => ({
        connected: () => true, close: async () => {},
        agent: {
          receiptsSupported: async () => true,
          snapshot: async () => ({ archived: false, busy: false }),
          agentInfo: async () => ({ archived: false, cwd: root }),
          tail: async () => ({ epoch: "e", seq: 0 }),
          send: async () => "accepted",
          permissions: async () => [],
          finalReply: async () => ({ kind: "reply", text: "ok" }),
          stopSnapshot: async () => ({ busy: false }),
          turnOf: async () => undefined,
          cancelAgent: async () => true,
        },
      }),
    }, createRuntime);
    try {
      await coordinator.start();
      await waitUntil(() => coordinator.status(roleAppId)?.connection === "ready", 3000, "role ready");
      const raw = wireEvent({
        sender: { sender_type: "user", sender_id: { open_id: "creator" } },
        message: {
          message_id: "dm-inc", chat_id: "dm-creator", chat_type: "p2p", message_type: "image",
          content: JSON.stringify({ image_key: "img_inc" }), mentions: [], create_time: String(Date.now()),
        },
      });
      await roleLark.emit({ ...raw, header: { ...raw.header, app_id: roleAppId, event_id: "ev-inc" } });
      await waitUntil(() => roleLark.sent.some(s => s.chatId === "dm-creator"), 2000, "incomplete phase still shows explicit notice");
      assert.equal(roleFake.resourceReads.length, 0);
      assert.equal(coordinator.mediaToolsFor("role-agent-1").length, 0);
      assert.ok(warn.mock.calls.some(call => call.arguments[1] === "G_NOT_AUTHORIZED"));
    } finally {
      await coordinator.dispose();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }

  // Part B: disable and delete revoke both inbound and send_file immediately.
  {
    const root = await mkdtemp(join(tmpdir(), "p019-c1-03b-"));
    await seedCompletedProvisionBot(root, { phase: "complete", origin: "register" });
    await writeFile(join(root, "dm-out.txt"), "check revoke");
    const managerLark = new FakeLark();
    const roleLark = new FakeLark();
    const roleFake = createRoleMediaFeishu(roleLark, {});
    const coordinator = createBotCoordinator({
      root, home: root, clock: new FakeClock(), statusCards: false,
      feishu: managerLark.deps,
      feishuForApp: async () => roleFake.deps,
      claimApplication: async () => async () => {},
      connect: async () => new FakePaseo(new FakeClock()),
      connectRole: async () => ({
        connected: () => true, close: async () => {},
        agent: {
          receiptsSupported: async () => true,
          snapshot: async () => ({ archived: false, busy: false }),
          agentInfo: async () => ({ archived: false, cwd: root }),
          tail: async () => ({ epoch: "e", seq: 0 }),
          send: async () => "accepted",
          permissions: async () => [],
          finalReply: async () => ({ kind: "reply", text: "ok" }),
          stopSnapshot: async () => ({ busy: false }),
          turnOf: async () => undefined,
          cancelAgent: async () => true,
        },
      }),
    }, createRuntime);
    try {
      await coordinator.start();
      await waitUntil(() => coordinator.status(roleAppId)?.connection === "ready", 3000, "role ready");
      const dmText = wireEvent({
        sender: { sender_type: "user", sender_id: { open_id: "creator" } },
        message: {
          message_id: "dm-txt-1", chat_id: "dm-creator", chat_type: "p2p", message_type: "text",
          content: JSON.stringify({ text: "hi" }), mentions: [], create_time: String(Date.now()),
        },
      });
      await roleLark.emit({ ...dmText, header: { ...dmText.header, app_id: roleAppId, event_id: "ev-dm-txt" } });
      await waitUntil(() => coordinator.mediaToolsFor("role-agent-1").length === 1, 2000, "tool active before disable");
      await waitUntil(() => roleLark.sent.some(s => s.chatId === "dm-creator"), 2000, "dm turn settled before disable");
      const capturedTool = coordinator.mediaToolsFor("role-agent-1")[0];

      // Disable revokes immediately.
      await coordinator.setEnabled(roleAppId, false);
      assert.equal(coordinator.mediaToolsFor("role-agent-1").length, 0);
      const afterDisable = await capturedTool.execute(
        capturedTool.input.parse({ requestId: "42345678-9abc-4def-8abc-123456789abc", relativePath: "dm-out.txt" }),
        { agent: { id: "role-agent-1" }, signal: new AbortController().signal },
      );
      assert.equal((afterDisable.structuredContent as { status: string }).status, "rejected");

      // Re-enable restores DM grant, then delete revokes permanently.
      await coordinator.setEnabled(roleAppId, true);
      await waitUntil(() => coordinator.mediaToolsFor("role-agent-1").length === 1, 2000, "tool restored on enable");
      const restoredTool = coordinator.mediaToolsFor("role-agent-1")[0];
      const mgmt = await coordinator.management();
      const rows = await mgmt.list({
        managerAppId, ownerOpenId: "manager-owner", chatId: "mgr-dm", messageId: "list-1", privateChat: true, verifiedAt,
      });
      const prepared = await mgmt.prepare({
        managerAppId, ownerOpenId: "manager-owner", chatId: "mgr-dm", messageId: "prep-1", privateChat: true, verifiedAt,
      }, "delete", roleAppId, rows.rows[0].generation);
      await mgmt.bindConfirmation({
        managerAppId, ownerOpenId: "manager-owner", chatId: "mgr-dm", messageId: "prep-1", privateChat: true, verifiedAt,
      }, prepared.token, "confirm-del-1");
      await mgmt.confirm({
        managerAppId, ownerOpenId: "manager-owner", chatId: "mgr-dm", messageId: "confirm-del-1", privateChat: true, verifiedAt,
      }, prepared.token);

      assert.equal(coordinator.mediaToolsFor("role-agent-1").length, 0);
      const afterDelete = await restoredTool.execute(
        restoredTool.input.parse({ requestId: "52345678-9abc-4def-8abc-123456789abc", relativePath: "dm-out.txt" }),
        { agent: { id: "role-agent-1" }, signal: new AbortController().signal },
      );
      assert.equal((afterDelete.structuredContent as { status: string }).status, "rejected");
    } finally {
      await coordinator.dispose();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }

  // Part C: owner mismatch / origin !== "register" revokes DM grant and still notifies creator.
  {
    const root = await mkdtemp(join(tmpdir(), "p019-c1-03c-"));
    await seedCompletedProvisionBot(root, { phase: "complete", origin: "import" });
    const managerLark = new FakeLark();
    const roleLark = new FakeLark();
    const roleFake = createRoleMediaFeishu(roleLark, {});
    const coordinator = createBotCoordinator({
      root, home: root, clock: new FakeClock(), statusCards: false,
      feishu: managerLark.deps,
      feishuForApp: async () => roleFake.deps,
      claimApplication: async () => async () => {},
      connect: async () => new FakePaseo(new FakeClock()),
      connectRole: async () => ({
        connected: () => true, close: async () => {},
        agent: {
          receiptsSupported: async () => true,
          snapshot: async () => ({ archived: false, busy: false }),
          agentInfo: async () => ({ archived: false, cwd: root }),
          tail: async () => ({ epoch: "e", seq: 0 }),
          send: async () => "accepted",
          permissions: async () => [],
          finalReply: async () => ({ kind: "reply", text: "ok" }),
          stopSnapshot: async () => ({ busy: false }),
          turnOf: async () => undefined,
          cancelAgent: async () => true,
        },
      }),
    }, createRuntime);
    try {
      await coordinator.start();
      await waitUntil(() => coordinator.status(roleAppId)?.connection === "ready", 3000, "import role ready");
      const raw = wireEvent({
        sender: { sender_type: "user", sender_id: { open_id: "creator" } },
        message: {
          message_id: "dm-imp", chat_id: "dm-creator", chat_type: "p2p", message_type: "image",
          content: JSON.stringify({ image_key: "img_imp" }), mentions: [], create_time: String(Date.now()),
        },
      });
      await roleLark.emit({ ...raw, header: { ...raw.header, app_id: roleAppId, event_id: "ev-imp" } });
      await waitUntil(() => roleLark.sent.some(s => s.chatId === "dm-creator"), 2000, "import bot DM gets explicit mediaDisabled notice");
      assert.equal(roleFake.resourceReads.length, 0);
      assert.equal(coordinator.mediaToolsFor("role-agent-1").length, 0);
    } finally {
      await coordinator.dispose();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }

  // Part D: owner changed (verified identity differs from creatorOpenId) revokes DM authorization.
  {
    const root = await mkdtemp(join(tmpdir(), "p019-c1-03d-"));
    await seedCompletedProvisionBot(root, { phase: "complete", origin: "register" });
    const opsStore = new BotOperationsStore({ root });
    await opsStore.load();
    await opsStore.update(draft => {
      draft.operations["op-provision-1"].creatorOpenId = "original-creator";
      draft.operations["op-provision-1"].agentOwnerOpenId = "original-creator";
    });
    await opsStore.close();

    const managerLark = new FakeLark();
    const roleLark = new FakeLark();
    const roleFake = createRoleMediaFeishu(roleLark, {});
    const coordinator = createBotCoordinator({
      root, home: root, clock: new FakeClock(), statusCards: false,
      feishu: managerLark.deps,
      feishuForApp: async () => roleFake.deps,
      claimApplication: async () => async () => {},
      connect: async () => new FakePaseo(new FakeClock()),
      connectRole: async () => ({
        connected: () => true, close: async () => {},
        agent: {
          receiptsSupported: async () => true,
          snapshot: async () => ({ archived: false, busy: false }),
          agentInfo: async () => ({ archived: false, cwd: root }),
          tail: async () => ({ epoch: "e", seq: 0 }),
          send: async () => "accepted",
          permissions: async () => [],
          finalReply: async () => ({ kind: "reply", text: "ok" }),
          stopSnapshot: async () => ({ busy: false }),
          turnOf: async () => undefined,
          cancelAgent: async () => true,
        },
      }),
    }, createRuntime);
    try {
      await coordinator.start();
      await waitUntil(() => coordinator.status(roleAppId)?.connection === "ready", 3000, "owner-mismatch role ready");
      const raw = wireEvent({
        sender: { sender_type: "user", sender_id: { open_id: "creator" } },
        message: {
          message_id: "dm-chg", chat_id: "dm-creator", chat_type: "p2p", message_type: "image",
          content: JSON.stringify({ image_key: "img_chg" }), mentions: [], create_time: String(Date.now()),
        },
      });
      await roleLark.emit({ ...raw, header: { ...raw.header, app_id: roleAppId, event_id: "ev-chg" } });
      await waitUntil(() => roleLark.sent.some(s => s.chatId === "dm-creator"), 2000, "owner mismatch gets explicit notice");
      assert.equal(roleFake.resourceReads.length, 0);
      assert.equal(coordinator.mediaToolsFor("role-agent-1").length, 0);
    } finally {
      await coordinator.dispose();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
});
