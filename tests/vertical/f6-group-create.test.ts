import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { createRuntime } from "../../server/runtime.ts";
import * as rpcRegister from "../../server/rpc/register.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import {
  bindingsList,
  connectionRestart,
  credentialsClear,
  credentialsGet,
  credentialsSave,
  f6Abandon,
  f6CreateChat,
  f6Get,
  f6Retry,
  f6StartIdentity,
  pairingCancel,
  pairingCreate,
  status,
} from "../../shared/contracts.ts";
import { en } from "../../shared/i18n/en.ts";
import { preferences } from "../../shared/settings.ts";
import { emptyState, PluginStateSchema, type PluginState } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { wireEvent, wireMembership } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";

const APP_A = "cli_00000000000000a1";
const APP_B = "cli_00000000000000b2";
const OWNER_OPEN_ID = "ou_owner_a";
const OTHER_OPEN_ID = "ou_other_u";
const BOT_ADDED = "im.chat.member.bot.added_v1";
const BOT_DELETED = "im.chat.member.bot.deleted_v1";

const CONTRACTS = new Map<string, {
  input: { parse(v: unknown): unknown };
  output: { parse(v: unknown): unknown };
}>([
  [status.name, status],
  [pairingCreate.name, pairingCreate],
  [pairingCancel.name, pairingCancel],
  [bindingsList.name, bindingsList],
  [credentialsGet.name, credentialsGet],
  [credentialsSave.name, credentialsSave],
  [credentialsClear.name, credentialsClear],
  [connectionRestart.name, connectionRestart],
  [f6Get.name, f6Get],
  [f6StartIdentity.name, f6StartIdentity],
  [f6CreateChat.name, f6CreateChat],
  [f6Retry.name, f6Retry],
  [f6Abandon.name, f6Abandon],
]);

type SetupOptions = {
  appId?: string | null;
  autoReady?: boolean;
  deferStart?: boolean;
  seed?: (draft: PluginState, now: string) => void | Promise<void>;
};

async function setup(t: TestContext, opts: SetupOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), "feishu-f6d-"));
  const clock = new FakeClock();
  const paseo = new FakePaseo(clock);
  const lark = new FakeLarkHttp();
  if (opts.autoReady !== undefined) lark.autoReady = opts.autoReady;
  const baseFeishu = await lark.install(t);
  const feishu = { ...baseFeishu, now: () => Date.parse(clock.now()) };
  const settings = new FakeSettings("en");

  const appId = opts.appId === undefined ? APP_A : opts.appId;
  if (appId !== null) {
    await writeAppSecret(root, { appId, appSecret: "fixture" });
  }
  if (opts.seed) {
    const store = new StateStore({ root });
    await store.load();
    await store.update(draft => {
      void opts.seed!(draft, clock.now());
    });
    await store.close();
  }

  let runtime!: ReturnType<typeof createRuntime>;
  const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
  let cleanups: Array<() => void> = [];

  const registerF6 = (rpcRegister as Record<string, unknown>).registerF6 as
    | ((server: Pick<PluginServerContext, "handle">, api: unknown) => () => void)
    | undefined;
  assert.equal(typeof registerF6, "function", "registerF6 must be exported from server/rpc/register.ts");

  function attachRpcs(rt: ReturnType<typeof createRuntime>) {
    for (const stop of cleanups) stop();
    cleanups = [];
    handlers.clear();
    const server: Pick<PluginServerContext, "handle"> = {
      handle(contract, callback) {
        handlers.set(contract.name, async input => {
          const schema = CONTRACTS.get(contract.name) ?? contract;
          const parsedInput = schema.input.parse(input);
          const ctx = { paseo: paseo.api } as unknown as PluginHandlerContext;
          const result = await callback(parsedInput as never, ctx);
          return schema.output.parse(result);
        });
      },
    };
    const f6Api = (rt as unknown as { f6?: unknown }).f6;
    assert.ok(f6Api, "runtime.f6 must be defined");
    cleanups.push(
      rpcRegister.registerStatus(server, rt.status),
      rpcRegister.registerPairing(server, rt.pairing),
      rpcRegister.registerCredentials(server, rt.credentials),
      registerF6!(server, f6Api),
    );
  }

  const make = () => {
    const rt = createRuntime({
      home: root,
      root,
      clock,
      connect: async () => paseo,
      feishu,
      preferences: settings.registerSettings(preferences),
      statusCards: false,
    });
    attachRpcs(rt);
    return rt;
  };

  runtime = make();
  t.after(async () => {
    for (const stop of cleanups) stop();
    await runtime.dispose();
    assert.equal(clock.pending, 0, "no leaked FakeClock timers after dispose");
    await rm(root, { recursive: true, force: true });
  });

  if (!opts.deferStart) await runtime.start();

  const file = join(root, "state.json");
  const saved = async () => PluginStateSchema.parse(JSON.parse(await readFile(file, "utf8")));
  const rpc = async <T = any>(name: string, input: unknown = {}): Promise<T> => {
    const fn = handlers.get(name);
    assert.ok(fn, `RPC handler missing: ${name}`);
    return await fn(input) as T;
  };

  async function until(condition: () => boolean | Promise<boolean>, label = "condition") {
    const end = performance.now() + 4000;
    while (!(await condition()) && performance.now() < end) {
      clock.advance(0);
      await delay(10);
    }
    assert.ok(await condition(), `timed out waiting for: ${label}`);
  }

  let seq = 0;
  function deliverMessage(text: string, mOpts: {
    chatId?: string;
    openId?: string;
    p2p?: boolean;
    senderType?: "user" | "app" | "unknown";
    mention?: boolean;
    id?: string;
  } = {}) {
    const id = mOpts.id ?? `msg_${++seq}`;
    const chatId = mOpts.chatId ?? (mOpts.p2p ? "dm_chat" : "oc_group");
    const mention = mOpts.mention ?? false;
    return lark.invoke(wireEvent({
      sender: { sender_id: { open_id: mOpts.openId ?? OWNER_OPEN_ID }, sender_type: mOpts.senderType ?? "user" },
      message: {
        message_id: id,
        chat_id: chatId,
        chat_type: mOpts.p2p ? "p2p" : "group",
        message_type: "text",
        create_time: String(Date.parse(clock.now())),
        content: JSON.stringify({ text: (mention ? "@_bot " : "") + text }),
        mentions: mention ? [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }] : [],
      },
    }));
  }

  async function verifyIdentity(openId = OWNER_OPEN_ID) {
    const started = await rpc("f6.identity.start");
    assert.equal(started.ok, true, `identity start failed: ${JSON.stringify(started)}`);
    await deliverMessage(started.codeText, { p2p: true, chatId: `dm_${openId}`, openId });
    const state = await rpc("f6.get");
    assert.equal(state.ok, true);
    assert.ok(state.identity, "identity should be verified after DM code");
    return started;
  }

  async function restart() {
    await runtime.stop();
    runtime = make();
    await runtime.start();
  }

  function revokeRpcs() {
    for (const stop of cleanups) stop();
    cleanups = [];
  }

  const replies = () => lark.sent.filter(c => !c.uuid.startsWith("st:") && !c.uuid.startsWith("fs-"));

  return {
    root,
    file,
    clock,
    paseo,
    lark,
    settings,
    get runtime() { return runtime; },
    rpc,
    saved,
    until,
    deliverMessage,
    verifyIdentity,
    restart,
    revokeRpcs,
    replies,
  };
}

test("F6d-01 verifies identity, creates group with truncated title, confirms member, binds, and relays messages", async t => {
  const f = await setup(t);
  const emojiTitle = "  " + "😀".repeat(60) + "extra  ";
  f.paseo.agentTitles.set("agent-1", emojiTitle);

  await f.verifyIdentity(OWNER_OPEN_ID);
  f.lark.memberResults.push({
    body: { code: 0, data: { items: [{ member_id: OWNER_OPEN_ID, member_id_type: "open_id" }], has_more: false } },
  });

  const created = await f.rpc("f6.create", { agentId: "agent-1", previousOperationId: null });
  assert.equal(created.ok, true);
  assert.equal(created.operation.agentId, "agent-1");
  assert.equal(created.operation.name, "😀".repeat(60));
  assert.equal(created.operation.currentApp, true);

  await f.until(async () => (await f.saved()).groupCreations[0]?.state === "bound", "operation bound");

  assert.equal(f.lark.createdChats.length, 1);
  assert.deepEqual(f.lark.createdChats[0].params, { user_id_type: "open_id", uuid: created.operation.id });
  assert.deepEqual(f.lark.createdChats[0].data, {
    name: "😀".repeat(60),
    user_id_list: [OWNER_OPEN_ID],
    chat_mode: "group",
    chat_type: "private",
    group_message_type: "chat",
  });

  const state = await f.rpc("f6.get");
  assert.equal(state.ok, true);
  assert.equal(state.operations[0].state, "bound");
  assert.equal(state.operations[0].chatId, "oc_created_1");
  assert.equal(state.operations[0].bindingPresent, true);
  assert.equal(state.operations[0].retryMode, null);

  const list = await f.rpc("bindings.list");
  assert.deepEqual(list.bindings, [{
    chatId: "oc_created_1",
    ownerOpenId: OWNER_OPEN_ID,
    agentId: "agent-1",
    boundAt: f.clock.now(),
    chatName: "oc_created_1",
  }]);

  await f.deliverMessage("hello from created group", { chatId: "oc_created_1", openId: OWNER_OPEN_ID, id: "m-bind-1" });
  await f.until(() => f.runtime.status().pendingJobs === 0 && f.replies().length === 1, "bidirectional message relay");
  assert.deepEqual(f.paseo.calls, [{
    id: "agent-1",
    text: en.inbound + "\nhello from created group",
    messageId: "m-bind-1",
    activeTurnBehavior: "steer",
  }]);
  assert.equal(f.replies()[0].chatId, "oc_created_1");
  assert.match(JSON.stringify(f.replies()[0].card), /reply/);
});

test("F6d-02 persists creating operation to state.json before POST is dispatched", async t => {
  const f = await setup(t);
  f.paseo.agentTitles.set("agent-2", "Pre-POST Persist");
  await f.verifyIdentity();

  let stateDuringPost: PluginState | null = null;
  f.lark.createChat = async () => {
    stateDuringPost = PluginStateSchema.parse(JSON.parse(await readFile(f.file, "utf8")));
    return { body: { code: 0, data: { chat_id: "oc_pre_post", external: false } } };
  };
  f.lark.memberResults.push({
    body: { code: 0, data: { items: [{ member_id: OWNER_OPEN_ID }], has_more: false } },
  });

  const created = await f.rpc("f6.create", { agentId: "agent-2", previousOperationId: null });
  assert.equal(created.ok, true);
  await f.until(() => stateDuringPost !== null, "createChat POST invoked");

  assert.equal(stateDuringPost!.groupCreations.length, 1);
  assert.deepEqual(stateDuringPost!.groupCreations[0], {
    id: created.operation.id,
    uuid: created.operation.id,
    appId: APP_A,
    agentId: "agent-2",
    openId: OWNER_OPEN_ID,
    name: "Pre-POST Persist",
    chatId: null,
    external: null,
    state: "creating",
    code: null,
    createdAt: f.clock.now(),
    updatedAt: f.clock.now(),
    revision: 1,
    createAttempts: 1,
    retryNotBefore: null,
  });

  await f.until(async () => (await f.saved()).groupCreations[0]?.state === "bound", "bound after POST");
});

test("F6d-03 saves chatId before member check across stop/restart and halts on save failure", async t => {
  await t.test("persists chatId then resumes checking_member read-only after restart", async st => {
    const f = await setup(st);
    f.paseo.agentTitles.set("agent-3a", "ChatId Persist");
    await f.verifyIdentity();

    const memberStarted = Promise.withResolvers<void>();
    f.lark.createChatResults.push({ body: { code: 0, data: { chat_id: "oc_saved_first", external: false } } });
    f.lark.chatMembers = req => {
      memberStarted.resolve();
      return new Promise((_, reject) => {
        req.signal.addEventListener("abort", () => reject(Error("aborted")), { once: true });
      });
    };

    const created = await f.rpc("f6.create", { agentId: "agent-3a", previousOperationId: null });
    assert.equal(created.ok, true);
    await memberStarted.promise;
    await f.runtime.stop();

    const mid = await f.saved();
    assert.equal(mid.groupCreations[0].chatId, "oc_saved_first");
    assert.equal(mid.groupCreations[0].state, "checking_member");
    assert.equal(f.lark.createdChats.length, 1);

    f.lark.chatMembers = undefined;
    f.lark.memberResults.push({
      body: { code: 0, data: { items: [{ member_id: OWNER_OPEN_ID }], has_more: false } },
    });
    await f.restart();
    await f.until(async () => (await f.saved()).groupCreations[0]?.state === "bound", "resumed checking_member binds");
    assert.equal(f.lark.createdChats.length, 1, "restart must not re-send POST");
    assert.equal(f.lark.memberLookups.at(-1)?.chatId, "oc_saved_first");
  });

  await t.test("save failure stops remote calls, surfaces storage error, and recovers creating to review on restart", async st => {
    const f = await setup(st);
    f.paseo.agentTitles.set("agent-3b", "Save Failure");
    await f.verifyIdentity();

    let failRename = false;
    const realRename = fs.rename.bind(fs);
    const renameSpy = t.mock.method(fs, "rename", async (src: string, dst: string) => {
      if (failRename && dst === f.file) {
        failRename = false;
        throw Object.assign(Error("disk failure"), { code: "ENOSPC" });
      }
      return realRename(src, dst);
    });
    syncBuiltinESMExports();
    try {
      const postGate = Promise.withResolvers<void>();
      f.lark.createChat = async () => {
        await postGate.promise;
        return { body: { code: 0, data: { chat_id: "oc_unpersisted", external: false } } };
      };
      const warn = st.mock.method(console, "warn", () => {});

      const created = await f.rpc("f6.create", { agentId: "agent-3b", previousOperationId: null });
      assert.equal(created.ok, true);
      await f.until(() => f.lark.createdChats.length === 1, "POST started");

      failRename = true;
      postGate.resolve();
      await f.until(async () => (await f.rpc("f6.get")).ok === false, "f6.get reports storage error");

      assert.deepEqual(await f.rpc("f6.get"), { ok: false, code: "STORE_CORRUPT" });
      assert.equal(f.lark.memberLookups.length, 0, "no remote member check after saveChat failure");
      assert.ok(warn.mock.callCount() > 0);
      assert.equal((await f.saved()).groupCreations[0].state, "creating");
    } finally {
      renameSpy.mock.restore();
      syncBuiltinESMExports();
    }

    await f.restart();
    const after = await f.rpc("f6.get");
    assert.equal(after.ok, true);
    assert.equal(after.operations[0].state, "needs_reconciliation");
    assert.equal(after.operations[0].code, "F6_CREATE_UNCERTAIN");
    assert.equal(after.operations[0].chatId, null);
  });
});

test("F6d-04 retries absent member at +1s/+2s, handles 15s deadline, and keeps external chat in review", async t => {
  await t.test("absent on round 0 then present at +1000ms binds", async st => {
    const f = await setup(st);
    await f.verifyIdentity();
    f.lark.createChatResults.push({ body: { code: 0, data: { chat_id: "oc_retry_mem", external: false } } });
    f.lark.memberResults.push(
      { body: { code: 0, data: { items: [], has_more: false } } },
      { body: { code: 0, data: { items: [{ member_id: OWNER_OPEN_ID }], has_more: false } } },
    );

    await f.rpc("f6.create", { agentId: "agent-4a", previousOperationId: null });
    await f.until(() => f.lark.memberLookups.length === 1 && f.clock.pending > 0, "first lookup absent and 1s timer scheduled");
    assert.equal((await f.saved()).groupCreations[0].state, "checking_member");

    f.clock.advance(999);
    await tick();
    assert.equal(f.lark.memberLookups.length, 1);

    f.clock.advance(1);
    await f.until(async () => (await f.saved()).groupCreations[0]?.state === "bound", "binds after 1000ms retry");
    assert.equal(f.lark.memberLookups.length, 2);
  });

  await t.test("three consecutive absent rounds (0s, +1s, +2s) enter needs_reconciliation", async st => {
    const f = await setup(st);
    await f.verifyIdentity();
    f.lark.createChatResults.push({ body: { code: 0, data: { chat_id: "oc_absent_all", external: false } } });
    f.lark.memberResults.push(
      { body: { code: 0, data: { items: [], has_more: false } } },
      { body: { code: 0, data: { items: [], has_more: false } } },
      { body: { code: 0, data: { items: [], has_more: false } } },
    );

    await f.rpc("f6.create", { agentId: "agent-4b", previousOperationId: null });
    await f.until(() => f.lark.memberLookups.length === 1 && f.clock.pending > 0, "round 0 absent");

    f.clock.advance(1000);
    await f.until(() => f.lark.memberLookups.length === 2 && f.clock.pending > 0, "round 1 absent");

    f.clock.advance(1999);
    await tick();
    assert.equal(f.lark.memberLookups.length, 2);

    f.clock.advance(1);
    await f.until(async () => (await f.saved()).groupCreations[0]?.state === "needs_reconciliation", "3rd absent settles to review");
    assert.equal(f.lark.memberLookups.length, 3);
    const op = (await f.saved()).groupCreations[0];
    assert.equal(op.chatId, "oc_absent_all");
    assert.equal(op.code, "F6_MEMBER_UNCONFIRMED");
    assert.equal((await f.rpc("f6.get")).operations[0].retryMode, "check_member");
  });

  await t.test("member check honors 15s total deadline on injected clock", async st => {
    const f = await setup(st);
    await f.verifyIdentity();
    f.lark.createChatResults.push({ body: { code: 0, data: { chat_id: "oc_mem_deadline", external: false } } });
    f.lark.chatMembers = req => new Promise((_, reject) => {
      req.signal.addEventListener("abort", () => reject(Error("aborted")), { once: true });
    });

    await f.rpc("f6.create", { agentId: "agent-4c", previousOperationId: null });
    await f.until(() => f.lark.memberLookups.length === 1 && f.clock.pending > 0, "member check hung with deadline");

    f.clock.advance(14_999);
    await tick();
    assert.equal((await f.saved()).groupCreations[0].state, "checking_member");

    f.clock.advance(1);
    await f.until(async () => (await f.saved()).groupCreations[0]?.state === "needs_reconciliation", "15s deadline expires");
    assert.equal((await f.saved()).groupCreations[0].code, "F6_MEMBER_UNCONFIRMED");
  });

  await t.test("external=true keeps chatId in needs_reconciliation/F6_EXTERNAL_CHAT without member lookup", async st => {
    const f = await setup(st);
    await f.verifyIdentity();
    f.lark.createChatResults.push({ body: { code: 0, data: { chat_id: "oc_ext_only", external: true } } });

    await f.rpc("f6.create", { agentId: "agent-4d", previousOperationId: null });
    await f.until(async () => (await f.saved()).groupCreations[0]?.state === "needs_reconciliation", "external chat settles to review");
    assert.equal(f.lark.memberLookups.length, 0);
    const read = await f.rpc("f6.get");
    assert.equal(read.operations[0].chatId, "oc_ext_only");
    assert.equal(read.operations[0].code, "F6_EXTERNAL_CHAT");
    assert.equal(read.operations[0].retryMode, null);
    assert.deepEqual(await f.rpc("f6.retry", { operationId: read.operations[0].id, revision: read.operations[0].revision }), {
      ok: false,
      code: "F6_EXTERNAL_CHAT",
    });
  });
});

test("F6d-05 recovers remaining creating record on restart to needs_reconciliation without auto-reposting", async t => {
  const f = await setup(t);
  await f.verifyIdentity();

  const postArrived = Promise.withResolvers<void>();
  f.lark.createChat = req => {
    postArrived.resolve();
    return new Promise((_, reject) => {
      req.signal.addEventListener("abort", () => reject(Error("aborted")), { once: true });
    });
  };

  const created = await f.rpc("f6.create", { agentId: "agent-5", previousOperationId: null });
  assert.equal(created.ok, true);
  await postArrived.promise;

  await f.runtime.stop();
  const persistedBeforeRestart = await f.saved();
  assert.equal(persistedBeforeRestart.groupCreations[0].state, "creating");
  assert.equal(f.lark.createdChats.length, 1);

  f.lark.createChat = undefined;
  await f.restart();

  const read = await f.rpc("f6.get");
  assert.equal(read.ok, true);
  assert.equal(f.lark.createdChats.length, 1, "restart must never auto-resend creating POST");
  assert.equal(read.operations[0].state, "needs_reconciliation");
  assert.equal(read.operations[0].code, "F6_CREATE_UNCERTAIN");
  assert.equal(read.operations[0].retryMode, "same_request");
  assert.equal(read.operations[0].chatId, null);
});

test("F6d-06 uncertain POST enters review and manual same_request retry reuses original uuid and binds", async t => {
  const f = await setup(t);
  f.paseo.agentTitles.set("agent-6", "Replay Title");
  await f.verifyIdentity();

  f.lark.createChatResults.push({ status: 400, body: { code: 232068, msg: "creating in progress" } });
  const created = await f.rpc("f6.create", { agentId: "agent-6", previousOperationId: null });
  assert.equal(created.ok, true);

  await f.until(async () => (await f.saved()).groupCreations[0]?.state === "needs_reconciliation", "232068 enters review");
  const review = (await f.rpc("f6.get")).operations[0];
  assert.equal(review.code, "F6_CREATE_UNCERTAIN");
  assert.equal(review.retryMode, "same_request");

  f.lark.createChatResults.push({ body: { code: 0, data: { chat_id: "oc_deduped_orig", external: false } } });
  f.lark.memberResults.push({ body: { code: 0, data: { items: [{ member_id: OWNER_OPEN_ID }], has_more: false } } });

  const retried = await f.rpc("f6.retry", { operationId: review.id, revision: review.revision });
  assert.equal(retried.ok, true);
  assert.equal(retried.operation.state, "creating");

  await f.until(async () => (await f.saved()).groupCreations[0]?.state === "bound", "manual replay binds");
  assert.equal(f.lark.createdChats.length, 2);
  assert.equal(f.lark.createdChats[1].params.uuid, created.operation.id);
  assert.deepEqual(f.lark.createdChats[1].data, f.lark.createdChats[0].data);

  // Stale revision on f6.retry returns latest operation without sending Feishu HTTP.
  const stale = await f.rpc("f6.retry", { operationId: review.id, revision: 1 });
  assert.equal(stale.ok, true);
  assert.equal(stale.operation.state, "bound");
  assert.equal(f.lark.createdChats.length, 2);
});

test("F6d-07 enforces 10-hour deduplication window with 60s margin and rejects clock rollback", async t => {
  const f = await setup(t);
  await f.verifyIdentity();
  f.lark.createChatResults.push({ status: 400, body: { code: 232068, msg: "unknown" } });

  const created = await f.rpc("f6.create", { agentId: "agent-7", previousOperationId: null });
  assert.equal(created.ok, true);
  await f.until(async () => (await f.saved()).groupCreations[0]?.state === "needs_reconciliation", "in review");
  const review = (await f.rpc("f6.get")).operations[0];

  // Exactly at 10h - 60s (35,940,000 ms), same_request is still permitted; 1ms later it expires.
  f.clock.advance(35_940_000);
  assert.equal((await f.rpc("f6.get")).operations[0].retryMode, "same_request");

  f.clock.advance(1);
  assert.equal((await f.rpc("f6.get")).operations[0].retryMode, null);
  assert.deepEqual(await f.rpc("f6.retry", { operationId: review.id, revision: review.revision }), {
    ok: false,
    code: "F6_RETRY_EXPIRED",
  });
  assert.equal((await f.saved()).groupCreations[0].state, "needs_reconciliation");
  assert.equal(f.lark.createdChats.length, 1);

  // Clock rollback before createdAt is also rejected without POST.
  f.clock.advance(-36_000_000);
  assert.equal((await f.rpc("f6.get")).operations[0].retryMode, null);
  assert.deepEqual(await f.rpc("f6.retry", { operationId: review.id, revision: review.revision }), {
    ok: false,
    code: "F6_RETRY_EXPIRED",
  });
  assert.equal(f.lark.createdChats.length, 1);
});

test("F6d-08 handles initial POST rate limit (failed + release) and member lookup rate limit (retryNotBefore)", async t => {
  await t.test("initial POST 429 settles to failed, releases app slot, and gates same-agent retry until retryNotBefore", async st => {
    const f = await setup(st);
    await f.verifyIdentity();
    f.lark.createChatResults.push({ status: 429, headers: { "retry-after": "10" }, body: { code: 232019 } });

    const first = await f.rpc("f6.create", { agentId: "agent-8a", previousOperationId: null });
    assert.equal(first.ok, true);
    await f.until(async () => (await f.saved()).groupCreations[0]?.state === "failed", "initial 429 fails");

    const failedOp = (await f.rpc("f6.get")).operations[0];
    assert.equal(failedOp.code, "FEISHU_RATE_LIMIT");
    assert.equal(failedOp.retryNotBefore, new Date(Date.parse(f.clock.now()) + 10_000).toISOString());

    // Another agent can proceed immediately (reservation was released).
    f.lark.createChatResults.push({ body: { code: 0, data: { chat_id: "oc_other_ok", external: false } } });
    f.lark.memberResults.push({ body: { code: 0, data: { items: [{ member_id: OWNER_OPEN_ID }], has_more: false } } });
    const other = await f.rpc("f6.create", { agentId: "agent-8-other", previousOperationId: null });
    assert.equal(other.ok, true);
    await f.until(async () => (await f.saved()).bindings.length === 1, "other agent binds");

    // Same agent is gated until retryNotBefore.
    assert.deepEqual(await f.rpc("f6.create", { agentId: "agent-8a", previousOperationId: failedOp.id }), {
      ok: false,
      code: "FEISHU_RATE_LIMIT",
    });

    f.clock.advance(10_000);
    f.lark.createChatResults.push({ body: { code: 0, data: { chat_id: "oc_8a_ok", external: false } } });
    f.lark.memberResults.push({ body: { code: 0, data: { items: [{ member_id: OWNER_OPEN_ID }], has_more: false } } });
    const retryAfter = await f.rpc("f6.create", { agentId: "agent-8a", previousOperationId: failedOp.id });
    assert.equal(retryAfter.ok, true);
    await f.until(async () => (await f.saved()).bindings.length === 2, "same agent succeeds after rate-limit deadline");
  });

  await t.test("member lookup 429 sets retryNotBefore and blocks check_member retry until deadline", async st => {
    const f = await setup(st);
    await f.verifyIdentity();
    f.lark.createChatResults.push({ body: { code: 0, data: { chat_id: "oc_mem_429", external: false } } });
    f.lark.memberResults.push({ status: 429, headers: { "retry-after": "15" }, body: { code: 99991400 } });

    await f.rpc("f6.create", { agentId: "agent-8b", previousOperationId: null });
    await f.until(async () => (await f.saved()).groupCreations[0]?.state === "needs_reconciliation", "member 429 enters review");

    const op = (await f.rpc("f6.get")).operations[0];
    assert.equal(op.code, "FEISHU_RATE_LIMIT");
    assert.equal(op.retryMode, null);
    assert.equal(op.retryNotBefore, new Date(Date.parse(f.clock.now()) + 15_000).toISOString());

    assert.deepEqual(await f.rpc("f6.retry", { operationId: op.id, revision: op.revision }), {
      ok: false,
      code: "FEISHU_RATE_LIMIT",
    });
    assert.equal(f.lark.memberLookups.length, 1);

    f.clock.advance(15_000);
    assert.equal((await f.rpc("f6.get")).operations[0].retryMode, "check_member");
    f.lark.memberResults.push({ body: { code: 0, data: { items: [{ member_id: OWNER_OPEN_ID }], has_more: false } } });

    const retried = await f.rpc("f6.retry", { operationId: op.id, revision: op.revision });
    assert.equal(retried.ok, true);
    await f.until(async () => (await f.saved()).groupCreations[0]?.state === "bound", "binds on check_member after deadline");
    assert.equal(f.lark.createdChats.length, 1);
    assert.equal(f.lark.memberLookups.length, 2);
  });
});

test("F6d-09 deduplicates concurrent double-click f6.create RPCs into one operation and one POST", async t => {
  const f = await setup(t);
  await f.verifyIdentity();

  const postGate = Promise.withResolvers<void>();
  f.lark.createChat = async () => {
    await postGate.promise;
    return { body: { code: 0, data: { chat_id: "oc_dedupe", external: false } } };
  };
  f.lark.memberResults.push({ body: { code: 0, data: { items: [{ member_id: OWNER_OPEN_ID }], has_more: false } } });

  const [res1, res2] = await Promise.all([
    f.rpc("f6.create", { agentId: "agent-9", previousOperationId: null }),
    f.rpc("f6.create", { agentId: "agent-9", previousOperationId: null }),
  ]);

  assert.equal(res1.ok, true);
  assert.equal(res2.ok, true);
  assert.equal(res2.operation.id, res1.operation.id);

  postGate.resolve();
  await f.until(async () => (await f.saved()).groupCreations[0]?.state === "bound", "deduped operation completes");
  assert.equal(f.lark.createdChats.length, 1);
  assert.equal((await f.saved()).groupCreations.length, 1);
});

test("F6d-10 enforces single in-flight per app across two settings windows", async t => {
  const f = await setup(t);
  await f.verifyIdentity();

  const postGate = Promise.withResolvers<void>();
  f.lark.createChat = async () => {
    await postGate.promise;
    return { body: { code: 0, data: { chat_id: "oc_win", external: false } } };
  };
  f.lark.memberResults.push({ body: { code: 0, data: { items: [{ member_id: OWNER_OPEN_ID }], has_more: false } } });

  const [win1Same, win2Same] = await Promise.all([
    f.rpc("f6.create", { agentId: "agent-10a", previousOperationId: null }),
    f.rpc("f6.create", { agentId: "agent-10a", previousOperationId: null }),
  ]);
  assert.equal(win1Same.ok, true);
  assert.equal(win2Same.ok, true);
  assert.equal(win1Same.operation.id, win2Same.operation.id);

  const win2Other = await f.rpc("f6.create", { agentId: "agent-10b", previousOperationId: null });
  assert.deepEqual(win2Other, { ok: false, code: "F6_ACTIVE" });

  postGate.resolve();
  await f.until(async () => (await f.saved()).groupCreations[0]?.state === "bound", "first window completes");
  assert.equal(f.lark.createdChats.length, 1);
});

test("F6d-11 enforces mutual exclusion with F1 pairing and records F1-verified identity", async t => {
  const f = await setup(t);

  // (b) Live F1 code blocks F6 creation until cancelled.
  const f1CodeB = await f.rpc("pairing.create", { agentId: "agent-b" });
  assert.equal(f1CodeB.ok, true);

  // (d) Completing F1 pairing records verifiedFeishuIdentity and consumes any pending identity challenge.
  const challenge = await f.rpc("f6.identity.start");
  assert.equal(challenge.ok, true);
  await f.deliverMessage(f1CodeB.pairCode, { chatId: "oc_f1_pair", openId: OWNER_OPEN_ID, id: "m-f1-pair" });
  const afterF1 = await f.rpc("f6.get");
  assert.ok(afterF1.identity, "F1 pair must verify identity");
  assert.equal(afterF1.challenge, null, "F1 pair must clear pending identity challenge");

  // Re-issue F1 code on agent-c -> blocks f6.create("agent-c") until cancelled.
  const f1CodeC = await f.rpc("pairing.create", { agentId: "agent-c" });
  assert.equal(f1CodeC.ok, true);
  assert.deepEqual(await f.rpc("f6.create", { agentId: "agent-c", previousOperationId: null }), {
    ok: false,
    code: "F6_PAIRING_ACTIVE",
  });
  await f.rpc("pairing.cancel", { agentId: "agent-c" });

  // (a) Active F6 op blocks pairing.create for same agent, allows another agent.
  // (c) Known chatId of active F6 op blocks F1 code sent in that chat.
  const f1ForD = await f.rpc("pairing.create", { agentId: "agent-d" });
  assert.equal(f1ForD.ok, true);

  const memberGate = Promise.withResolvers<void>();
  f.lark.createChatResults.push({ body: { code: 0, data: { chat_id: "oc_f6_active", external: false } } });
  f.lark.chatMembers = async () => {
    await memberGate.promise;
    return { body: { code: 0, data: { items: [{ member_id: OWNER_OPEN_ID }], has_more: false } } };
  };

  const createdC = await f.rpc("f6.create", { agentId: "agent-c", previousOperationId: null });
  assert.equal(createdC.ok, true);
  await f.until(async () => (await f.saved()).groupCreations[0]?.chatId === "oc_f6_active", "chatId known");

  assert.deepEqual(await f.rpc("pairing.create", { agentId: "agent-c" }), { ok: false, code: "F6_ACTIVE" });
  assert.equal((await f.rpc("pairing.create", { agentId: "agent-other" })).ok, true);

  const sentBefore = f.lark.sent.length;
  await f.deliverMessage(f1ForD.pairCode, { chatId: "oc_f6_active", openId: OWNER_OPEN_ID, id: "m-f1-in-f6-chat" });
  assert.equal(f.lark.sent.length, sentBefore, "F1 attempt in known in-flight F6 chat sends no notice/hint");
  assert.equal((await f.saved()).bindings.some(b => b.chatId === "oc_f6_active"), false);
  assert.equal(f.paseo.calls.length, 0);

  memberGate.resolve();
  await f.until(async () => (await f.saved()).groupCreations[0]?.state === "bound", "agent-c binds");
});

test("F6d-12 handles early, late, and missing bot_added events independently of member lookup outcome", async t => {
  const f = await setup(t);
  await f.verifyIdentity();

  // Early bot_added before POST resolves; member lookup returns absent -> must NOT bind.
  const postGate = Promise.withResolvers<void>();
  f.lark.createChat = async () => {
    await postGate.promise;
    return { body: { code: 0, data: { chat_id: "oc_early", external: false } } };
  };
  f.lark.memberResults.push(
    { body: { code: 0, data: { items: [], has_more: false } } },
    { body: { code: 0, data: { items: [], has_more: false } } },
    { body: { code: 0, data: { items: [], has_more: false } } },
  );

  await f.rpc("f6.create", { agentId: "agent-12a", previousOperationId: null });
  await f.until(() => f.lark.createdChats.length === 1, "POST in flight");
  await f.lark.invokeMembership(BOT_ADDED, "ev-early", "oc_early");
  postGate.resolve();

  await f.until(() => f.lark.memberLookups.length === 1 && f.clock.pending > 0, "round 0");
  f.clock.advance(1000);
  await f.until(() => f.lark.memberLookups.length === 2 && f.clock.pending > 0, "round 1");
  f.clock.advance(2000);
  await f.until(async () => (await f.saved()).groupCreations[0]?.state === "needs_reconciliation", "absent settles to review");
  assert.equal((await f.saved()).bindings.length, 0);

  // Late bot_added during member check -> binds via member check, not event.
  await f.rpc("f6.abandon", {
    operationId: (await f.saved()).groupCreations[0].id,
    revision: (await f.saved()).groupCreations[0].revision,
  });
  f.lark.createChat = undefined;
  const memberGate = Promise.withResolvers<void>();
  f.lark.createChatResults.push({ body: { code: 0, data: { chat_id: "oc_late_ev", external: false } } });
  f.lark.chatMembers = async () => {
    await memberGate.promise;
    return { body: { code: 0, data: { items: [{ member_id: OWNER_OPEN_ID }], has_more: false } } };
  };
  await f.rpc("f6.create", { agentId: "agent-12b", previousOperationId: null });
  await f.until(async () => (await f.saved()).groupCreations[1]?.chatId === "oc_late_ev", "chatId saved");
  await f.lark.invokeMembership(BOT_ADDED, "ev-late", "oc_late_ev");
  memberGate.resolve();
  await f.until(async () => (await f.saved()).groupCreations[1]?.state === "bound", "binds via member check");

  // Missing bot_added -> still binds cleanly.
  f.lark.chatMembers = undefined;
  f.lark.createChatResults.push({ body: { code: 0, data: { chat_id: "oc_no_ev", external: false } } });
  f.lark.memberResults.push({ body: { code: 0, data: { items: [{ member_id: OWNER_OPEN_ID }], has_more: false } } });
  await f.rpc("f6.create", { agentId: "agent-12c", previousOperationId: null });
  await f.until(async () => (await f.saved()).groupCreations[2]?.state === "bound", "binds without bot_added event");
  assert.equal(f.lark.sent.length, 0, "no unbound hints sent during F6 suppression");
});

test("F6d-13 suppresses unbound hints during 60s unknown window and for known in-flight chatId", async t => {
  const f = await setup(t);
  await f.verifyIdentity();

  const postGate = Promise.withResolvers<void>();
  f.lark.createChat = async () => {
    await postGate.promise;
    return { body: { code: 0, data: { chat_id: "oc_known_chat", external: false } } };
  };
  const memberGate = Promise.withResolvers<void>();
  f.lark.chatMembers = async () => {
    await memberGate.promise;
    return { body: { code: 0, data: { items: [{ member_id: OWNER_OPEN_ID }], has_more: false } } };
  };

  await f.rpc("f6.create", { agentId: "agent-13", previousOperationId: null });
  await f.until(() => f.lark.createdChats.length === 1, "unknown POST in flight");

  // At +59,999 ms, both bot_added and @bot message hints are dropped without consuming 10-min throttle.
  f.clock.advance(59_999);
  await f.lark.invokeMembership(BOT_ADDED, "ev-suppressed", "oc_other_unbound");
  await f.deliverMessage("hi", { chatId: "oc_other_unbound", mention: true, id: "m-suppressed" });
  assert.equal(f.lark.sent.length, 0);

  // At +60,000 ms, hints resume even for the previously suppressed chat.
  f.clock.advance(1);
  await f.lark.invokeMembership(BOT_ADDED, "ev-allowed", "oc_other_unbound");
  await f.until(() => f.lark.sent.length === 1, "hint sent after 60s unknown window");
  assert.equal(f.lark.sent[0].chatId, "oc_other_unbound");

  // Once chatId is known, hints for known in-flight chat remain suppressed even past 60s, while other chats still hint.
  postGate.resolve();
  await f.until(async () => (await f.saved()).groupCreations[0]?.chatId === "oc_known_chat", "chatId known");
  await f.lark.invokeMembership(BOT_ADDED, "ev-known-chat", "oc_known_chat");
  await f.deliverMessage("hi", { chatId: "oc_known_chat", mention: true, id: "m-known-chat" });
  await tick();
  assert.equal(f.lark.sent.length, 1);

  await f.deliverMessage("hi", { chatId: "oc_another_chat", mention: true, id: "m-another" });
  await f.until(() => f.lark.sent.length === 2, "other chat still gets hint");

  memberGate.resolve();
  await f.until(async () => (await f.saved()).groupCreations[0]?.state === "bound", "cleanup bind");
});

test("F6d-14 bot_removed moves known-chat in-flight op to review and fences late member GET commit", async t => {
  const f = await setup(t);
  await f.verifyIdentity();

  const memberStarted = Promise.withResolvers<void>();
  const memberGate = Promise.withResolvers<void>();
  let lookupAborted = false;
  f.lark.createChatResults.push({ body: { code: 0, data: { chat_id: "oc_removed", external: false } } });
  f.lark.chatMembers = async req => {
    req.signal.addEventListener("abort", () => { lookupAborted = true; }, { once: true });
    memberStarted.resolve();
    await memberGate.promise;
    // Deliberately return present ignoring signal abort to test revision/worker fencing.
    return { body: { code: 0, data: { items: [{ member_id: OWNER_OPEN_ID }], has_more: false } } };
  };

  await f.rpc("f6.create", { agentId: "agent-14", previousOperationId: null });
  await memberStarted.promise;

  await f.lark.invokeMembership(BOT_DELETED, "ev-bot-removed", "oc_removed");
  assert.equal(lookupAborted, true, "bot_removed must abort active member check worker");

  const mid = await f.saved();
  assert.equal(mid.groupCreations[0].state, "needs_reconciliation");
  assert.equal(mid.groupCreations[0].code, "F6_MEMBER_UNCONFIRMED");
  assert.equal(mid.groupCreations[0].chatId, "oc_removed");
  const revisionAfterRemove = mid.groupCreations[0].revision;

  memberGate.resolve();
  await tick();
  await tick();

  const after = await f.saved();
  assert.equal(after.bindings.length, 0);
  assert.equal(after.groupCreations[0].state, "needs_reconciliation");
  assert.equal(after.groupCreations[0].revision, revisionAfterRemove);
});

test("F6d-15 ignores late createChat response after credential switch without side effects", async t => {
  const f = await setup(t);
  await f.verifyIdentity();

  const postGate = Promise.withResolvers<void>();
  f.lark.createChat = async () => {
    await postGate.promise;
    // Deliberately resolve even after abort to verify session/appId/store guards.
    return { body: { code: 0, data: { chat_id: "oc_late_app_a", external: false } } };
  };

  await f.rpc("f6.create", { agentId: "agent-15", previousOperationId: null });
  await f.until(() => f.lark.createdChats.length === 1, "App A POST in flight");

  const switched = await f.rpc("credentials.save", { appId: APP_B, appSecret: "secret-app-b" });
  assert.equal(switched.ok, true);
  await f.until(() => f.runtime.status().state === "running", "App B running");

  postGate.resolve();
  await tick();
  await tick();

  const state = await f.saved();
  assert.equal(state.f6AppId, APP_B);
  assert.equal(state.bindings.length, 0);
  assert.equal(f.lark.memberLookups.length, 0);
  assert.equal(state.groupCreations[0].appId, APP_A);
  assert.equal(state.groupCreations[0].state, "needs_reconciliation");
  assert.equal(state.groupCreations[0].code, "F6_APP_CHANGED");
  assert.equal(state.groupCreations[0].chatId, null);
});

test("F6d-16 handles credential switch, clear, switch-back re-verification, and crash recovery", async t => {
  const f = await setup(t);
  await f.verifyIdentity(OWNER_OPEN_ID);

  f.lark.createChatResults.push({ status: 400, body: { code: 232068, msg: "unknown" } });
  const created = await f.rpc("f6.create", { agentId: "agent-16", previousOperationId: null });
  assert.equal(created.ok, true);
  await f.until(async () => (await f.saved()).groupCreations[0]?.state === "needs_reconciliation", "App A op in review");

  // Switch A -> B: identity & challenge cleared, op tagged F6_APP_CHANGED and currentApp=false.
  const challengeBefore = await f.rpc("f6.identity.start");
  assert.equal(challengeBefore.ok, true);
  await f.rpc("credentials.save", { appId: APP_B, appSecret: "secret-app-b" });
  await f.until(() => f.runtime.status().state === "running", "App B running");

  const readB = await f.rpc("f6.get");
  assert.equal(readB.identity, null);
  assert.equal(readB.challenge, null);
  assert.equal(readB.operations[0].currentApp, false);
  assert.equal(readB.operations[0].code, "F6_APP_CHANGED");
  assert.equal(readB.operations[0].retryMode, null);
  assert.deepEqual(await f.rpc("f6.retry", {
    operationId: readB.operations[0].id,
    revision: readB.operations[0].revision,
  }), { ok: false, code: "F6_APP_CHANGED" });

  // Switch back B -> A: requires re-verifying original recipient (other user cannot retry old op).
  await f.rpc("credentials.save", { appId: APP_A, appSecret: "secret-app-a" });
  await f.until(() => f.runtime.status().state === "running", "App A running again");
  assert.deepEqual(await f.rpc("f6.retry", {
    operationId: readB.operations[0].id,
    revision: readB.operations[0].revision,
  }), { ok: false, code: "F6_IDENTITY_REQUIRED" });

  await f.verifyIdentity(OTHER_OPEN_ID);
  assert.equal((await f.rpc("f6.get")).operations[0].retryMode, null);
  assert.deepEqual(await f.rpc("f6.retry", {
    operationId: readB.operations[0].id,
    revision: readB.operations[0].revision,
  }), { ok: false, code: "F6_IDENTITY_REQUIRED" });

  await f.verifyIdentity(OWNER_OPEN_ID);
  assert.equal((await f.rpc("f6.get")).operations[0].retryMode, "same_request");

  // credentials.clear clears identity & challenge and updates f6AppId to null.
  const clearChallenge = await f.rpc("f6.identity.start");
  assert.equal(clearChallenge.ok, true);
  await f.rpc("credentials.clear");
  await f.until(() => f.runtime.status().state === "not_configured", "cleared to not_configured");
  const readCleared = await f.rpc("f6.get");
  assert.equal(readCleared.identity, null);
  assert.equal(readCleared.challenge, null);
  assert.equal(readCleared.operations[0].currentApp, false);
  assert.equal(readCleared.operations[0].code, "F6_APP_CHANGED");
  assert.equal((await f.saved()).f6AppId, null);

  // Crash fallback: disk credentials changed while runtime stopped -> startup reconciles against persisted f6AppId.
  await writeAppSecret(f.root, { appId: APP_A, appSecret: "restored" });
  await f.restart();
  await f.verifyIdentity(OWNER_OPEN_ID);
  await f.runtime.stop();
  await writeAppSecret(f.root, { appId: APP_B, appSecret: "crash-switched" });
  await f.restart();

  const readCrash = await f.rpc("f6.get");
  assert.equal(readCrash.identity, null);
  assert.equal((await f.saved()).f6AppId, APP_B);
  assert.equal(readCrash.operations[0].code, "F6_APP_CHANGED");
});

test("F6d-17 abandons old-app operation locally without remote calls and rejects abandoning active op", async t => {
  const f = await setup(t);
  await f.verifyIdentity();
  f.lark.createChatResults.push({ body: { code: 0, data: { chat_id: "oc_abandon", external: false } } });
  f.lark.chatMembers = req => new Promise((_, reject) => {
    req.signal.addEventListener("abort", () => reject(Error("aborted")), { once: true });
  });

  const created = await f.rpc("f6.create", { agentId: "agent-17", previousOperationId: null });
  assert.equal(created.ok, true);
  await f.until(async () => (await f.saved()).groupCreations[0]?.state === "checking_member", "checking_member");

  // Cannot abandon while actively checking_member.
  const midOp = (await f.rpc("f6.get")).operations[0];
  assert.deepEqual(await f.rpc("f6.abandon", { operationId: midOp.id, revision: midOp.revision }), {
    ok: false,
    code: "F6_OPERATION_STALE",
  });

  // Clear credentials -> moves to needs_reconciliation/F6_APP_CHANGED; abandon works offline with zero HTTP calls.
  await f.rpc("credentials.clear");
  await f.until(() => f.runtime.status().state === "not_configured", "not_configured");
  const reqCountBefore = f.lark.requests.length;
  const paseoCallsBefore = f.paseo.calls.length;

  const oldOp = (await f.rpc("f6.get")).operations[0];
  const abandoned = await f.rpc("f6.abandon", { operationId: oldOp.id, revision: oldOp.revision });
  assert.equal(abandoned.ok, true);
  assert.equal(abandoned.operation.state, "abandoned");
  assert.equal(f.lark.requests.length, reqCountBefore);
  assert.equal(f.paseo.calls.length, paseoCallsBefore);

  // Re-configuring releases the reservation for the same agent.
  await f.rpc("credentials.save", { appId: APP_A, appSecret: "secret-a" });
  await f.until(() => f.runtime.status().state === "running", "reconnected");
  await f.verifyIdentity();
  f.lark.chatMembers = undefined;
  f.lark.createChatResults.push({ body: { code: 0, data: { chat_id: "oc_recreated", external: false } } });
  f.lark.memberResults.push({ body: { code: 0, data: { items: [{ member_id: OWNER_OPEN_ID }], has_more: false } } });
  const recreated = await f.rpc("f6.create", {
    agentId: "agent-17",
    previousOperationId: abandoned.operation.id,
  });
  assert.equal(recreated.ok, true);
  assert.notEqual(recreated.operation.id, abandoned.operation.id);
  await f.until(async () => (await f.saved()).bindings.length === 1, "recreated binds after abandon");
});

test("F6d-18 rejects f6.create with F6_AGENT_BOUND when agent already has a binding", async t => {
  const f = await setup(t, {
    seed(draft, now) {
      draft.bindings.push({ chatId: "oc_existing", agentId: "agent-18", ownerOpenId: OWNER_OPEN_ID, boundAt: now });
    },
  });
  await f.verifyIdentity();
  assert.deepEqual(await f.rpc("f6.create", { agentId: "agent-18", previousOperationId: null }), {
    ok: false,
    code: "F6_AGENT_BOUND",
  });
  assert.equal(f.lark.createdChats.length, 0);
});

test("F6d-19 gates readiness and archived/missing agents before create, before commit, and on restart", async t => {
  await t.test("rejects create, identity.start, and retry when not ready while f6.get still works", async st => {
    const f = await setup(st, { appId: null });
    assert.equal((await f.rpc("f6.get")).ok, true);
    assert.deepEqual(await f.rpc("f6.identity.start"), { ok: false, code: "NOT_CONFIGURED" });
    assert.deepEqual(await f.rpc("f6.create", { agentId: "a", previousOperationId: null }), {
      ok: false,
      code: "NOT_CONFIGURED",
    });

    // Save credentials with autoReady=false so runtime is in "starting".
    f.lark.autoReady = false;
    await f.rpc("credentials.save", { appId: APP_A, appSecret: "secret-a" });
    await f.until(() => f.runtime.status().state === "starting" && f.lark.sockets.length === 1, "starting with socket");
    assert.equal((await f.rpc("f6.get")).ok, true);
    assert.deepEqual(await f.rpc("f6.identity.start"), { ok: false, code: "FEISHU_UNAVAILABLE" });
    assert.deepEqual(await f.rpc("f6.create", { agentId: "a", previousOperationId: null }), {
      ok: false,
      code: "FEISHU_UNAVAILABLE",
    });

    // Mark socket ready, verify identity, create uncertain op, then drop Paseo offline.
    f.lark.sockets[0].onReady();
    await f.until(() => f.runtime.status().state === "running", "running");
    await f.verifyIdentity();
    f.lark.createChatResults.push({ status: 400, body: { code: 232068, msg: "unknown" } });
    await f.rpc("f6.create", { agentId: "agent-19a", previousOperationId: null });
    await f.until(async () => (await f.saved()).groupCreations[0]?.state === "needs_reconciliation", "in review");
    const op = (await f.rpc("f6.get")).operations[0];

    f.paseo.online = false;
    assert.equal((await f.rpc("f6.get")).operations[0].retryMode, null);
    assert.deepEqual(await f.rpc("f6.create", { agentId: "agent-19b", previousOperationId: null }), {
      ok: false,
      code: "PASEO_UNAVAILABLE",
    });
    assert.deepEqual(await f.rpc("f6.retry", { operationId: op.id, revision: op.revision }), {
      ok: false,
      code: "PASEO_UNAVAILABLE",
    });
  });

  await t.test("rejects archived/missing agent at create and prevents commit if archived mid-flight or before restart", async st => {
    const f = await setup(st);
    await f.verifyIdentity();

    f.paseo.archivedAgents.add("agent-gone");
    assert.deepEqual(await f.rpc("f6.create", { agentId: "agent-gone", previousOperationId: null }), {
      ok: false,
      code: "AGENT_GONE",
    });
    assert.equal(f.lark.createdChats.length, 0);

    // Archived after POST / member check before commit -> moves to needs_reconciliation/AGENT_GONE without binding.
    const memberGate = Promise.withResolvers<void>();
    f.lark.createChatResults.push({ body: { code: 0, data: { chat_id: "oc_gone_mid", external: false } } });
    f.lark.chatMembers = async () => {
      await memberGate.promise;
      return { body: { code: 0, data: { items: [{ member_id: OWNER_OPEN_ID }], has_more: false } } };
    };
    await f.rpc("f6.create", { agentId: "agent-mid-gone", previousOperationId: null });
    await f.until(async () => (await f.saved()).groupCreations[0]?.state === "checking_member", "checking_member");
    f.paseo.archivedAgents.add("agent-mid-gone");
    memberGate.resolve();
    await f.until(async () => (await f.saved()).groupCreations[0]?.state === "needs_reconciliation", "archived before commit");
    assert.equal((await f.saved()).groupCreations[0].code, "AGENT_GONE");
    assert.equal((await f.saved()).bindings.length, 0);

    // Abandon and test restart resume of checking_member when agent is archived -> AGENT_GONE with 0 GETs.
    const midOp = (await f.rpc("f6.get")).operations[0];
    await f.rpc("f6.abandon", { operationId: midOp.id, revision: midOp.revision });

    const restartMemberStarted = Promise.withResolvers<void>();
    f.lark.createChatResults.push({ body: { code: 0, data: { chat_id: "oc_gone_restart", external: false } } });
    f.lark.chatMembers = req => {
      restartMemberStarted.resolve();
      return new Promise((_, reject) => {
        req.signal.addEventListener("abort", () => reject(Error("aborted")), { once: true });
      });
    };
    await f.rpc("f6.create", { agentId: "agent-restart-gone", previousOperationId: null });
    await restartMemberStarted.promise;
    await f.runtime.stop();

    const lookupsBefore = f.lark.memberLookups.length;
    f.paseo.archivedAgents.add("agent-restart-gone");
    f.lark.chatMembers = undefined;
    await f.restart();

    await f.until(async () => (await f.saved()).groupCreations[1]?.state === "needs_reconciliation", "archived on restart resume");
    assert.equal((await f.saved()).groupCreations[1].code, "AGENT_GONE");
    assert.equal(f.lark.memberLookups.length, lookupsBefore);
  });
});

test("F6d-20 consumes identity verification codes in DM/group/app without feedback, verifies valid DM once, and omits plaintext", async t => {
  const f = await setup(t, {
    seed(draft, now) {
      draft.bindings.push({ chatId: "oc_bound_20", agentId: "agent-bound-20", ownerOpenId: OWNER_OPEN_ID, boundAt: now });
    },
  });
  const warn = t.mock.method(console, "warn", () => {});

  const started = await f.rpc("f6.identity.start");
  assert.equal(started.ok, true);
  assert.match(started.codeText, /^F6-ID [0-9a-f]{24}$/);
  assert.equal((await readFile(f.file, "utf8")).includes(started.codeText), false);
  assert.equal((await readFile(f.file, "utf8")).includes(started.codeText.slice(6)), false);

  // Wrong code in DM, right code in bound group, right code from app -> all consumed silently.
  await f.deliverMessage("F6-ID " + "f".repeat(24), { p2p: true, chatId: "dm_bad", openId: OWNER_OPEN_ID, id: "id-bad" });
  await f.deliverMessage(started.codeText, { chatId: "oc_bound_20", openId: OWNER_OPEN_ID, mention: false, id: "id-grp" });
  await f.deliverMessage(started.codeText, { p2p: true, chatId: "dm_app", openId: "cli_bot_sender", senderType: "app", id: "id-app" });
  await tick();

  assert.equal(f.lark.sent.length, 0);
  assert.equal(f.paseo.calls.length, 0);
  assert.equal(warn.mock.callCount(), 0);
  assert.equal((await f.saved()).pairLocks.length, 0);
  assert.equal((await f.rpc("f6.get")).identity, null);

  // Valid DM code verifies sender and consumes challenge.
  await f.deliverMessage(started.codeText, { p2p: true, chatId: "dm_valid", openId: OWNER_OPEN_ID, id: "id-ok" });
  const verifiedState = await f.rpc("f6.get");
  assert.deepEqual(verifiedState.identity, { verifiedAt: f.clock.now() });
  assert.equal(verifiedState.challenge, null);
  assert.equal(f.lark.sent.length, 0);

  // Replaying same code from another user does not overwrite verified identity.
  await f.deliverMessage(started.codeText, { p2p: true, chatId: "dm_replay", openId: OTHER_OPEN_ID, id: "id-replay" });
  assert.equal((await f.saved()).verifiedFeishuIdentity?.openId, OWNER_OPEN_ID);
});

test("F6d-21 keeps f6.get read-only without openId/appId/codeHash and revokes all 5 RPCs cleanly", async t => {
  const f = await setup(t);
  const started = await f.verifyIdentity(OWNER_OPEN_ID);
  const nextChallenge = await f.rpc("f6.identity.start");
  assert.equal(nextChallenge.ok, true);

  f.lark.createChatResults.push({ status: 400, body: { code: 232001, msg: "bad param" } });
  const failedFirst = await f.rpc("f6.create", { agentId: "agent-21-first", previousOperationId: null });
  assert.equal(failedFirst.ok, true);
  await f.until(async () => (await f.saved()).groupCreations[0]?.state === "failed", "first failed op");

  f.lark.createChatResults.push({ body: { code: 0, data: { chat_id: "oc_priv", external: false } } });
  f.lark.memberResults.push({ body: { code: 0, data: { items: [{ member_id: OWNER_OPEN_ID }], has_more: false } } });
  const secondOp = await f.rpc("f6.create", { agentId: "agent-21", previousOperationId: null });
  assert.equal(secondOp.ok, true);
  await f.until(async () => (await f.saved()).groupCreations[1]?.state === "bound", "bound");

  const reqsBeforeGet = f.lark.requests.length;
  const read = await f.rpc("f6.get");
  assert.equal(f.lark.requests.length, reqsBeforeGet, "f6.get must not trigger Feishu HTTP");
  assert.deepEqual(read.operations.map((op: { id: string }) => op.id), [secondOp.operation.id, failedFirst.operation.id]);

  const serialized = JSON.stringify(read);
  for (const secret of [OWNER_OPEN_ID, APP_A, started.codeText.slice(6), nextChallenge.codeText.slice(6)]) {
    assert.equal(serialized.includes(secret), false, `f6.get leaked ${secret}`);
  }
  const disk = await f.saved();
  assert.equal(serialized.includes(disk.feishuIdentityChallenge!.codeHash), false);

  f.revokeRpcs();
  for (const [name, input] of [
    ["f6.get", {}],
    ["f6.identity.start", {}],
    ["f6.create", { agentId: "agent-21", previousOperationId: null }],
    ["f6.retry", { operationId: read.operations[0].id, revision: 1 }],
    ["f6.abandon", { operationId: read.operations[0].id, revision: 1 }],
  ] as const) {
    assert.deepEqual(await f.rpc(name, input), { ok: false, code: "STOPPED" });
  }
});

test("F6d-22 runtime.stop cancels hung POST, retry timers, and 15s member deadline with zero leaks", async t => {
  for (const mode of ["hung-post", "member-backoff", "hung-member"] as const) {
    await t.test(mode, async st => {
      const f = await setup(st);
      await tick();
      const before = process.getActiveResourcesInfo().sort();
      await f.verifyIdentity();

      const postGate = Promise.withResolvers<void>();
      const memberGate = Promise.withResolvers<void>();
      if (mode === "hung-post") {
        f.lark.createChat = async req => {
          await postGate.promise;
          if (req.signal.aborted) throw Error("aborted");
          return { body: { code: 0, data: { chat_id: "oc_late", external: false } } };
        };
      } else if (mode === "member-backoff") {
        f.lark.createChatResults.push({ body: { code: 0, data: { chat_id: "oc_backoff", external: false } } });
        f.lark.memberResults.push({ body: { code: 0, data: { items: [], has_more: false } } });
      } else {
        f.lark.createChatResults.push({ body: { code: 0, data: { chat_id: "oc_hung_m", external: false } } });
        f.lark.chatMembers = async req => {
          await memberGate.promise;
          if (req.signal.aborted) throw Error("aborted");
          return { body: { code: 0, data: { items: [{ member_id: OWNER_OPEN_ID }], has_more: false } } };
        };
      }

      await f.rpc("f6.create", { agentId: `agent-22-${mode}`, previousOperationId: null });
      if (mode === "hung-post") await f.until(() => f.lark.createdChats.length === 1, "hung POST active");
      else if (mode === "member-backoff") await f.until(() => f.lark.memberLookups.length === 1 && f.clock.pending > 0, "backoff timer active");
      else await f.until(() => f.lark.memberLookups.length === 1 && f.clock.pending > 0, "hung member check active");

      const startStop = performance.now();
      await f.runtime.stop();
      assert.ok(performance.now() - startStop <= 1800, "stop finishes within budget");
      assert.equal(f.clock.pending, 0);

      const snapshotAfterStop = await readFile(f.file, "utf8");
      postGate.resolve();
      memberGate.resolve();
      f.clock.advance(20_000);
      await delay(20);

      assert.equal(f.clock.pending, 0);
      assert.equal(await readFile(f.file, "utf8"), snapshotAfterStop);
      await delay(20);
      assert.deepEqual(process.getActiveResourcesInfo().sort(), before);
    });
  }
});
