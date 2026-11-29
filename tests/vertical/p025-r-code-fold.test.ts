import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createRuntime } from "../../server/runtime.ts";
import { FeishuChannel, type FeishuDeps } from "../../server/channel/feishu/feishu-channel.ts";
import { resetReplyFollowUpStateForTest } from "../../server/channel/feishu/follow-up.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import type { Locale } from "../../shared/settings.ts";
import type { PreferenceSource } from "../../server/settings/preferences.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";

function makeCodeBlock(lines: number, lang = "python"): string {
  const body = Array.from({ length: lines }, (_, i) => `step_${i + 1} = ${i + 1}`).join("\n");
  return `\`\`\`${lang}\n${body}\n\`\`\``;
}

function prefsFor(locale: Locale): PreferenceSource {
  return {
    read: async () => ({ status: "ready", values: { locale } }),
    subscribe: () => () => {},
  } as unknown as PreferenceSource;
}

function dmEvent(id: string, chatId: string, text: string) {
  return wireEvent({
    sender: { sender_id: { open_id: "owner" }, sender_type: "user" },
    message: {
      message_id: id,
      chat_id: chatId,
      chat_type: "p2p",
      message_type: "text",
      create_time: "1767225600000",
      content: JSON.stringify({ text }),
      mentions: [],
    },
  });
}

async function setupRuntime(t: TestContext, opts: { appId: string; locale?: Locale }) {
  resetReplyFollowUpStateForTest();
  const home = await mkdtemp(join(tmpdir(), "p025r-fold-"));
  const root = join(home, "plugin-data", "feishu-bots");
  const clock = new FakeClock("2026-01-01T00:00:00.000Z");
  const lark = new FakeLark();
  const paseo = new FakePaseo(clock);
  paseo.receipts = true;
  const followUps: Array<{ messageId: string; contents: string[] }> = [];
  const baseDeps = lark.deps;
  const deps: FeishuDeps = {
    ...baseDeps,
    createClient: (cred, signal, purpose) => {
      const client = baseDeps.createClient(cred, signal, purpose);
      client.im.v1.message.pushFollowUp = async ({ path, data }) => {
        followUps.push({ messageId: path.message_id, contents: data.follow_ups.map(f => f.content) });
        return { code: 0, msg: "success", data: {} };
      };
      return client;
    },
  };
  const chatId = "dm-fold";
  const store = new StateStore({ root });
  await store.load();
  await store.update(draft => {
    draft.bindings.push({ chatId, agentId: "agent-1", ownerOpenId: "owner", boundAt: clock.now() });
  });
  await writeAppSecret(root, { appId: opts.appId, appSecret: "example-secret" });
  const runtime = createRuntime({
    home,
    root,
    clock,
    preferences: prefsFor(opts.locale ?? "zh-CN"),
    statusCards: false,
    connect: async () => paseo,
    channel: cred => new FeishuChannel(cred, deps),
  });
  t.after(async () => {
    resetReplyFollowUpStateForTest();
    await runtime.stop();
    await rm(home, { recursive: true, force: true });
  });
  await runtime.start();

  async function until(cond: () => boolean, timeoutMs = 15_000) {
    const end = performance.now() + timeoutMs;
    while (!cond() && performance.now() < end) {
      clock.advance(0);
      await tick();
    }
    assert.ok(cond(), "condition did not become true");
  }

  return {
    chatId,
    file: join(root, "state.json"),
    clock,
    lark,
    paseo,
    followUps,
    runtime,
    until,
    replies: () => lark.sent.filter(c => !c.uuid.startsWith("st:") && !c.uuid.startsWith("stop:")),
    async emit(id: string, text: string) {
      assert.deepEqual(await lark.emit(dmEvent(id, chatId, text)), { acked: true });
    },
    async done() {
      await until(() => runtime.status().pendingJobs === 0);
      await tick();
    },
  };
}

// Note: order I08 and I11 BEFORE I07 so the process-wide fallback switch triggered by I07 is tested cleanly
// without needing any reset hack, and I07 verifies persistent disable across subsequent replies!

test("P025-R-I08 rate limit on folded reply card retries without triggering fallback", async t => {
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });

  const f = await setupRuntime(t, { appId: "cli_0000000000000208", locale: "zh-CN" });
  f.paseo.response = makeCodeBlock(30, "python");
  let firstAttempt = true;
  f.lark.onSend = () => {
    if (firstAttempt) {
      firstAttempt = false;
      return { code: 230020, msg: "rate limited" };
    }
    return { code: 0, data: { message_id: "om_rl_ok" } };
  };

  await f.emit("m-i08", "请给我 30 行代码");
  await f.until(() => f.replies().length === 1 && f.clock.pending > 0);
  // First attempt had collapsible_panel.
  assert.ok(JSON.stringify(f.replies()[0].card).includes("collapsible_panel"));

  // Advance backoff and verify retry STILL uses collapsible_panel (fallback NOT triggered).
  f.clock.advance(1000);
  await f.done();
  assert.equal(f.replies().length, 2);
  assert.ok(JSON.stringify(f.replies()[1].card).includes("collapsible_panel"));
  const saved = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(saved.jobs[0].reply?.state, "sent");
  const fallbackLogs = warnings.filter(w => (w[2] as Record<string, unknown>)?.operation === "reply.codeFoldFallback");
  assert.equal(fallbackLogs.length, 0);
});

test("P025-R-I11 Stage 1 follow-ups still attach once to the last reply card after code folding split", async t => {
  const f = await setupRuntime(t, { appId: "cli_0000000000000211", locale: "zh-CN" });
  // Intro (~17.7KB) + 30-line Python code block (~1KB with panel) -> splits into 2 cards: card 1 text, card 2 folded panel.
  f.paseo.response = `${"说明文字".repeat(1480)}\n\n${makeCodeBlock(30, "python")}`;
  let idx = 0;
  f.lark.onSend = () => ({ code: 0, data: { message_id: `om_split_${++idx}` } });

  await f.emit("m-i11", "长说明加代码");
  await f.done();
  await f.until(() => f.followUps.length === 1);

  assert.ok(f.replies().length >= 2, "must split into multiple cards");
  const lastId = `om_split_${f.replies().length}`;
  assert.equal(f.followUps.length, 1);
  assert.equal(f.followUps[0].messageId, lastId);
  assert.deepEqual(f.followUps[0].contents, ["继续", "总结一下", "说详细点"]);
  // Verify the last card contains the folded panel.
  assert.ok(JSON.stringify(f.replies().at(-1)!.card).includes("collapsible_panel"));
});

test("P025-R-I07 Feishu business error on folded card resends plain style, disables folding in-process, logs 1 diagnostic", async t => {
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });

  const f = await setupRuntime(t, { appId: "cli_0000000000000207", locale: "zh-CN" });
  const code = makeCodeBlock(30, "python");
  f.paseo.response = code;

  // Reject any card containing collapsible_panel with a Feishu business error (non-rate-limit).
  let sendIndex = 0;
  f.lark.onSend = req => {
    sendIndex++;
    if (JSON.stringify(req.card).includes("collapsible_panel")) {
      return { code: 230001, msg: "unsupported card element" };
    }
    return { code: 0, data: { message_id: `om_plain_${sendIndex}` } };
  };

  await f.emit("m-i07-1", "第一段长代码");
  await f.done();
  await f.until(() => f.followUps.length === 1);

  // 1st attempt had collapsible_panel (rejected), 2nd attempt resent plain card and succeeded!
  assert.equal(f.replies().length, 2);
  assert.equal(JSON.stringify(f.replies()[0].card).includes("collapsible_panel"), true);
  assert.equal(JSON.stringify(f.replies()[1].card).includes("collapsible_panel"), false);
  assert.deepEqual(f.replies()[1].card, {
    schema: "2.0",
    config: { update_multi: true, summary: { content: "step_1 = 1 step_2 = 2 step_3 = 3 step_4 = 4 step_5 = 5 step…" } },
    body: { elements: [{ tag: "markdown", content: code }] },
  });
  let saved = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(saved.jobs[0].reply?.state, "sent");
  assert.equal(f.followUps[0].messageId, "om_plain_2");

  // Exactly 1 diagnostic log for the fallback.
  const logsAfterFirst = warnings.filter(w => (w[2] as Record<string, unknown>)?.operation === "reply.codeFoldFallback");
  assert.equal(logsAfterFirst.length, 1);

  // Subsequent reply in the same process must NOT attempt collapsible_panel at all!
  f.paseo.response = makeCodeBlock(40, "ts");
  await f.emit("m-i07-2", "第二段长代码");
  await f.done();
  await f.until(() => f.followUps.length === 2);

  assert.equal(f.replies().length, 3, "subsequent reply must send plain directly in 1 call");
  assert.equal(JSON.stringify(f.replies()[2].card).includes("collapsible_panel"), false);
  saved = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(saved.jobs[1].reply?.state, "sent");

  // Still only 1 diagnostic log.
  const logsAfterSecond = warnings.filter(w => (w[2] as Record<string, unknown>)?.operation === "reply.codeFoldFallback");
  assert.equal(logsAfterSecond.length, 1);
});
