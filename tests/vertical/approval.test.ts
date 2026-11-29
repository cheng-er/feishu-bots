import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import type { FeishuDeps } from "../../server/channel/feishu/feishu-channel.ts";
import { statusCardUuid } from "../../server/core/status-card.ts";
import { createRuntime } from "../../server/runtime.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { en } from "../../shared/i18n/en.ts";
import { preferences } from "../../shared/settings.ts";
import type { Approval, PluginState } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { wireCardAction, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";

function replyCard(content: string) {
  return { schema: "2.0", config: { update_multi: true, summary: { content } }, body: { elements: [{ tag: "markdown", content }] } };
}
// P022 小接线 F：出错类回复（如需要到 Paseo 处理）是带橙色提醒图标的提示卡。
function warnCard(content: string) {
  return { schema: "2.0", config: { update_multi: true, summary: { content } }, body: { elements: [
    { tag: "markdown", content, icon: { tag: "standard_icon", token: "warning_filled", color: "orange" } }] } };
}
const approvalHeader = (title: string, template: string, token: string, color: string) =>
  ({ title: { tag: "plain_text", content: title }, template, icon: { tag: "standard_icon", token, color } });
const approvalButton = (label: string, type: string, c: string) => ({ tag: "column", width: "weighted", weight: 1, elements: [{
  tag: "button", text: { tag: "plain_text", content: label }, type,
  behaviors: [{ type: "callback", value: { fb: 1, a: "ap_000000000000000000000001", n: "000000000000000000000002a0b0c0d0", c } }],
  width: "fill" }] });

function toolRequest(requestId = "r1", title = "Run ls", description = "List files") {
  return { id: requestId, kind: "tool", name: "Bash", title, description };
}

function makeSeedApproval(index: number, nowIso: string, patch: Partial<Approval> = {}): Approval {
  const createdAt = new Date(Date.parse(nowIso) - (300 - index) * 1000).toISOString();
  return {
    id: `ap_seed_${String(index).padStart(18, "0")}`,
    jobId: `seed-job-${index}`,
    chatId: "other-chat",
    agentId: "other-agent",
    requestId: `seed-req-${index}`,
    kind: "tool",
    title: `Seed ${index}`,
    body: "Seed body",
    choices: [
      { id: "allow", label: "Allow", reply: { behavior: "allow" } },
      { id: "deny", label: "Deny", reply: { behavior: "deny", message: "Denied in Feishu" } },
    ],
    nonce: String(index + 1).padStart(32, "0"),
    state: "sending",
    chosen: null,
    note: null,
    messageId: null,
    attempts: 0,
    nextAt: new Date(Date.parse(nowIso) + 3_600_000).toISOString(),
    createdAt,
    ...patch,
  };
}

async function setup(t: TestContext, opts: {
  approvals?: true | "default";
  statusCards?: boolean;
  seed?: (draft: PluginState, now: string) => void;
  wrapFeishu?: (feishu: FeishuDeps, lark: FakeLarkHttp) => FeishuDeps;
  deferStart?: boolean;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "feishu-vertical-approval-"));
  const clock = new FakeClock();
  const paseo = new FakePaseo(clock);
  paseo.finish = "permission";
  paseo.responseItems = [];
  const lark = new FakeLarkHttp();
  const baseFeishu = await lark.install(t);
  const feishu = opts.wrapFeishu ? opts.wrapFeishu(baseFeishu, lark) : baseFeishu;
  const settings = new FakeSettings("en");
  const store = new StateStore({ root });
  await store.load();
  await store.update(draft => {
    draft.bindings.push({ chatId: "chat", agentId: "agent", ownerOpenId: "owner", boundAt: clock.now() });
    opts.seed?.(draft, clock.now());
  });
  await store.close();
  await writeAppSecret(root, { appId: "cli_0000000000000001", appSecret: "fixture" });

  let seq = 0;
  const random = () => (++seq).toString(16).padStart(24, "0") + "a0b0c0d0";

  const make = () => createRuntime({
    home: root,
    root,
    clock,
    connect: async () => paseo,
    feishu,
    preferences: settings.registerSettings(preferences),
    timeZone: "Asia/Shanghai",
    ...(opts.statusCards === false ? { statusCards: false } : {}),
    ...(opts.approvals === true ? { approvals: true, random } : {}),
  } as Parameters<typeof createRuntime>[0]);

  let runtime = make();
  t.after(async () => {
    await runtime.stop();
    await rm(root, { recursive: true, force: true });
  });
  if (!opts.deferStart) await runtime.start();

  async function until(condition: () => boolean | Promise<boolean>, label: string) {
    const end = performance.now() + 5000;
    while (!(await condition()) && performance.now() < end) {
      clock.advance(0);
      await delay(20);
    }
    assert.ok(await condition(), label);
  }

  async function advanceUntil(condition: () => boolean | Promise<boolean>, label: string, maxSteps = 30) {
    for (let i = 0; i < maxSteps && !(await condition()); i++) {
      clock.advance(1000);
      await delay(20);
    }
    assert.ok(await condition(), label);
  }

  const readState = () => readFile(join(root, "state.json"), "utf8");
  const savedState = async () => JSON.parse(await readState()) as PluginState;
  const savedJob = async (id: string) => (await savedState()).jobs.find(job => job.id === id);
  const approvalSent = () => lark.sent.filter(sent => sent.uuid.startsWith("ap:"));
  const statusSent = (id: string) => lark.sent.find(sent => sent.uuid === statusCardUuid(id));
  const replySent = (id: string) => lark.sent.filter(sent => sent.uuid === id + ":0");

  async function emit(id: string) {
    assert.equal(await lark.invoke(wireEvent({
      sender: { sender_id: { open_id: "owner" }, sender_type: "user" },
      message: {
        message_id: id, chat_id: "chat", chat_type: "group", message_type: "text",
        create_time: "1700000000000", content: JSON.stringify({ text: "please help" }),
      },
    })), undefined);
    await until(() => paseo.received.has(id), "job dispatched: " + id);
  }

  function click(
    value: unknown,
    clickOpts?: { openId?: string; chatId?: string; messageId?: string; eventId?: string },
  ) {
    return lark.invoke(wireCardAction(value, clickOpts));
  }

  return {
    root, clock, paseo, lark, until, advanceUntil, readState, savedState, savedJob,
    approvalSent, statusSent, replySent, emit, click,
    get runtime() { return runtime; },
    async restart() {
      await runtime.stop();
      runtime = make();
      await runtime.start();
    },
  };
}

test("F5d2-01 keeps legacy attention reply when approvals option is omitted", async t => {
  const f = await setup(t);
  f.paseo.pendingPermissionsByAgent.set("agent", [toolRequest("r1")]);
  const perms = t.mock.method(f.paseo, "permissions");

  await f.emit("m-default");
  await f.advanceUntil(() => f.replySent("m-default").length === 1, "legacy attention reply sent");

  assert.deepEqual(f.replySent("m-default").map(s => s.card), [warnCard(en.attention)]);
  assert.equal(f.approvalSent().length, 0);
  assert.deepEqual((await f.savedState()).approvals, []);
  assert.equal(perms.mock.callCount(), 0);
});

test("F5d2-02 sends approval card, submits allow response, updates card, and sends final reply once", async t => {
  const f = await setup(t, { approvals: true });
  f.paseo.pendingPermissionsByAgent.set("agent", [toolRequest("r1", "Run ls", "List files")]);

  await f.emit("m-allow");
  await f.advanceUntil(async () => {
    const st = await f.savedState();
    const job = st.jobs.find(j => j.id === "m-allow");
    return f.approvalSent().length === 1 && st.approvals[0]?.state === "open" && job?.card?.shown?.kind === "waiting";
  }, "approval card sent and status card waiting");

  const st1 = await f.savedState();
  assert.equal(st1.approvals.length, 1);
  const approval = st1.approvals[0];
  assert.equal(approval.id, "ap_000000000000000000000001");
  assert.equal(approval.nonce, "000000000000000000000002a0b0c0d0");
  assert.equal(approval.requestId, "r1");
  assert.equal(approval.state, "open");
  assert.ok(approval.messageId);
  assert.equal(st1.jobs.find(j => j.id === "m-allow")?.reply, null);
  assert.equal(f.replySent("m-allow").length, 0);

  assert.deepEqual(f.approvalSent()[0].card, {
    schema: "2.0",
    config: { update_multi: true, width_mode: "fill" },
    header: approvalHeader("Needs your approval", "orange", "approval_outlined", "orange"),
    body: {
      elements: [
        { tag: "markdown", content: "**Run ls** <text_tag color='orange'>Medium risk</text_tag>" },
        { tag: "div", text: { tag: "plain_text", content: "List files" } },
        {
          tag: "column_set",
          flex_mode: "none",
          horizontal_spacing: "8px",
          columns: [approvalButton("Allow once", "primary_filled", "allow"), approvalButton("Deny", "danger", "deny")],
        },
      ],
    },
  });

  const resp = await f.click(
    { fb: 1, a: approval.id, n: approval.nonce, c: "allow" },
    { openId: "owner", chatId: "chat", messageId: approval.messageId! },
  ) as { toast?: unknown; card?: { type: string; data: unknown } };
  assert.equal("toast" in resp, false);
  assert.equal(resp.card?.type, "raw");
  assert.ok(JSON.stringify(resp.card?.data).includes(en.approvalAnswering));

  await f.advanceUntil(async () => {
    const st = await f.savedState();
    return f.paseo.responds.length === 1 &&
      st.approvals[0]?.state === "answered" &&
      f.lark.patched.some(p => p.messageId === approval.messageId && JSON.stringify(p.card).includes(en.approvalAllowed));
  }, "allow submitted and card patched");

  assert.deepEqual(f.paseo.responds, [
    { agentId: "agent", requestId: "r1", response: { behavior: "allow" }, via: "wait" },
  ]);

  f.paseo.append("agent", "m-allow", { type: "assistant_message", text: "Done" });
  f.paseo.finish = "idle";
  await f.advanceUntil(() => f.replySent("m-allow").length === 1, "final reply sent");
  assert.deepEqual(f.replySent("m-allow").map(s => s.card), [replyCard("Done")]);
});

test("F5d2-03 submits deny response and updates record and card", async t => {
  const f = await setup(t, { approvals: true });
  f.paseo.pendingPermissionsByAgent.set("agent", [toolRequest("r1")]);

  await f.emit("m-deny");
  await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "open", "approval open");
  const approval = (await f.savedState()).approvals[0];

  const resp = await f.click(
    { fb: 1, a: approval.id, n: approval.nonce, c: "deny" },
    { openId: "owner", chatId: "chat", messageId: approval.messageId! },
  );
  assert.equal("toast" in (resp as object), false);

  await f.advanceUntil(async () => {
    const st = await f.savedState();
    return f.paseo.responds.length === 1 &&
      st.approvals[0]?.state === "answered" &&
      f.lark.patched.some(p => p.messageId === approval.messageId && JSON.stringify(p.card).includes(en.approvalDenied));
  }, "deny submitted and card patched");

  assert.deepEqual(f.paseo.responds, [
    { agentId: "agent", requestId: "r1", response: { behavior: "deny", message: "Denied in Feishu" }, via: "wait" },
  ]);
  const settled = (await f.savedState()).approvals[0];
  assert.equal(settled.state, "answered");
  assert.equal(settled.chosen, "deny");
});

test("F5d2-04 rejects click from non-owner with approvalForbidden toast", async t => {
  const f = await setup(t, { approvals: true });
  f.paseo.pendingPermissionsByAgent.set("agent", [toolRequest("r1")]);

  await f.emit("m-forbid");
  await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "open", "approval open");
  const approval = (await f.savedState()).approvals[0];

  const resp = await f.click(
    { fb: 1, a: approval.id, n: approval.nonce, c: "allow" },
    { openId: "stranger", chatId: "chat", messageId: approval.messageId! },
  );
  assert.deepEqual(resp, { toast: { type: "error", content: en.approvalForbidden } });
  assert.equal(f.paseo.responds.length, 0);
  const current = (await f.savedState()).approvals[0];
  assert.equal(current.state, "open");
  assert.equal(current.chosen, null);
});

test("F5d2-05 returns current settled card on repeat click without calling respondPermission again", async t => {
  const f = await setup(t, { approvals: true });
  f.paseo.pendingPermissionsByAgent.set("agent", [toolRequest("r1", "Run ls", "List files")]);

  await f.emit("m-repeat");
  await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "open", "approval open");
  const approval = (await f.savedState()).approvals[0];

  await f.click(
    { fb: 1, a: approval.id, n: approval.nonce, c: "allow" },
    { openId: "owner", chatId: "chat", messageId: approval.messageId! },
  );
  await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "answered", "approval answered");

  const second = await f.click(
    { fb: 1, a: approval.id, n: approval.nonce, c: "allow" },
    { openId: "owner", chatId: "chat", messageId: approval.messageId! },
  );
  assert.deepEqual(second, {
    card: {
      type: "raw",
      data: {
        schema: "2.0",
        config: { update_multi: true, width_mode: "fill" },
        header: approvalHeader(en.approvalAllowed, "green", "succeed_filled", "green"),
        body: {
          elements: [
            { tag: "markdown", content: "**Run ls** <text_tag color='orange'>Medium risk</text_tag>" },
            { tag: "div", text: { tag: "plain_text", content: "List files" } },
          ],
        },
      },
    },
  });
  assert.equal(f.paseo.responds.length, 1);
});

test("F5d2-06 returns approvalStale for missing id or pre-live click, and ignores post-stop delivery", async t => {
  await t.test("missing approval id returns approvalStale toast", async t => {
    const f = await setup(t, { approvals: true });
    const resp = await f.click(
      { fb: 1, a: "ap_missing00000000000000000", n: "0".repeat(32), c: "allow" },
      { openId: "owner", chatId: "chat", messageId: "om_missing" },
    );
    assert.deepEqual(resp, { toast: { type: "error", content: en.approvalStale } });
    assert.equal(f.paseo.responds.length, 0);
  });

  await t.test("pre-live callback guard returns approvalStale toast", async t => {
    const wsStarted = Promise.withResolvers<void>();
    const releaseWs = Promise.withResolvers<void>();
    let seededId = "";
    let seededNonce = "";
    const f = await setup(t, {
      approvals: true,
      deferStart: true,
      seed(draft, now) {
        const seeded = makeSeedApproval(1, now, {
          agentId: "agent",
          chatId: "chat",
          state: "open",
          messageId: "om_prelive",
        });
        seededId = seeded.id;
        seededNonce = seeded.nonce;
        draft.approvals.push(seeded);
      },
      wrapFeishu(base) {
        return {
          ...base,
          createWSClient(opts) {
            const inner = base.createWSClient(opts);
            return {
              ...inner,
              async start(params) {
                await inner.start(params);
                wsStarted.resolve();
                await releaseWs.promise;
              },
            };
          },
        };
      },
    });
    const starting = f.runtime.start();
    try {
      await wsStarted.promise;
      const resp = await f.click(
        { fb: 1, a: seededId, n: seededNonce, c: "allow" },
        { openId: "owner", chatId: "chat", messageId: "om_prelive" },
      );
      assert.deepEqual(resp, { toast: { type: "error", content: en.approvalStale } });
      assert.equal(f.paseo.responds.length, 0);
    } finally {
      releaseWs.resolve();
      await starting;
    }
  });

  await t.test("post-stop delivery returns empty object at channel guard with no side effects", async t => {
    const f = await setup(t, { approvals: true });
    f.paseo.pendingPermissionsByAgent.set("agent", [toolRequest("r1")]);
    await f.emit("m-poststop");
    await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "open", "approval open");
    const approval = (await f.savedState()).approvals[0];
    const deliverLate = f.lark.captureDelivery();

    await f.runtime.stop();
    const stateBefore = await f.readState();
    const late = await deliverLate(wireCardAction(
      { fb: 1, a: approval.id, n: approval.nonce, c: "allow" },
      { openId: "owner", chatId: "chat", messageId: approval.messageId! },
    ));
    assert.deepEqual(late, {});
    assert.equal(f.paseo.responds.length, 0);
    assert.equal(await f.readState(), stateBefore);
  });
});

test("F5d2-07 reconciles to elsewhere when permission is handled directly in Paseo", async t => {
  const f = await setup(t, { approvals: true });
  f.paseo.pendingPermissionsByAgent.set("agent", [toolRequest("r1")]);

  await f.emit("m-elsewhere");
  await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "open", "approval open");
  const approval = (await f.savedState()).approvals[0];

  f.paseo.pendingPermissionsByAgent.set("agent", []);
  f.paseo.finish = "timeout";
  await f.advanceUntil(async () => {
    const st = await f.savedState();
    return st.approvals[0]?.state === "elsewhere" &&
      f.lark.patched.some(p => p.messageId === approval.messageId && JSON.stringify(p.card).includes(en.approvalElsewhere));
  }, "approval reconciled to elsewhere and card patched");

  assert.equal(f.paseo.responds.length, 0);
});

test("F5d2-08 retries on permissions() error without ending turn, then sends card when recovered", async t => {
  const f = await setup(t, { approvals: true });
  f.paseo.pendingPermissionsByAgent.set("agent", [toolRequest("r1")]);
  let permCalls = 0;
  const origPermissions = f.paseo.permissions;
  t.mock.method(f.paseo, "permissions", async (agentId: string, signal?: AbortSignal) => {
    permCalls++;
    if (permCalls === 1) throw new Error("refresh failed");
    return origPermissions(agentId, signal);
  });

  await f.emit("m-perm-err");
  await f.until(() => permCalls === 1, "first permissions attempt failed");
  f.clock.advance(500);
  await delay(20);
  assert.equal(f.approvalSent().length, 0);
  assert.equal((await f.savedJob("m-perm-err"))?.reply, null);
  assert.equal((await f.savedState()).approvals.length, 0);

  await f.advanceUntil(async () => {
    const st = await f.savedState();
    return f.approvalSent().length === 1 && st.approvals[0]?.state === "open";
  }, "recovered permissions call sends approval card");
  assert.ok(permCalls >= 2);
});

test("F5d2-09 falls back to legacy attention reply when approval card send drops after failures", async t => {
  const f = await setup(t, { approvals: true });
  f.paseo.pendingPermissionsByAgent.set("agent", [toolRequest("r1")]);
  f.lark.send = async req => {
    if (req.data.uuid.startsWith("ap:")) {
      return { body: { code: 999999 } };
    }
    return { body: { code: 0, data: { message_id: "out_" + f.lark.sent.length } } };
  };

  await f.emit("m-drop");
  await f.advanceUntil(async () => {
    const job = await f.savedJob("m-drop");
    return f.replySent("m-drop").length === 1 && job?.reply?.state === "sent";
  }, "dropped approval falls back to attention reply");

  assert.deepEqual(f.replySent("m-drop").map(s => s.card), [warnCard(en.attention)]);
  const approvalsAfter = (await f.savedState()).approvals;
  assert.equal(approvalsAfter.length, 1);
  assert.equal(approvalsAfter[0].requestId, "r1");
  assert.equal(approvalsAfter[0].state, "dropped");
  assert.equal(approvalsAfter[0].attempts, 3);

  f.clock.advance(10_000);
  await delay(20);
  assert.equal((await f.savedState()).approvals.length, 1);
});

test("F5d2-10 reconciles open approval when turn ends with a normal reply before click", async t => {
  const f = await setup(t, { approvals: true });
  f.paseo.pendingPermissionsByAgent.set("agent", [toolRequest("r1")]);

  await f.emit("m-turnend");
  await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "open", "approval open");
  const approval = (await f.savedState()).approvals[0];

  // Keep r1 in pendingPermissionsByAgent to prove turn-end calls reconcile(agentId, []).
  f.paseo.append("agent", "m-turnend", { type: "assistant_message", text: "All set" });
  f.paseo.finish = "idle";
  await f.advanceUntil(async () => {
    const st = await f.savedState();
    return f.replySent("m-turnend").length === 1 &&
      st.approvals[0]?.state === "elsewhere" &&
      f.lark.patched.some(p => p.messageId === approval.messageId && JSON.stringify(p.card).includes(en.approvalElsewhere));
  }, "turn end reconciles approval and sends formal reply");

  assert.deepEqual(f.replySent("m-turnend").map(s => s.card), [replyCard("All set")]);
  assert.equal(f.paseo.responds.length, 0);
});

test("F5d2-11 enforces 200-record approval cap with fallback or earliest-terminal eviction", async t => {
  await t.test("falls back to attention when all 200 approvals are non-terminal", async t => {
    const f = await setup(t, {
      approvals: true,
      seed(draft, now) {
        for (let i = 0; i < 200; i++) {
          draft.approvals.push(makeSeedApproval(i, now, { state: "sending" }));
        }
      },
    });
    f.paseo.pendingPermissionsByAgent.set("agent", [toolRequest("r-full")]);

    await f.emit("m-cap-full");
    await f.advanceUntil(() => f.replySent("m-cap-full").length === 1, "fallback attention reply sent");

    assert.deepEqual(f.replySent("m-cap-full").map(s => s.card), [warnCard(en.attention)]);
    assert.equal(f.approvalSent().length, 0);
    const st = await f.savedState();
    assert.equal(st.approvals.length, 200);
    assert.equal(st.approvals.some(a => a.requestId === "r-full"), false);
  });

  await t.test("evicts the earliest terminal approval and sends the new card", async t => {
    const earliestId = "ap_earliest_term_000000000";
    const laterId = "ap_later_term_000000000000";
    const f = await setup(t, {
      approvals: true,
      seed(draft, now) {
        const base = Date.parse(now);
        draft.approvals.push(makeSeedApproval(0, now, {
          id: laterId,
          state: "elsewhere",
          messageId: "om_later",
          createdAt: new Date(base - 10_000).toISOString(),
        }));
        for (let i = 1; i < 200; i++) {
          if (i === 5) {
            draft.approvals.push(makeSeedApproval(i, now, {
              id: earliestId,
              state: "answered",
              chosen: "allow",
              messageId: "om_earliest",
              createdAt: new Date(base - 500_000).toISOString(),
            }));
          } else {
            draft.approvals.push(makeSeedApproval(i, now, {
              state: "sending",
              createdAt: new Date(base - (400 - i) * 1000).toISOString(),
            }));
          }
        }
      },
    });
    f.paseo.pendingPermissionsByAgent.set("agent", [toolRequest("r-evict")]);

    await f.emit("m-cap-evict");
    await f.advanceUntil(async () => {
      const st = await f.savedState();
      const created = st.approvals.find(a => a.requestId === "r-evict");
      return f.approvalSent().length === 1 && created?.state === "open";
    }, "new approval card sent after evicting earliest terminal");

    const st = await f.savedState();
    assert.equal(st.approvals.length, 200);
    assert.equal(st.approvals.some(a => a.id === earliestId), false);
    assert.equal(st.approvals.some(a => a.id === laterId), true);
    assert.equal(f.replySent("m-cap-evict").length, 0);
  });
});

test("F5d2-12 resumes pending answering submission across runtime restart without resending card", async t => {
  const f = await setup(t, { approvals: true });
  f.paseo.pendingPermissionsByAgent.set("agent", [toolRequest("r1")]);

  await f.emit("m-resume");
  await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "open", "approval open");
  const approval = (await f.savedState()).approvals[0];

  const gate = Promise.withResolvers<unknown>();
  f.paseo.respondResults.push(gate.promise);
  await f.click(
    { fb: 1, a: approval.id, n: approval.nonce, c: "allow" },
    { openId: "owner", chatId: "chat", messageId: approval.messageId! },
  );
  await f.until(async () => f.paseo.responds.length === 1 && (await f.savedState()).approvals[0]?.state === "answering",
    "in-flight respond started and answering persisted");

  await f.runtime.stop();
  f.paseo.pendingPermissionsByAgent.set("agent", [toolRequest("r1")]);
  gate.resolve({ accepted: true });

  await f.restart();
  await f.advanceUntil(async () => {
    const st = await f.savedState();
    return f.paseo.responds.length === 2 &&
      st.approvals[0]?.state === "answered" &&
      f.lark.patched.some(p => p.messageId === approval.messageId && JSON.stringify(p.card).includes(en.approvalAllowed));
  }, "resumed respond finishes and patches card");

  assert.equal(f.approvalSent().length, 1);
  assert.equal(f.paseo.responds[1].requestId, "r1");
  assert.deepEqual(f.paseo.responds[1].response, { behavior: "allow" });
});

test("F5d2-13 stops cleanly with zero pending timers and keeps approvals working with statusCards false", async t => {
  await t.test("stop clears all timers and blocks subsequent network or state writes", async t => {
    const f = await setup(t, { approvals: true });
    f.paseo.pendingPermissionsByAgent.set("agent", [toolRequest("r1")]);
    await f.emit("m-clean-stop");
    await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "open", "approval open");

    await f.runtime.stop();
    assert.equal(f.clock.pending, 0);
    const requestsBefore = f.lark.requests.length;
    const stateBefore = await f.readState();

    f.clock.advance(10_000);
    await tick();
    assert.equal(f.clock.pending, 0);
    assert.equal(f.lark.requests.length, requestsBefore);
    assert.equal(await f.readState(), stateBefore);
  });

  await t.test("statusCards false still sends approval cards and handles button clicks", async t => {
    const f = await setup(t, { approvals: true, statusCards: false });
    f.paseo.pendingPermissionsByAgent.set("agent", [toolRequest("r1")]);

    await f.emit("m-no-status");
    await f.advanceUntil(async () => {
      const st = await f.savedState();
      return f.approvalSent().length === 1 && st.approvals[0]?.state === "open";
    }, "approval card sent with statusCards false");

    assert.equal(f.lark.sent.filter(s => s.uuid.startsWith("st:")).length, 0);
    const approval = (await f.savedState()).approvals[0];
    await f.click(
      { fb: 1, a: approval.id, n: approval.nonce, c: "allow" },
      { openId: "owner", chatId: "chat", messageId: approval.messageId! },
    );
    await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "answered", "answered without status cards");
    assert.equal(f.paseo.responds.length, 1);
  });

  await t.test("stop clears a scheduled approval send retry timer", async t => {
    const f = await setup(t, {
      approvals: true,
      statusCards: false,
      seed(draft, now) {
        draft.approvals.push(makeSeedApproval(1, now, { attempts: 1 }));
      },
    });
    const nextAt = Date.parse((await f.savedState()).approvals[0].nextAt);
    await f.until(() => f.clock.hasTimerAt(nextAt), "approval retry timer scheduled");
    await f.runtime.stop();
    assert.equal(f.clock.hasTimerAt(nextAt), false);
    assert.equal(f.clock.pending, 0);
  });
});

test("F5d2-18 preserves pending dropped fallback and dedupe under 200-record cap", async t => {
  const f = await setup(t, {
    approvals: true,
    statusCards: false,
    seed(draft, now) {
      draft.approvals.push(makeSeedApproval(0, now, {
        jobId: "m-cap-drop",
        chatId: "chat",
        agentId: "agent",
        requestId: "r-old",
        state: "dropped",
        attempts: 3,
      }));
      draft.approvals.push(makeSeedApproval(1, now, {
        state: "answered",
        chosen: "allow",
        messageId: "om_settled",
      }));
      for (let i = 2; i < 200; i++) {
        draft.approvals.push(makeSeedApproval(i, now));
      }
    },
  });
  f.paseo.pendingPermissionsByAgent.set("agent", [toolRequest("r-old"), toolRequest("r-new")]);

  await f.emit("m-cap-drop");
  await f.advanceUntil(async () => {
    const state = await f.savedState();
    const job = state.jobs.find(j => j.id === "m-cap-drop");
    return (f.replySent("m-cap-drop").length > 0 && job?.reply?.state === "sent") ||
      state.approvals.some(a => a.requestId === "r-old" && a.state === "open");
  }, "fallback reply sent without recreating dropped approval");

  assert.deepEqual(f.replySent("m-cap-drop").map(s => s.card), [warnCard(en.attention)]);
  assert.equal(f.approvalSent().length, 0);
  const state = await f.savedState();
  const job = state.jobs.find(j => j.id === "m-cap-drop");
  assert.equal(job?.reply?.state, "sent");
  assert.equal(job?.reply?.outcome, "error");
  assert.equal(state.approvals.length, 200);
  const kept = state.approvals.filter(a => a.agentId === "agent");
  assert.equal(kept.length, 1);
  assert.equal(kept[0].id, "ap_seed_000000000000000000");
  assert.equal(kept[0].requestId, "r-old");
  assert.equal(kept[0].state, "dropped");
  assert.equal(kept[0].attempts, 3);
  assert.equal(state.approvals.some(a => a.requestId === "r-new"), false);
});
