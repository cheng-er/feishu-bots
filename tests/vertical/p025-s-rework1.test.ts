import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { afterEach, beforeEach, type TestContext } from "node:test";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import { createStatusLane, resetPanelFallbackForTest, type StatusChannel } from "../../server/cards/status-lane.ts";
import { executeStop, type StopAgent, type StopSnapshot } from "../../server/commands/stop.ts";
import { judgeStopCardAction, renderStatusCard } from "../../server/core/status-card.ts";
import type { AgentProgress, CardkitResult, EntityResult, RespondResult, TurnRead } from "../../server/core/types.ts";
import type { AgentPort } from "../../server/paseo/agents.ts";
import { createRoleRuntime, createRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import { preferences } from "../../shared/settings.ts";
import type { Binding, Job, PluginState } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark, wireCardAction, wireEvent, wireMembership, type CardkitCall } from "../fakes/fake-lark.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";
import { readJsonIfPresent } from "../helpers/wait.ts";

const APP_ID = "cli_00000000000000e9";
const ROLE_APP_ID = "cli_00000000000000f9";
const OWNER = "ou_owner_rw1";
const OTHER = "ou_other_rw1";
const CHAT = "oc_group_rw1";
const AGENT = "agent_rw1";
const TZ = "Asia/Shanghai";
const NOW = "2026-11-28T04:34:00.000Z";

beforeEach(() => resetPanelFallbackForTest());
afterEach(() => resetPanelFallbackForTest());

type CardNode = Record<string, unknown>;

function collectNodes(value: unknown, out: CardNode[] = []): CardNode[] {
  if (Array.isArray(value)) {
    for (const item of value) collectNodes(item, out);
  } else if (value && typeof value === "object") {
    const rec = value as CardNode;
    if (typeof rec.tag === "string") out.push(rec);
    for (const child of Object.values(rec)) collectNodes(child, out);
  }
  return out;
}

function buttonsOf(card: unknown): CardNode[] {
  return collectNodes(card).filter(node => node.tag === "button");
}

function bodyElementOf(card: unknown): { content: string } | undefined {
  return collectNodes(card).find(node => node.element_id === "body") as { content: string } | undefined;
}

function streamingModeOf(call: CardkitCall): boolean | undefined {
  return call.op === "settings" ? JSON.parse(call.body.settings).config.streaming_mode : undefined;
}

function deferred<T = void>() {
  return Promise.withResolvers<T>();
}

class ReworkPort implements AgentPort {
  online = true;
  connected = () => this.online;
  busy = false;
  activeTurnId: string | null = "turn-rw1";
  snapshotCalls: string[] = [];
  turnOfCalls: string[] = [];
  cancelCalls: string[] = [];
  sends: string[] = [];
  dispatchSnapshotGate?: Promise<void>;
  finalReplyResult: { kind: "pending" } | { kind: "reply"; text: string } | { kind: "attention"; reason: "interrupted" | "error" } = { kind: "pending" };
  turnItems: Array<{ kind: "assistant"; messageId: string | null; text: string } | { kind: "break" }> = [];
  private readSeq = 0;

  async receiptsSupported() { return true; }
  async snapshot() {
    if (this.dispatchSnapshotGate) await this.dispatchSnapshotGate;
    return { archived: false, busy: this.busy };
  }
  async agentInfo() { return { archived: false, cwd: "/work" }; }
  async tail() { return { epoch: "e", seq: 1 }; }
  async submitted() { return "found" as const; }
  async send(_agentId: string, _text: string, key: string) {
    this.busy = true;
    this.sends.push(key);
    return "accepted" as const;
  }
  async progress(): Promise<AgentProgress> {
    return { turnFound: true, phase: "writing", waiting: false };
  }
  async readTurn(_agentId: string, cursor: { epoch: string; seq: number; turnId: string | null }): Promise<TurnRead> {
    if (this.readSeq >= this.turnItems.length) {
      return { kind: "items", cursor: { ...cursor, turnId: this.activeTurnId ?? "turn-rw1" }, items: [], more: false };
    }
    const items = this.turnItems.slice(this.readSeq);
    this.readSeq = this.turnItems.length;
    return {
      kind: "items",
      cursor: { epoch: cursor.epoch, seq: cursor.seq + items.length, turnId: this.activeTurnId ?? "turn-rw1" },
      items,
      more: false,
    };
  }
  async permissions() { return []; }
  async respondPermission(): Promise<RespondResult> { return { kind: "uncertain" }; }
  async finalReply() { return this.finalReplyResult; }
  async stopSnapshot(agentId: string): Promise<StopSnapshot | null> {
    this.snapshotCalls.push(agentId);
    return { archived: false, busy: this.busy, activeTurnId: this.busy ? this.activeTurnId : null };
  }
  async turnOf(_agentId: string, _after: { epoch: string; seq: number }, requestId: string) {
    this.turnOfCalls.push(requestId);
    return this.activeTurnId;
  }
  async cancelAgent(agentId: string) {
    this.cancelCalls.push(agentId);
    this.busy = false;
    this.activeTurnId = null;
  }
  async close() {}
}

async function setupSingleApp(t: TestContext, opts: { locale?: "zh-CN" | "en"; streaming?: boolean } = {}) {
  const home = await mkdtemp(join(tmpdir(), "feishu-p025s-rw1-"));
  const root = join(home, "plugin-data", "feishu-bots");
  const clock = new FakeClock();
  clock.advance(Date.parse(NOW) - Date.parse(clock.now()));
  const port = new ReworkPort();
  const lark = new FakeLarkHttp();
  const feishu = await lark.install(t);
  lark.chat = () => ({ body: { code: 0, data: { chat_mode: "group", name: "Group" } } });
  const settings = new FakeSettings(opts.locale ?? "zh-CN");

  await writeAppSecret(root, { appId: APP_ID, appSecret: "fixture" });
  const seed = new StateStore({ root });
  await seed.load();
  await seed.update(draft => {
    const binding: Binding = { chatId: CHAT, agentId: AGENT, ownerOpenId: OWNER, boundAt: "2026-11-28T04:00:00.000Z" };
    draft.bindings.push(binding);
  });
  await seed.close();

  const make = () => createRuntime({
    root,
    home: dirname(dirname(root)),
    preferences: settings.registerSettings(preferences),
    connect: async () => port,
    feishu,
    clock,
    timeZone: TZ,
    statusCards: true,
    streaming: opts.streaming === true,
    approvals: false,
  });
  let runtime = make();
  t.after(async () => {
    await runtime.stop();
    await rm(home, { recursive: true, force: true });
  });
  await runtime.start();

  const statePath = join(root, "state.json");
  const state = async () => JSON.parse(await readFile(statePath, "utf8")) as PluginState;
  const savedJob = async (id: string) => (await state()).jobs.find(j => j.id === id);
  const stateIfPresent = () => readJsonIfPresent<PluginState>(statePath);
  const savedJobIfPresent = async (id: string) => (await stateIfPresent())?.jobs.find(j => j.id === id);

  async function until(cond: () => boolean | Promise<boolean>, label: string, stepMs = 0) {
    const end = performance.now() + 20_000;
    while (performance.now() < end) {
      if (await cond()) return;
      if (stepMs > 0) clock.advance(stepMs);
      await delay(15);
    }
    assert.ok(await cond(), label);
  }

  async function sendText(id: string, text: string, sender = OWNER) {
    await lark.invoke(wireEvent({
      sender: { sender_id: { open_id: sender }, sender_type: "user" },
      message: {
        message_id: id,
        chat_id: CHAT,
        chat_type: "group",
        message_type: "text",
        create_time: String(Date.parse(clock.now())),
        content: JSON.stringify({ text }),
        mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
      },
    }));
  }

  async function clickStop(value: unknown, optsClick: { openId?: string; chatId?: string; messageId: string; eventId?: string }) {
    return lark.invoke(wireCardAction(value, {
      openId: optsClick.openId ?? OWNER,
      chatId: optsClick.chatId ?? CHAT,
      messageId: optsClick.messageId,
      eventId: optsClick.eventId ?? "evt-" + Math.random().toString(16).slice(2, 10),
    })) as Promise<{ toast?: { type: string; content: string }; card?: unknown } | undefined>;
  }

  async function startJobAndCard(id: string, text = "@_bot help") {
    await sendText(id, text);
    let found: PluginState["jobs"][number] | undefined;
    await until(async () => {
      const j = await savedJobIfPresent(id);
      if (j?.dispatch === "sent" && Boolean(j.card?.messageId)) {
        found = j;
        return true;
      }
      return false;
    }, "job dispatched and card created", 100);
    assert.ok(found, "job dispatched and card created");
    return { job: found, messageId: found.card!.messageId!, cardId: found.card!.cardId ?? null };
  }

  return {
    root, clock, port, lark, state, savedJob, stateIfPresent, savedJobIfPresent, until, sendText, clickStop, startJobAndCard,
    get runtime() { return runtime; },
    async restart() {
      await runtime.stop();
      runtime = make();
      await runtime.start();
    },
  };
}

// ---------- P025-S-R1 (S-01): 换绑后新主人/新代次不能停旧绑定任务，且排队与已派发走同一个停止入口 ----------

test("P025-S-R1 rebound owner or binding generation cannot stop old binding job, and queued stop uses shared executeStop entry", async t => {
  await t.test("rebound to new owner rejects old pending card as ended with zero side effects", async st => {
    const f = await setupSingleApp(st);
    const gate = deferred<void>();
    st.after(() => gate.resolve());
    const origSnapshot = f.port.snapshot.bind(f.port);
    let reachedSnapshot = false;
    f.port.snapshot = async () => {
      reachedSnapshot = true;
      return origSnapshot();
    };
    f.port.dispatchSnapshotGate = gate.promise;

    const pendingId = "m_rw1_rebind_old";
    await f.sendText(pendingId, "@_bot first task");
    await f.until(async () => reachedSnapshot && Boolean((await f.savedJobIfPresent(pendingId))?.card?.messageId), "old pending card", 100);
    const old = (await f.savedJob(pendingId))!;
    assert.equal(old.dispatch, "pending");
    assert.equal(old.ownerOpenId, OWNER);
    const msg = old.card!.messageId!;

    // Rebind the same chat and agent to OTHER via standard unbind + pairing flow.
    assert.deepEqual(await f.runtime.pairing.remove(CHAT), { removed: true });
    f.port.dispatchSnapshotGate = undefined;
    f.clock.advance(3000);
    const { pairCode } = await f.runtime.pairing.create(AGENT);
    await f.sendText("m_rw1_rebind_pair", pairCode, OTHER);
    await f.until(async () => (await f.stateIfPresent())?.bindings.some(b => b.chatId === CHAT && b.ownerOpenId === OTHER) ?? false,
      "rebound to OTHER", 100);

    // New owner clicks old binding's card -> must be treated as ended card with zero side effects.
    const byNewOwner = await f.clickStop({ action: "stop_job", jobId: pendingId }, { messageId: msg, openId: OTHER });
    assert.deepEqual(byNewOwner, { toast: { type: "info", content: zhCN.cardStopEnded } });

    // Old owner clicking old binding's card after rebind -> also ended with zero side effects.
    const byOldOwner = await f.clickStop({ action: "stop_job", jobId: pendingId }, { messageId: msg, openId: OWNER });
    assert.deepEqual(byOldOwner, { toast: { type: "info", content: zhCN.cardStopEnded } });

    await delay(50);
    assert.equal((await f.savedJob(pendingId))?.stoppedAt, undefined);
    assert.deepEqual(f.port.cancelCalls, []);
    assert.deepEqual(f.port.snapshotCalls, []);
  });

  await t.test("same owner rebinding same agent with new boundAt invalidates old card", async st => {
    const f = await setupSingleApp(st);
    const gate = deferred<void>();
    st.after(() => gate.resolve());
    f.port.dispatchSnapshotGate = gate.promise;
    const pendingId = "m_rw1_same_owner_rebind";
    await f.sendText(pendingId, "@_bot old generation task");
    await f.until(async () => Boolean((await f.savedJobIfPresent(pendingId))?.card?.messageId), "old card created", 100);
    const msg = (await f.savedJob(pendingId))!.card!.messageId!;

    assert.deepEqual(await f.runtime.pairing.remove(CHAT), { removed: true });
    f.port.dispatchSnapshotGate = undefined;
    f.clock.advance(5000);
    const { pairCode } = await f.runtime.pairing.create(AGENT);
    await f.sendText("m_rw1_pair_same", pairCode, OWNER);
    await f.until(async () => (await f.stateIfPresent())?.bindings.some(b => b.chatId === CHAT && b.ownerOpenId === OWNER) ?? false, "rebound same owner", 100);

    const res = await f.clickStop({ action: "stop_job", jobId: pendingId }, { messageId: msg, openId: OWNER });
    assert.deepEqual(res, { toast: { type: "info", content: zhCN.cardStopEnded } });
    await delay(50);
    assert.equal((await f.savedJob(pendingId))?.stoppedAt, undefined);
  });

  await t.test("role group removal and rejoin (new generation) invalidates old role stop card", async st => {
    const root = await mkdtemp(join(tmpdir(), "feishu-p025s-rw1-rolegen-"));
    const clock = new FakeClock();
    clock.advance(Date.parse(NOW) - Date.parse(clock.now()));
    const seed = assembleStorage(root, ROLE_APP_ID);
    await seed.secrets.write({ appId: ROLE_APP_ID, appSecret: "role-secret" });
    await seed.state.load();
    await seed.state.update(draft => {
      draft.f6AppId = ROLE_APP_ID;
      draft.verifiedFeishuIdentity = { appId: ROLE_APP_ID, openId: OWNER, verifiedAt: "2026-11-28T04:00:00.000Z" };
      draft.bindings.push({ chatId: CHAT, agentId: AGENT, ownerOpenId: OWNER, boundAt: "2026-11-28T04:00:00.000Z" });
    });
    await seed.close();

    const roleLark = new FakeLark();
    const port = new ReworkPort();
    const dispatchGate = deferred<void>();
    const roleStorage = assembleStorage(root, ROLE_APP_ID);
    const role = {
      appId: ROLE_APP_ID, name: "RoleBot", description: "", origin: "register" as const, enabled: true,
      managedBy: { appId: APP_ID, openId: OWNER },
      target: { agentId: AGENT, cwd: root, ownerOpenId: OWNER, boundAt: "2026-11-28T04:00:00.000Z" },
    };
    const runtime = createRoleRuntime(role, roleStorage, {
      home: root, clock, claimApplication: async () => async () => {},
      feishuForApp: async () => roleLark.deps,
      connectRole: async () => ({ connected: () => true, close: async () => {}, agent: port }),
      mediaLocale: () => "zh-CN",
    });
    st.after(async () => {
      dispatchGate.resolve();
      await runtime.stop();
      await rm(root, { recursive: true, force: true });
    });
    await runtime.start();
    port.dispatchSnapshotGate = dispatchGate.promise;

    const msg = wireEvent({
      sender: { sender_id: { open_id: OWNER }, sender_type: "user" },
      message: {
        message_id: "m_rw1_role_oldgen", chat_id: CHAT, chat_type: "group", message_type: "text",
        create_time: String(Date.parse(clock.now())), content: JSON.stringify({ text: "@_bot gen1" }),
        mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
      },
    });
    (msg.header as Record<string, unknown>).app_id = ROLE_APP_ID;
    await roleLark.invoke(msg);
    const end = performance.now() + 20_000;
    while (performance.now() < end && !roleStorage.state.get().jobs.find(r => r.id === "m_rw1_role_oldgen")?.card?.messageId) {
      clock.advance(200);
      await delay(15);
    }
    const oldJob = roleStorage.state.get().jobs.find(r => r.id === "m_rw1_role_oldgen")!;
    const oldCardId = oldJob.card!.messageId!;
    const oldGen = oldJob.boundAt;

    // Remove and re-add bot -> group generation changes.
    for (const [type, evtId] of [["im.chat.member.bot.deleted_v1", "evt-rm-1"], ["im.chat.member.bot.added_v1", "evt-add-1"]] as const) {
      const m = wireMembership(type, evtId, CHAT);
      (m.header as Record<string, unknown>).app_id = ROLE_APP_ID;
      await roleLark.invoke(m);
    }
    const newGen = roleStorage.state.get().roleSessions?.find(s => s.chatId === CHAT)?.generation;
    assert.ok(newGen && newGen !== oldGen, "role group generation must advance after remove+rejoin");

    const click = wireCardAction({ action: "stop_job", jobId: "m_rw1_role_oldgen" }, {
      openId: OWNER, chatId: CHAT, messageId: oldCardId, eventId: "evt-rw1-oldgen-click",
    });
    (click.header as Record<string, unknown>).app_id = ROLE_APP_ID;
    const response = await roleLark.invoke(click);
    assert.deepEqual(response, { toast: { type: "info", content: zhCN.cardStopEnded } });
    await delay(50);
    assert.equal(roleStorage.state.get().jobs.find(r => r.id === "m_rw1_role_oldgen")?.stoppedAt, undefined);
    assert.deepEqual(port.cancelCalls, []);
  });

  await t.test("judgeStopCardAction rejects ownerOpenId or boundAt mismatch as ended", () => {
    const job: Job = {
      id: "j_old", chatId: CHAT, agentId: AGENT, ownerOpenId: OWNER, boundAt: "2026-11-28T04:00:00.000Z",
      text: "hi", createdAt: NOW, dispatch: "pending", after: null, reply: null,
      card: { messageId: "om_1", shown: { kind: "queued", endedAt: null }, attempts: 0, nextAt: NOW, closed: false, cardId: null },
    };
    const reboundOwnerState: PluginState = {
      version: 1, seen: [], pairings: [], approvals: [], groupCreations: [], jobs: [job],
      bindings: [{ chatId: CHAT, agentId: AGENT, ownerOpenId: OTHER, boundAt: "2026-11-28T04:35:00.000Z" }],
    };
    assert.deepEqual(
      judgeStopCardAction(reboundOwnerState, { operatorOpenId: OTHER, chatId: CHAT, messageId: "om_1", value: { action: "stop_job", jobId: "j_old" } }),
      { kind: "ended" },
    );
    const reboundGenState: PluginState = {
      version: 1, seen: [], pairings: [], approvals: [], groupCreations: [], jobs: [job],
      bindings: [{ chatId: CHAT, agentId: AGENT, ownerOpenId: OWNER, boundAt: "2026-11-28T04:35:00.000Z" }],
    };
    assert.deepEqual(
      judgeStopCardAction(reboundGenState, { operatorOpenId: OWNER, chatId: CHAT, messageId: "om_1", value: { action: "stop_job", jobId: "j_old" } }),
      { kind: "ended" },
    );
  });

  await t.test("shared executeStop handles queued pending job without host cancel calls and catches persistence failure", async () => {
    const binding: Binding = { chatId: CHAT, agentId: AGENT, ownerOpenId: OWNER, boundAt: "2026-11-28T04:00:00.000Z" };
    const pendingJob: Job = {
      id: "j_pending", chatId: CHAT, agentId: AGENT, ownerOpenId: OWNER, boundAt: "2026-11-28T04:00:00.000Z",
      text: "wait", createdAt: NOW, dispatch: "pending", after: null, reply: null, card: null,
    };
    const hostCalls: string[] = [];
    const agent: StopAgent = {
      stopSnapshot: async () => { hostCalls.push("snapshot"); return { archived: false, busy: true, activeTurnId: "t1" }; },
      turnOf: async () => { hostCalls.push("turnOf"); return "t1"; },
      cancelAgent: async () => { hostCalls.push("cancel"); },
    };
    const stoppedIds: string[] = [];
    const clock = new FakeClock();
    const ok = await executeStop({
      binding,
      jobs: [pendingJob],
      agent,
      clock,
      stillCurrent: () => true,
      stopPending: async (job: Job) => { stoppedIds.push(job.id); return "stopDone"; },
    } as Parameters<typeof executeStop>[0]);
    assert.equal(ok, "stopDone");
    assert.deepEqual(stoppedIds, ["j_pending"]);
    assert.deepEqual(hostCalls, [], "queued stop in shared executeStop must not call host snapshot/cancel");

    // Persistence rejection inside stopPending yields stopRecordFailed with zero throw.
    const failed = await executeStop({
      binding,
      jobs: [pendingJob],
      agent,
      clock,
      stillCurrent: () => true,
      stopPending: async () => { throw new Error("disk failure"); },
    } as Parameters<typeof executeStop>[0]);
    assert.equal(failed, "stopRecordFailed");
    assert.deepEqual(hostCalls, []);
  });
});

// ---------- P025-S-R2 (S-02): 角色与单应用排队停止写盘失败零 unhandledRejection 并走既有失败反馈 ----------

test("P025-S-R2 queued stop persistence failure produces zero unhandledRejection and sends stopRecordFailed feedback", async t => {
  await t.test("multi-bot role queued stop write rejection", async st => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    st.after(() => {
      process.off("unhandledRejection", onUnhandled);
      assert.deepEqual(unhandled, [], "zero unhandledRejection expected");
    });

    const root = await mkdtemp(join(tmpdir(), "feishu-p025s-rw1-role-"));
    const clock = new FakeClock();
    clock.advance(Date.parse(NOW) - Date.parse(clock.now()));
    const seed = assembleStorage(root, ROLE_APP_ID);
    await seed.secrets.write({ appId: ROLE_APP_ID, appSecret: "role-secret" });
    await seed.state.load();
    await seed.state.update(draft => {
      draft.f6AppId = ROLE_APP_ID;
      draft.verifiedFeishuIdentity = { appId: ROLE_APP_ID, openId: OWNER, verifiedAt: "2026-11-28T04:00:00.000Z" };
      draft.bindings.push({ chatId: CHAT, agentId: AGENT, ownerOpenId: OWNER, boundAt: "2026-11-28T04:00:00.000Z" });
    });
    await seed.close();

    const roleLark = new FakeLark();
    const port = new ReworkPort();
    const dispatchGate = deferred<void>();

    const roleStorage = assembleStorage(root, ROLE_APP_ID);
    const role = {
      appId: ROLE_APP_ID, name: "RoleBot", description: "", origin: "register" as const, enabled: true,
      managedBy: { appId: APP_ID, openId: OWNER },
      target: { agentId: AGENT, cwd: root, ownerOpenId: OWNER, boundAt: "2026-11-28T04:00:00.000Z" },
    };
    const runtime = createRoleRuntime(role, roleStorage, {
      home: root, clock, claimApplication: async () => async () => {},
      feishuForApp: async () => roleLark.deps,
      connectRole: async () => ({ connected: () => true, close: async () => {}, agent: port }),
      mediaLocale: () => "zh-CN",
    });
    st.after(async () => {
      dispatchGate.resolve();
      await runtime.stop();
      await rm(root, { recursive: true, force: true });
    });
    await runtime.start();
    port.dispatchSnapshotGate = dispatchGate.promise;

    async function until(cond: () => boolean, label: string, stepMs = 0) {
      const end = performance.now() + 20_000;
      while (!cond() && performance.now() < end) {
        if (stepMs > 0) clock.advance(stepMs);
        await delay(15);
      }
      assert.ok(cond(), label);
    }

    const queuedId = "m_rw1_role_queued";
    const pending = wireEvent({
      sender: { sender_id: { open_id: OWNER }, sender_type: "user" },
      message: {
        message_id: queuedId, chat_id: CHAT, chat_type: "group", message_type: "text",
        create_time: String(Date.parse(clock.now())), content: JSON.stringify({ text: "@_bot queued task" }),
        mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
      },
    });
    (pending.header as Record<string, unknown>).app_id = ROLE_APP_ID;
    await roleLark.invoke(pending);
    await until(() => {
      const j = roleStorage.state.get().jobs.find(row => row.id === queuedId);
      return j?.dispatch === "pending" && Boolean(j.card?.messageId);
    }, "role queued card created", 200);
    const queued = roleStorage.state.get().jobs.find(row => row.id === queuedId)!;

    const origUpdate = roleStorage.state.update.bind(roleStorage.state);
    let rejected = false;
    roleStorage.state.update = (mutate, beforePublish) => {
      if (!rejected && mutate.toString().includes("stoppedAt")) {
        rejected = true;
        return Promise.reject(new Error("REVIEW injected queued-stop disk failure"));
      }
      return origUpdate(mutate, beforePublish);
    };

    const click = wireCardAction({ action: "stop_job", jobId: queuedId }, {
      openId: OWNER, chatId: CHAT, messageId: queued.card!.messageId!, eventId: "evt-rw1-role-stop",
    });
    (click.header as Record<string, unknown>).app_id = ROLE_APP_ID;
    const response = await roleLark.invoke(click);
    assert.deepEqual(response, { toast: { type: "info", content: zhCN.cardStopping } });
    assert.equal(rejected, true);
    await delay(80);
    assert.deepEqual(unhandled, [], "queued stop rejection must not produce unhandledRejection");

    await until(
      () => roleLark.patched.some(p => JSON.stringify(p.card).includes(zhCN.cardStopUncertain)),
      "uncertain status card patch sent on stopRecordFailed",
      250,
    );
    const uncertainPatch = roleLark.patched.findLast(p => JSON.stringify(p.card).includes(zhCN.cardStopUncertain))!;
    assert.ok(JSON.stringify(uncertainPatch.card).includes(zhCN.cardStopUncertainDetail), "must show Paseo hint");
    assert.equal(roleLark.sent.filter(s => s.uuid.startsWith("stop:")).length, 0, "button click must not send extra notice");

    // Job can still finish normally after failed stop write.
    port.finalReplyResult = { kind: "reply", text: "finished after disk hiccup" };
    dispatchGate.resolve();
    await until(() => roleStorage.state.get().jobs.find(row => row.id === queuedId)?.card?.closed === true, "card closes normally", 500);
    assert.deepEqual(unhandled, []);
  });
});

// ---------- P025-S-R3 (S-03): 流式路径重启终态（确认正文整卡撤按钮；不能确认正文走 st 保留正文并带终态时间） ----------

test("P025-S-R3 streaming terminal recovery preserves preview when body unconfirmed (with time in st) and full-updates when body confirmed", async t => {
  await t.test("restarted lane with no stream record keeps partial st update with terminal text and time", async st => {
    const root = await mkdtemp(join(tmpdir(), "feishu-p025s-rw1-s3a-"));
    const store = new StateStore({ root });
    await store.load();
    const clock = new FakeClock();
    const calls: Array<{ method: string; args: unknown[] }> = [];
    const channel: StatusChannel = {
      async sendCard() { return { kind: "sent", messageId: "json" }; },
      async patchCard() { return { kind: "sent", messageId: "json" }; },
      async uploadImage() { return "img"; },
      async createCardEntity(): Promise<EntityResult> { return { kind: "created", cardId: "card_new" }; },
      async sendCardEntity() { return { kind: "sent", messageId: "entity" }; },
      async updateCardEntity(cardId, card, sequence): Promise<CardkitResult> {
        calls.push({ method: "updateCardEntity", args: [cardId, card, sequence] });
        return { kind: "ok" };
      },
      async streamCardContent(cardId, elementId, text, sequence): Promise<CardkitResult> {
        calls.push({ method: "streamCardContent", args: [cardId, elementId, text, sequence] });
        return { kind: "ok" };
      },
      async setCardStreaming(cardId, config, sequence): Promise<CardkitResult> {
        calls.push({ method: "setCardStreaming", args: [cardId, config, sequence] });
        return { kind: "ok" };
      },
    };
    const makeLane = () => createStatusLane({
      store, clock, channel, texts: () => en, isActive: () => true, timeZone: "UTC",
      progressOf: () => ({ turnFound: true, phase: "writing", waiting: false }),
      streaming: true, previewOf: () => null,
    });
    let lane = makeLane();
    st.after(async () => {
      await lane.stop();
      await store.close();
      await rm(root, { recursive: true, force: true });
    });

    await store.update(draft => {
      draft.jobs.push({
        id: "job", chatId: CHAT, agentId: AGENT, text: "go", createdAt: "2026-01-01T00:00:00.000Z",
        dispatch: "sent", after: { epoch: "e", seq: 1 }, reply: null, card: null,
      });
    });
    lane.kick("job");
    const createDeadline = performance.now() + 20_000;
    while (!store.get().jobs[0].card?.messageId && performance.now() < createDeadline) {
      clock.advance(500);
      await tick();
      await delay(5);
    }
    assert.equal(store.get().jobs[0].card?.cardId, "card_new");

    // Restart lane -> memory wiped; no record for card_new.
    await lane.stop();
    lane = makeLane();
    const offset = calls.length;
    clock.advance(15_000);
    await store.update(draft => { draft.jobs[0].stoppedAt = clock.now(); });
    lane.kick("job");
    const closeDeadline = performance.now() + 20_000;
    while (!store.get().jobs[0].card?.closed && performance.now() < closeDeadline) {
      clock.advance(1000);
      await tick();
      await delay(5);
    }
    assert.equal(store.get().jobs[0].card?.closed, true);
    const after = calls.slice(offset);
    assert.equal(after.filter(c => c.method === "updateCardEntity").length, 0, "unconfirmed body after restart must not full-overwrite");
    const stCall = after.find(c => c.method === "streamCardContent" && c.args[1] === "st");
    assert.ok(stCall, "must update st via streamCardContent");
    const stText = String(stCall.args[2]);
    assert.match(stText, /\*\*Stopped\*\*/, "st text must show terminal status");
    assert.match(stText, /00:00/, "st text must include formatted time HH:MM");
  });

  await t.test("restarted runtime with empty stream record preserves displayed preview body and updates st with time", async st => {
    const f = await setupSingleApp(st, { locale: "zh-CN", streaming: true });
    const id = "m_rw1_stream_restart";
    const { messageId } = await f.startJobAndCard(id);
    f.port.turnItems.push({ kind: "assistant", messageId: "am1", text: "已展示正文" });
    await f.until(() => f.lark.cardkitCalls.some(c => c.op === "update" && bodyElementOf(JSON.parse(c.body.card.data))?.content === "已展示正文"),
      "initial body displayed", 500);
    f.port.turnItems.push({ kind: "assistant", messageId: "am1", text: "，仍须保留" });
    await f.until(() => f.lark.cardkitCalls.some(c => c.op === "content" && c.elementId === "body" && c.body.content === "已展示正文，仍须保留"),
      "second body chunk streamed", 500);

    const offset = f.lark.cardkitCalls.length;
    await f.restart();
    // Advance briefly so runBody can observe null preview before interrupt arrives.
    f.clock.advance(500);
    await delay(30);
    f.port.finalReplyResult = { kind: "attention", reason: "interrupted" };
    await f.until(async () => (await f.savedJobIfPresent(id))?.card?.closed === true, "interrupted closed after restart", 500);

    const after = f.lark.cardkitCalls.slice(offset);
    assert.equal(after.filter(c => c.op === "update").length, 0, "must NOT full-update and wipe unconfirmed preview body");
    const stCall = after.findLast(c => c.op === "content" && c.elementId === "st");
    assert.ok(stCall, "must update st element with terminal label and time");
    assert.match(String(stCall.body.content), /\*\*已中断\*\*/);
    assert.match(String(stCall.body.content), /\d{2}:\d{2}/);

    // Retained old Stop button on restarted card still returns ended toast with zero side effects.
    const clickRes = await f.clickStop({ action: "stop_job", jobId: id }, { messageId });
    assert.deepEqual(clickRes, { toast: { type: "info", content: zhCN.cardStopEnded } });
    assert.deepEqual(f.port.cancelCalls, []);
  });

  await t.test("confirmed in-memory body disables streaming, full-updates without Stop button, keeps body and time", async st => {
    const f = await setupSingleApp(st, { locale: "zh-CN", streaming: true });
    const id = "m_rw1_stream_confirmed";
    await f.startJobAndCard(id);
    f.port.turnItems.push({ kind: "assistant", messageId: "am1", text: "已确认正文" });
    await f.until(() => f.lark.cardkitCalls.some(c => c.op === "update" && bodyElementOf(JSON.parse(c.body.card.data))?.content === "已确认正文"),
      "confirmed body displayed", 500);
    f.port.turnItems.push({ kind: "assistant", messageId: "am1", text: "，继续" });
    await f.until(() => f.lark.cardkitCalls.some(c => c.op === "content" && c.elementId === "body"), "streaming body on", 500);

    const offset = f.lark.cardkitCalls.length;
    f.port.finalReplyResult = { kind: "attention", reason: "interrupted" };
    await f.until(async () => (await f.savedJobIfPresent(id))?.card?.closed === true, "interrupted closed", 500);

    const after = f.lark.cardkitCalls.slice(offset);
    const offIdx = after.findIndex(c => streamingModeOf(c) === false);
    assert.ok(offIdx >= 0, "must turn streaming off before full update");
    const update = after.slice(offIdx + 1).find(c => c.op === "update");
    assert.ok(update, "must full-update when body is confirmed in memory");
    const finalCard = JSON.parse(update.body.card.data);
    assert.deepEqual(buttonsOf(finalCard), []);
    assert.equal(bodyElementOf(finalCard)?.content, "已确认正文，继续");
    assert.match(JSON.stringify(finalCard), /\d{2}:\d{2}/);
  });
});

// ---------- P025-S-R4 (S-04): 有转圈图时顶行左右两栏（左栏转圈图 + 阶段标签，右栏停止按钮） ----------

test("P025-S-R4 active status card with spinnerKey and jobId renders a two-column top row", () => {
  for (const kind of ["thinking", "tool", "writing", "waiting"] as const) {
    const card = renderStatusCard(
      { kind, endedAt: null },
      { texts: zhCN, spinnerKey: "img_fixture", jobId: "job_fixture" },
    ) as {
      body: { elements: Array<{ tag: string; horizontal_spacing: string; columns: Array<{ width: string; weight?: number; elements: Array<{ tag: string }> }> }> };
    };
    const top = card.body.elements[0];
    assert.equal(top.tag, "column_set", kind);
    assert.equal(top.horizontal_spacing, "8px", kind);
    assert.equal(top.columns.length, 2, kind + " must render a 2-column top row");
    assert.equal(top.columns[0].width, "weighted");
    assert.equal(top.columns[0].weight, 1);
    assert.deepEqual(top.columns[0].elements.map(e => e.tag), ["img", "markdown"], kind + " left column holds spinner and phase tag");
    assert.equal(top.columns[1].width, "auto");
    assert.deepEqual(top.columns[1].elements.map(e => e.tag), ["button"], kind + " right column holds Stop button");
  }

  // Queued has no spinner and still uses 2 columns: [markdown] | [button].
  const queued = renderStatusCard(
    { kind: "queued", endedAt: null },
    { texts: zhCN, spinnerKey: "img_fixture", jobId: "job_fixture" },
  ) as {
    body: { elements: Array<{ columns: Array<{ width: string; elements: Array<{ tag: string }> }> }> };
  };
  assert.equal(queued.body.elements[0].columns.length, 2);
  assert.deepEqual(queued.body.elements[0].columns[0].elements.map(e => e.tag), ["markdown"]);
  assert.deepEqual(queued.body.elements[0].columns[1].elements.map(e => e.tag), ["button"]);

  // Backward compatibility without jobId: keeps original 2-column [28px img, weighted markdown].
  const legacy = renderStatusCard(
    { kind: "thinking", endedAt: null },
    { texts: zhCN, spinnerKey: "img_fixture" },
  ) as {
    body: { elements: Array<{ horizontal_spacing: string; columns: Array<{ width: string; elements: Array<{ tag: string }> }> }> };
  };
  assert.equal(legacy.body.elements[0].horizontal_spacing, "4px");
  assert.deepEqual(legacy.body.elements[0].columns.map(c => c.width), ["28px", "weighted"]);
});
