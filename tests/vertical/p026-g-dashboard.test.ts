import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createBotCoordinator } from "../../server/bots/coordinator.ts";
import { managementListCard, type ManagementRow } from "../../server/bots/management-cards.ts";
import { createManagementHandler } from "../../server/bots/management-handler.ts";
import { ManagementService, roleGeneration } from "../../server/bots/management.ts";
import { CARD_ACTION_BUDGET_MS, cardActionHandler } from "../../server/channel/feishu/card-action.ts";
import { createRuntime } from "../../server/runtime.ts";
import type { PreferenceSource } from "../../server/settings/preferences.ts";
import { AgentOwnership, BotCatalogStore } from "../../server/store/bot-catalog.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark, wireCardAction, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { waitUntil } from "../helpers/wait.ts";

type Node = Record<string, any>;

function nodes(card: unknown, out: Node[] = []): Node[] {
  if (Array.isArray(card)) for (const item of card) nodes(item, out);
  else if (card && typeof card === "object") {
    const rec = card as Node;
    if (typeof rec.tag === "string") out.push(rec);
    for (const value of Object.values(rec)) nodes(value, out);
  }
  return out;
}

function allTexts(card: unknown): string[] {
  return nodes(card)
    .filter(n => (n.tag === "plain_text" || n.tag === "markdown") && typeof n.content === "string")
    .map(n => n.content as string);
}

function findButtons(card: unknown): Node[] {
  return nodes(card).filter(n => n.tag === "button");
}

function findOverflows(card: unknown): Node[] {
  return nodes(card).filter(n => n.tag === "overflow");
}

const MANAGER_ID = "cli_0000000000002600";
const APP_A = "cli_0000000000002601";
const APP_B = "cli_0000000000002602";
const APP_C = "cli_0000000000002603";
const APP_D = "cli_0000000000002604";
const APP_E = "cli_0000000000002605";
const APP_F = "cli_0000000000002606";
const VERIFIED_AT = "2026-11-29T08:00:00.000Z";

type RoleSeed = {
  appId: string;
  name: string;
  agentId: string;
  enabled?: boolean;
  archived?: boolean;
  connectionFailed?: boolean;
  pendingApprovals?: number;
  inFlightJobs?: number;
  managementRevision?: string;
};

async function createDashboardCoordinatorFixture(t: TestContext, roles: RoleSeed[]) {
  const root = await mkdtemp(join(tmpdir(), "p026g-dash-"));
  const manager = assembleStorage(root);
  await manager.secrets.write({ appId: MANAGER_ID, appSecret: "manager-secret" });
  await manager.state.update(s => {
    s.f6AppId = MANAGER_ID;
    s.verifiedFeishuIdentity = { appId: MANAGER_ID, openId: "owner", verifiedAt: VERIFIED_AT };
  });
  await manager.close();

  const apps: Record<string, unknown> = {};
  const roleLarks = new Map<string, FakeLark>();
  const roleSeeds = new Map<string, RoleSeed>();

  for (const seed of roles) {
    roleSeeds.set(seed.appId, seed);
    const lark = new FakeLark();
    roleLarks.set(seed.appId, lark);
    const roleStorage = assembleStorage(root, seed.appId);
    await roleStorage.secrets.write({ appId: seed.appId, appSecret: "role-secret" });
    await roleStorage.state.update(s => {
      s.f6AppId = seed.appId;
      s.verifiedFeishuIdentity = { appId: seed.appId, openId: "owner", verifiedAt: VERIFIED_AT };
      for (let i = 0; i < (seed.inFlightJobs ?? 0); i++) {
        s.jobs.push({
          id: `job-${seed.appId}-${i}`,
          chatId: "oc_dm",
          agentId: seed.agentId,
          text: "working",
          createdAt: VERIFIED_AT,
          dispatch: "sent",
          after: { epoch: "e1", seq: i },
          reply: null,
          card: null,
          appId: seed.appId,
          ownerOpenId: "owner",
          boundAt: VERIFIED_AT,
          requestKey: `req-${seed.appId}-${i}`,
        });
      }
      for (let i = 0; i < (seed.pendingApprovals ?? 0); i++) {
        s.approvals.push({
          id: `ap-${seed.appId}-${i}`,
          jobId: `job-${seed.appId}-0`,
          chatId: "oc_dm",
          agentId: seed.agentId,
          requestId: `perm-${seed.appId}-${i}`,
          kind: "tool",
          title: "Run command",
          body: "cmd",
          choices: [{ id: "allow", label: "Allow", reply: { behavior: "allow" } }],
          nonce: `${i}`.padStart(32, "a"),
          state: "open",
          chosen: null,
          note: null,
          messageId: `om_ap_${i}`,
          attempts: 0,
          nextAt: VERIFIED_AT,
          createdAt: VERIFIED_AT,
          appId: seed.appId,
          ownerOpenId: "owner",
          boundAt: VERIFIED_AT,
        });
      }
    });
    await roleStorage.close();
    apps[seed.appId] = {
      appId: seed.appId,
      name: seed.name,
      description: "",
      origin: "import",
      enabled: seed.enabled ?? true,
      ...(seed.managementRevision ? { managementRevision: seed.managementRevision } : {}),
      managedBy: { appId: MANAGER_ID, openId: "owner" },
      target: { agentId: seed.agentId, cwd: root, ownerOpenId: "owner", boundAt: VERIFIED_AT },
    };
  }

  await writeFile(join(root, "bots.v2.json"), JSON.stringify({
    version: 2,
    legacy: { layout: "root" },
    apps,
  }));

  const makeCoordinator = () => {
    const managerLark = new FakeLark();
    const sent: { messageId: string; card: Node }[] = [];
    const feishu = {
      ...managerLark.deps,
      createClient: (cred: any, signal: any, purpose: any) => {
        const client = managerLark.deps.createClient(cred, signal, purpose);
        const origCreate = client.im.v1.message.create;
        client.im.v1.message.create = async (req: any) => {
          if (req.params.receive_id_type !== "open_id") return origCreate(req);
          const card = JSON.parse(req.data.content) as Node;
          const messageId = `mgr-msg-${sent.length + 1}`;
          sent.push({ messageId, card });
          return { code: 0, data: { message_id: messageId, chat_id: "mgr-dm" } };
        };
        return client;
      },
    };
    const clock = new FakeClock();
    const host = new FakePaseo(clock);
    const preferences = {
      read: async () => ({ status: "ready", values: { locale: "zh-CN" } }),
      subscribe: () => () => {},
    } as unknown as PreferenceSource;
    let coordinator!: ReturnType<typeof createBotCoordinator>;
    coordinator = createBotCoordinator({
      root,
      home: root,
      clock,
      preferences,
      feishu,
      connect: async () => host,
      managementAvailable: () => coordinator.managementAvailable(),
      claimApplication: async () => async () => {},
      feishuForApp: async appId => {
        const seed = roleSeeds.get(appId);
        if (seed?.connectionFailed) {
          const broken = new FakeLark();
          broken.botInfo = new Error("offline");
          broken.autoReady = false;
          return broken.deps;
        }
        return (roleLarks.get(appId) ?? new FakeLark()).deps;
      },
      connectRole: async (_home, opts) => {
        const appId = opts.clientId.replace(/^feishu-bots:/, "");
        const seed = roleSeeds.get(appId);
        return {
          connected: () => !seed?.connectionFailed,
          close: async () => {},
          agent: {
            receiptsSupported: async () => true,
            snapshot: async () => ({ archived: seed?.archived === true, busy: (seed?.inFlightJobs ?? 0) > 0 }),
            tail: async () => ({ epoch: "e1", seq: 0 }),
            submitted: async () => "missing" as const,
            send: async () => "accepted" as const,
            permissions: async () => Array.from({ length: seed?.pendingApprovals ?? 0 }, (_, i) => ({
              requestId: `perm-${seed!.appId}-${i}`,
              kind: "tool" as const,
              name: "shell",
              title: "Run command",
              description: null,
              detail: "cmd",
              planText: null,
              actions: [{ id: "allow", label: "Allow", behavior: "allow" as const }],
              questions: [],
            })),
            finalReply: async () => ({ kind: "pending" as const }),
            stopSnapshot: async () => ({ archived: seed?.archived === true, busy: false, activeTurnId: null }),
            turnOf: async () => null,
            cancelAgent: async () => {},
          },
        };
      },
      setupRegisterApp: async () => { throw new Error("unexpected register"); },
    }, createRuntime);
    const openMenu = async (operatorOpenId = "owner") => {
      const ev = wireEvent({ event_key: "list_bots", operator: { operator_id: { open_id: operatorOpenId } } }, "application.bot.menu_v6");
      (ev.header as any).app_id = MANAGER_ID;
      await managerLark.invoke(ev);
    };
    const click = async (value: unknown, messageId: string, opts: { option?: string; openId?: string; chatId?: string; eventId?: string } = {}) => {
      const action = wireCardAction(value, {
        openId: opts.openId ?? "owner",
        chatId: opts.chatId ?? "mgr-dm",
        messageId,
        eventId: opts.eventId ?? `evt-${Math.random().toString(36).slice(2)}`,
      });
      if (opts.option !== undefined) {
        (action.event.action as any).tag = "overflow";
        (action.event.action as any).option = opts.option;
      }
      (action.header as any).app_id = MANAGER_ID;
      return (await managerLark.invoke(action)) as Record<string, any>;
    };
    return { coordinator, managerLark, sent, clock, openMenu, click };
  };

  const instances: ReturnType<typeof makeCoordinator>[] = [];
  const startInstance = async () => {
    const inst = makeCoordinator();
    instances.push(inst);
    await inst.coordinator.start();
    return inst;
  };
  t.after(async () => {
    for (const inst of instances.reverse()) {
      await inst.coordinator.dispose().catch(() => {});
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  return { root, roleSeeds, startInstance };
}

test("P026-G-01 3 只机器人（A 空闲、B 有 2 张确认卡、C 会话已关闭）：排序 B、C、A，顶部「有 2 项等你确认」，B 显示「等你确认（2 张）」", async t => {
  const f = await createDashboardCoordinatorFixture(t, [
    { appId: APP_A, name: "A-空闲", agentId: "agent-a" },
    { appId: APP_B, name: "B-确认", agentId: "agent-b", pendingApprovals: 2, inFlightJobs: 1 },
    { appId: APP_C, name: "C-关闭", agentId: "agent-c", archived: true },
  ]);
  const inst = await f.startInstance();
  await inst.openMenu();
  assert.equal(inst.sent.length, 1);
  assert.equal(inst.managerLark.patched.length, 1);
  const card = inst.managerLark.patched[0]!.card;
  const texts = allTexts(card);
  const joined = texts.join("\n");

  // Top summary banner
  assert.ok(joined.includes("有 2 项等你确认"), `expected top banner in:\n${joined}`);

  // Exact status labels
  assert.ok(joined.includes("等你确认（2 张）"), `expected waiting(2) label in:\n${joined}`);
  assert.ok(joined.includes("会话已关闭"), `expected session_closed label in:\n${joined}`);
  assert.ok(joined.includes("空闲"), `expected idle label in:\n${joined}`);

  // Exact ordering: B (waiting) -> C (session_closed) -> A (idle)
  const posB = joined.indexOf("B-确认");
  const posC = joined.indexOf("C-关闭");
  const posA = joined.indexOf("A-空闲");
  assert.ok(posB >= 0 && posC >= 0 && posA >= 0, "all 3 bots must appear");
  assert.ok(posB < posC && posC < posA, `expected order B < C < A, got B=${posB}, C=${posC}, A=${posA}`);

  // All 6 statuses + same-tier alphabetical order boundary check
  const allSix = managementListCard([
    { appId: APP_F, name: "F-停用", status: "disabled", dashboardStatus: "disabled", model: "m", cwd: "/f", generation: "g6" },
    { appId: APP_E, name: "E-空闲", status: "online", dashboardStatus: "idle", model: "m", cwd: "/e", generation: "g5" },
    { appId: APP_D, name: "D-出错", status: "error", dashboardStatus: "error", model: "m", cwd: "/d", generation: "g4" },
    { appId: APP_C, name: "C-会话关", status: "online", dashboardStatus: "session_closed", model: "m", cwd: "/c", generation: "g3" },
    { appId: APP_B, name: "B-忙碌", status: "online", dashboardStatus: "busy", model: "m", cwd: "/b", generation: "g2" },
    { appId: APP_A, name: "A-等确认", status: "online", dashboardStatus: "waiting", pendingApprovals: 3, model: "m", cwd: "/a", generation: "g1" },
  ] as ManagementRow[], { locale: "zh-CN" });
  const sixText = allTexts(allSix).join("\n");
  assert.ok(sixText.includes("有 3 项等你确认"));
  assert.ok(sixText.includes("等你确认（3 张）"));
  assert.ok(sixText.includes("正在处理"));
  assert.ok(sixText.includes("会话已关闭"));
  assert.ok(sixText.includes("出错"));
  assert.ok(sixText.includes("空闲"));
  assert.ok(sixText.includes("已停用"));
  const positions = ["A-等确认", "B-忙碌", "C-会话关", "D-出错", "E-空闲", "F-停用"].map(n => sixText.indexOf(n));
  for (let i = 1; i < positions.length; i++) {
    assert.ok(positions[i - 1]! < positions[i]!, `expected sorted order for index ${i}: ${JSON.stringify(positions)}`);
  }
});

test("P026-G-02 都空闲：没有顶部「有 N 项等你确认」这一行", async t => {
  const f = await createDashboardCoordinatorFixture(t, [
    { appId: APP_A, name: "Alpha", agentId: "agent-a" },
    { appId: APP_B, name: "Beta", agentId: "agent-b" },
  ]);
  const inst = await f.startInstance();
  await inst.openMenu();
  const card = inst.managerLark.patched[0]!.card;
  const joined = allTexts(card).join("\n");
  assert.equal(/有 \d+ 项等你确认/.test(joined), false, `must omit banner when all idle:\n${joined}`);
  assert.ok(joined.includes("空闲"));
});

test("P026-G-03 点「刷新」：卡片原地更新成最新状态；非主人点击拒绝", async t => {
  const f = await createDashboardCoordinatorFixture(t, [
    { appId: APP_A, name: "Alpha", agentId: "agent-a" },
    { appId: APP_B, name: "Beta", agentId: "agent-b" },
  ]);
  const inst = await f.startInstance();
  await inst.openMenu();
  const initialCard = inst.managerLark.patched[0]!.card;
  const refreshBtn = findButtons(initialCard).find(b => b.text?.content === "刷新");
  assert.ok(refreshBtn, "dashboard card must include a 刷新 button");
  const refreshValue = refreshBtn.behaviors[0].value;

  // Non-owner click must be rejected without returning a card
  const intruderRes = await inst.click(refreshValue, "mgr-msg-1", { openId: "intruder" });
  assert.equal(intruderRes.toast?.type, "error");
  assert.equal(intruderRes.card, undefined);

  // Now Beta's session becomes archived (closed)
  f.roleSeeds.get(APP_B)!.archived = true;

  const res = await inst.click(refreshValue, "mgr-msg-1");
  assert.equal(inst.sent.length, 1, "refresh must update in place without sending a new card");
  assert.equal(res.card?.type, "raw");
  const refreshedText = allTexts(res.card.data).join("\n");
  assert.ok(refreshedText.includes("会话已关闭"), `expected updated status 会话已关闭 in:\n${refreshedText}`);
  assert.ok(refreshedText.indexOf("Beta") < refreshedText.indexOf("Alpha"), "Beta (session_closed) must now sort before Alpha (idle)");
});

test("P026-G-04 列表卡发出后插件重启，再点某行的「停用」：照常进入原地确认，不另发卡", async t => {
  const f = await createDashboardCoordinatorFixture(t, [
    { appId: APP_A, name: "Alpha", agentId: "agent-a" },
  ]);
  const beforeRestart = await f.startInstance();
  await beforeRestart.openMenu();
  const listCard = beforeRestart.managerLark.patched[0]!.card;
  const overflow = findOverflows(listCard).find(o => o.value?.appId === APP_A);
  assert.ok(overflow, "row must have overflow action");
  assert.equal(typeof overflow.value.managementRevision, "string", "button value must carry managementRevision");

  // Simulate full plugin restart (new coordinator + new handler instance, zero in-memory card map)
  await beforeRestart.coordinator.dispose();
  const afterRestart = await f.startInstance();

  const res = await afterRestart.click(overflow.value, "mgr-msg-1", { option: "disable" });
  assert.equal(afterRestart.sent.length, 0, "must not send a new confirmation card");
  assert.equal(res.card?.type, "raw", "must return in-place confirmation card");
  const confirmText = allTexts(res.card.data).join("\n");
  assert.ok(confirmText.includes("确定停用 Alpha？"), `expected inline disable prompt in:\n${confirmText}`);
  const btns = findButtons(res.card.data).map(b => b.text?.content);
  assert.ok(btns.includes("确定") && btns.includes("取消"), `expected 确定/取消 buttons, got ${JSON.stringify(btns)}`);
});

test("P026-G-05 列表卡发出后别处改了机器人（managementRevision 变了），再点：回「这张卡已过期…」，不执行", async t => {
  const f = await createDashboardCoordinatorFixture(t, [
    { appId: APP_A, name: "Alpha", agentId: "agent-a" },
  ]);
  const inst = await f.startInstance();
  await inst.openMenu();
  const listCard = inst.managerLark.patched[0]!.card;
  const overflow = findOverflows(listCard).find(o => o.value?.appId === APP_A)!;
  assert.ok(overflow);

  // Mutate the bot elsewhere via ManagementService.rename (changes managementRevision on disk)
  const svc = await inst.coordinator.management();
  const rows = await svc.listLocal();
  await svc.rename(
    { managerAppId: MANAGER_ID, ownerOpenId: "owner", chatId: "other", messageId: "other", privateChat: true, verifiedAt: VERIFIED_AT },
    APP_A,
    rows[0]!.generation,
    "Alpha-Renamed",
  );

  // Now click disable on the stale card
  const staleRes = await inst.click(overflow.value, "mgr-msg-1", { option: "disable" });
  assert.equal(staleRes.toast?.type, "error");
  assert.match(staleRes.toast?.content ?? "", /这张卡已过期/);
  assert.equal(staleRes.card, undefined, "stale click must not enter confirmation");
  assert.equal(inst.sent.length, 1, "stale click must not send any card");
  assert.equal((await svc.listLocal())[0]!.status, "online", "bot must remain online");
});

test("P026-G-06 点「移除」→「确定」：执行移除，列表原地刷新，没另发卡；连点「确定」只执行一次", async t => {
  const f = await createDashboardCoordinatorFixture(t, [
    { appId: APP_A, name: "Alpha", agentId: "agent-a" },
    { appId: APP_B, name: "Beta", agentId: "agent-b" },
  ]);
  const inst = await f.startInstance();
  await inst.openMenu();
  const listCard = inst.managerLark.patched[0]!.card;
  const overflowA = findOverflows(listCard).find(o => o.value?.appId === APP_A)!;

  // Click Remove -> enters inline confirmation on the SAME card
  const confirmStep = await inst.click(overflowA.value, "mgr-msg-1", { option: "delete" });
  assert.equal(inst.sent.length, 1, "must NOT send a separate confirmation card");
  assert.equal(confirmStep.card?.type, "raw");
  const promptText = allTexts(confirmStep.card.data).join("\n");
  assert.ok(promptText.includes("确定移除 Alpha？移除后这个机器人不再回复。"), `expected exact inline delete copy in:\n${promptText}`);

  const confirmBtn = findButtons(confirmStep.card.data).find(b => b.text?.content === "确定");
  assert.ok(confirmBtn, "inline delete confirmation must have 确定 button");

  // Rapid double-click on 确定 (L-ONE-OPERATION) with two distinct Feishu event_ids
  const [res1, res2] = await Promise.all([
    inst.click(confirmBtn.behaviors[0].value, "mgr-msg-1", { eventId: "evt-del-1" }),
    inst.click(confirmBtn.behaviors[0].value, "mgr-msg-1", { eventId: "evt-del-2" }),
  ]);
  assert.equal(inst.sent.length, 1, "must never send extra cards");
  const svc = await inst.coordinator.management();
  const remaining = await svc.listLocal();
  assert.deepEqual(remaining.map(r => r.appId), [APP_B], "Alpha must be removed and Beta preserved");
  const refreshedCard = res1.card?.data ?? res2.card?.data;
  assert.ok(refreshedCard, "must return refreshed list card in place");
  const refreshedText = allTexts(refreshedCard).join("\n");
  assert.equal(refreshedText.includes("Alpha"), false, "removed bot must disappear from refreshed list");
  assert.ok(refreshedText.includes("Beta"), "remaining bot must still be shown");

  // Also test L-ONE-OPERATION with a spy mock service to guarantee confirm() is called strictly once on concurrent double click
  let confirmCalls = 0;
  const gate = Promise.withResolvers<void>();
  const mockSvc = {
    list: async () => ({
      rows: [{ appId: APP_A, name: "Alpha", status: "online" as const, model: "m", cwd: "/a", generation: "g1", managementRevision: "a".repeat(48) }],
    }),
    prepare: async () => ({ token: "b".repeat(48), inFlight: false, inFlightCount: 0 }),
    bindConfirmation: async () => {},
    confirm: async () => { confirmCalls++; await gate.promise; },
    cancel: async () => {},
    enable: async () => {},
  };
  const handler = createManagementHandler({
    appId: MANAGER_ID,
    locale: "zh-CN",
    identity: () => ({ appId: MANAGER_ID, openId: "owner", verifiedAt: VERIFIED_AT }),
    service: mockSvc,
    send: async () => ({ chatId: "mgr-dm", messageId: "m1" }),
    update: async () => {},
  });
  const enter = await handler.action({
    operatorOpenId: "owner", chatId: "mgr-dm", messageId: "m1",
    value: { action: "more", appId: APP_A, generation: "g1", managementRevision: "a".repeat(48) },
    option: "delete",
  });
  const okBtn = findButtons(enter.card?.data).find(b => b.text?.content === "确定")!;
  const p1 = handler.action({ operatorOpenId: "owner", chatId: "mgr-dm", messageId: "m1", value: okBtn.behaviors[0].value });
  const p2 = handler.action({ operatorOpenId: "owner", chatId: "mgr-dm", messageId: "m1", value: okBtn.behaviors[0].value });
  gate.resolve();
  await Promise.all([p1, p2]);
  assert.equal(confirmCalls, 1, "concurrent double click on confirm must invoke service.confirm strictly once");
});

test("P026-G-07 点「停用」→「取消」：什么都没做，这一行恢复原样", async t => {
  const f = await createDashboardCoordinatorFixture(t, [
    { appId: APP_A, name: "Alpha", agentId: "agent-a" },
  ]);
  const inst = await f.startInstance();
  await inst.openMenu();
  const listCard = inst.managerLark.patched[0]!.card;
  const overflowA = findOverflows(listCard).find(o => o.value?.appId === APP_A)!;

  const confirmStep = await inst.click(overflowA.value, "mgr-msg-1", { option: "disable" });
  assert.equal(confirmStep.card?.type, "raw");
  assert.ok(allTexts(confirmStep.card.data).join("\n").includes("确定停用 Alpha？"));

  const cancelBtn = findButtons(confirmStep.card.data).find(b => b.text?.content === "取消");
  assert.ok(cancelBtn, "inline disable confirmation must have 取消 button");

  const cancelRes = await inst.click(cancelBtn.behaviors[0].value, "mgr-msg-1");
  assert.equal(inst.sent.length, 1, "cancel must not send any extra card");
  assert.equal(cancelRes.card?.type, "raw");
  const restoredText = allTexts(cancelRes.card.data).join("\n");
  assert.equal(restoredText.includes("确定停用 Alpha？"), false, "confirmation prompt must be cleared");
  assert.ok(restoredText.includes("Alpha") && restoredText.includes("空闲"), "row must be restored to normal");
  assert.ok(findOverflows(cancelRes.card.data).some(o => o.value?.appId === APP_A), "normal row actions must be restored");

  // Verify bot is still enabled & connected
  const svc = await inst.coordinator.management();
  assert.equal((await svc.listLocal())[0]!.status, "online");
});

test("P026-G-08 A 行在确认状态时，点 B 行的「停用」：A 行恢复原样，B 行进入确认", async t => {
  const f = await createDashboardCoordinatorFixture(t, [
    { appId: APP_A, name: "Alpha", agentId: "agent-a" },
    { appId: APP_B, name: "Beta", agentId: "agent-b" },
  ]);
  const inst = await f.startInstance();
  await inst.openMenu();
  const listCard = inst.managerLark.patched[0]!.card;
  const overflowA = findOverflows(listCard).find(o => o.value?.appId === APP_A)!;

  const stepA = await inst.click(overflowA.value, "mgr-msg-1", { option: "disable" });
  assert.ok(allTexts(stepA.card?.data).join("\n").includes("确定停用 Alpha？"));
  const overflowB = findOverflows(stepA.card?.data).find(o => o.value?.appId === APP_B);
  assert.ok(overflowB, "row B must remain interactive while row A is confirming");

  const stepB = await inst.click(overflowB.value, "mgr-msg-1", { option: "disable" });
  assert.equal(inst.sent.length, 1, "switching confirming row must not send extra cards");
  assert.equal(stepB.card?.type, "raw");
  const textB = allTexts(stepB.card.data).join("\n");
  assert.equal(textB.includes("确定停用 Alpha？"), false, "row A must revert out of confirmation state");
  assert.ok(textB.includes("确定停用 Beta？"), "row B must enter confirmation state");
  assert.ok(findOverflows(stepB.card.data).some(o => o.value?.appId === APP_A), "row A normal actions must be restored");
  assert.equal(findButtons(stepB.card.data).filter(b => b.text?.content === "确定").length, 1, "at most one row may be in confirmation state");
});

test("P026-G-15 管家卡的处理超过 2.5 秒：最后会被 PATCH 成结果卡；期间 managementRevision 变了就不 PATCH", async t => {
  const root = await mkdtemp(join(tmpdir(), "p026g-slow-"));
  const catalog = new BotCatalogStore({ root });
  const legacy = new StateStore({ root });
  const operations = new BotOperationsStore({ root });
  await catalog.load();
  await legacy.load();
  await operations.load();
  const rev1 = "1".repeat(48);
  const rev2 = "2".repeat(48);
  await catalog.update(d => {
    d.apps[APP_A] = {
      appId: APP_A, name: "SlowBot", description: "", origin: "import", enabled: true, managementRevision: rev1,
      managedBy: { appId: MANAGER_ID, openId: "owner" },
      target: { agentId: "agent-a", cwd: root, ownerOpenId: "owner", boundAt: VERIFIED_AT },
    };
  });
  const ownership = new AgentOwnership({ catalog, legacy, operations });
  let slowGate: ReturnType<typeof Promise.withResolvers<void>> | null = null;
  let currentStatus: "online" | "error" = "online";
  const runtime = {
    authorize: async () => true,
    status: async () => {
      if (slowGate) await slowGate.promise;
      return currentStatus;
    },
    modelName: async () => "m",
    inFlightTasks: async () => [],
    stopInFlight: async () => {},
    validateEnable: async () => {},
    start: async () => {},
    stop: async () => {},
    retire: async () => {},
    forget: async () => {},
    withQuiesced: async <T>(_id: string, fn: () => Promise<T>) => fn(),
  };
  const service = new ManagementService({ root, catalog, ownership, runtime });
  await service.load();
  t.after(async () => {
    await service.close();
    await catalog.close();
    await legacy.close();
    await operations.close();
    await rm(root, { recursive: true, force: true });
  });

  const clock = new FakeClock();
  const patched: { messageId: string; card: object }[] = [];
  const handler = createManagementHandler({
    appId: MANAGER_ID,
    locale: "zh-CN",
    identity: () => ({ appId: MANAGER_ID, openId: "owner", verifiedAt: VERIFIED_AT }),
    service,
    send: async () => ({ chatId: "mgr-dm", messageId: "list-slow" }),
    update: async (messageId, card) => { patched.push({ messageId, card }); },
    now: () => Date.parse(clock.now()),
  });

  await handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
  const initial = patched.pop()!;
  const refreshBtn = findButtons(initial.card).find(b => b.text?.content === "刷新")!;
  assert.ok(refreshBtn);

  // Wrap handler.action inside real cardActionHandler with 2500ms budget & FakeClock
  const wrapped = cardActionHandler(action => handler.action(action), { clock, budgetMs: CARD_ACTION_BUDGET_MS });

  // Subcase A: takes > 2.5s, managementRevision unchanged -> callback returns processing toast at 2500ms, then PATCHes card!
  slowGate = Promise.withResolvers<void>();
  currentStatus = "error";
  let ackSettled = false;
  const ackPromise = wrapped(wireCardAction(refreshBtn.behaviors[0].value, { openId: "owner", chatId: "mgr-dm", messageId: "list-slow", eventId: "slow-1" }))
    .then(res => { ackSettled = true; return res; });
  clock.advance(2499);
  await Promise.resolve();
  assert.equal(ackSettled, false, "must not time out at 2499ms");
  clock.advance(1);
  const ackRes = await ackPromise as Record<string, any>;
  assert.deepEqual(ackRes, { toast: { type: "info", content: "正在处理，请稍候…" } });
  assert.equal(patched.length, 0, "must not patch before work completes");

  clock.advance(500);
  slowGate.resolve();
  slowGate = null;
  await waitUntil(() => patched.length === 1, "slow card action must PATCH result card after 2.5s budget");
  assert.equal(patched[0]!.messageId, "list-slow");
  assert.ok(allTexts(patched[0]!.card).join("\n").includes("出错"), "patched card must contain latest status");

  // Subcase B: takes > 2.5s, managementRevision changes during wait -> MUST NOT PATCH!
  const beforeCount = patched.length;
  slowGate = Promise.withResolvers<void>();
  currentStatus = "online";
  const ack2Promise = wrapped(wireCardAction(refreshBtn.behaviors[0].value, { openId: "owner", chatId: "mgr-dm", messageId: "list-slow", eventId: "slow-2" }));
  clock.advance(2600);
  const ack2 = await ack2Promise as Record<string, any>;
  assert.deepEqual(ack2, { toast: { type: "info", content: "正在处理，请稍候…" } });

  // Mutate managementRevision while slow action is still in flight
  await catalog.update(d => {
    d.apps[APP_A]!.managementRevision = rev2;
    d.apps[APP_A]!.name = "ChangedElsewhere";
  });
  slowGate.resolve();
  slowGate = null;
  // Give microtasks ample opportunity to settle
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(patched.length, beforeCount, "must NOT PATCH when managementRevision changed during slow processing");

  // Subcase C: service.list resolves cleanly after >2.5s while revisions() changed before PATCH -> patchIfSlow.canPatch (sameRevisions) blocks PATCH
  let liveRev = rev1;
  const subCClock = new FakeClock();
  const subCGate = Promise.withResolvers<void>();
  const subCPatched: { messageId: string; card: object }[] = [];
  const subCHandler = createManagementHandler({
    appId: MANAGER_ID,
    locale: "zh-CN",
    identity: () => ({ appId: MANAGER_ID, openId: "owner", verifiedAt: VERIFIED_AT }),
    service: {
      revisions: () => ({ [APP_A]: liveRev }),
      list: async () => {
        await subCGate.promise;
        return {
          rows: [{ appId: APP_A, name: "SlowBot", status: "online", model: "m", cwd: root, generation: "g1", managementRevision: rev1 }],
        };
      },
      prepare: async () => ({ token: "c".repeat(48), inFlight: false, inFlightCount: 0 }),
      bindConfirmation: async () => {},
      confirm: async () => {},
      cancel: async () => {},
      enable: async () => {},
    },
    send: async () => ({ chatId: "mgr-dm", messageId: "list-subc" }),
    update: async (messageId, card) => { subCPatched.push({ messageId, card }); },
    now: () => Date.parse(subCClock.now()),
  });
  const subCAction = subCHandler.action({
    operatorOpenId: "owner",
    chatId: "mgr-dm",
    messageId: "list-subc",
    value: { action: "refresh" },
  });
  subCClock.advance(2600);
  liveRev = rev2;
  subCGate.resolve();
  await subCAction;
  assert.equal(subCPatched.length, 0, "patchIfSlow.canPatch must skip PATCH when managementRevision changed before PATCH");
});

test("P026-G-16 名字里带特殊字符（__proto__、引号、emoji）：照常显示和保存，卡片不坏", async t => {
  const trickyName = `__proto__ "研发" '助手' 🚀 *bold* <tag>`;
  const f = await createDashboardCoordinatorFixture(t, [
    { appId: APP_A, name: trickyName, agentId: "agent-a" },
    { appId: APP_B, name: "constructor", agentId: "agent-b" },
  ]);
  const inst = await f.startInstance();
  await inst.openMenu();
  const listCard = inst.managerLark.patched[0]!.card;
  const serialized = JSON.stringify(listCard);
  assert.doesNotThrow(() => JSON.parse(serialized));
  assert.ok(serialized.includes("🚀"), "emoji must be preserved");
  assert.ok(serialized.includes("proto"), "__proto__ name must appear");
  // Markdown special chars in row title must be escaped (no raw <tag> or unescaped *bold*)
  const mdNodes = nodes(listCard).filter(n => n.tag === "markdown").map(n => String(n.content));
  assert.equal(mdNodes.some(s => s.includes("<tag>") || s.includes("*bold*")), false, "markdown injection must be escaped");

  // Clicking disable enters inline confirm cleanly with verbatim plain_text name
  const overflow = findOverflows(listCard).find(o => o.value?.appId === APP_A)!;
  const confirmRes = await inst.click(overflow.value, "mgr-msg-1", { option: "disable" });
  assert.equal(confirmRes.card?.type, "raw");
  const confirmTexts = allTexts(confirmRes.card.data);
  assert.ok(confirmTexts.includes(`确定停用 ${trickyName}？`), `inline confirm must display exact special-char name, got: ${JSON.stringify(confirmTexts)}`);
});
