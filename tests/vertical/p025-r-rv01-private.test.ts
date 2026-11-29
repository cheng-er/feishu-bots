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

async function setupPrivateRuntime(t: TestContext, appId: string) {
  resetReplyFollowUpStateForTest();
  const home = await mkdtemp(join(tmpdir(), "p025r-rv01-dm-"));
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
  const chatId = "dm-rv01";
  const store = new StateStore({ root });
  await store.load();
  await store.update(draft => {
    draft.bindings.push({ chatId, agentId: "agent-1", ownerOpenId: "owner", boundAt: clock.now() });
  });
  await writeAppSecret(root, { appId, appSecret: "example-secret" });
  const runtime = createRuntime({
    home,
    root,
    clock,
    preferences: prefsFor("zh-CN"),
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

test("P025-R-RV01 private chat late-page panel rejection delivers complete tail and pushes follow-ups on real last page", async t => {
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });

  const f = await setupPrivateRuntime(t, "cli_0000000000000491");

  // Case 1: 3-page reply where page 1 holds a folded panel (rejected by Feishu) and page 2 holds the unseen tail.
  const midMarker = "MID_SECTION_MARKER";
  const tailMarker = "UNSENT_TAIL_MARKER";
  f.paseo.response = [
    "A".repeat(17850),
    makeCodeBlock(30, "python"),
    `${"B".repeat(16000)}${midMarker}`,
    `${"Z".repeat(2500)}${tailMarker}`,
  ].join("\n\n");

  const accepted: Array<{ uuid: string; messageId: string; text: string }> = [];
  let rejectedPanelCount = 0;
  f.lark.onSend = req => {
    const text = JSON.stringify(req.card);
    if (text.includes("collapsible_panel")) {
      rejectedPanelCount++;
      return { code: 230001, msg: "unsupported card element" };
    }
    const messageId = `om_dm_ok_${accepted.length + 1}`;
    accepted.push({ uuid: req.uuid, messageId, text });
    return { code: 0, data: { message_id: messageId } };
  };

  await f.emit("m-rv01-dm-late", "deliver all pages");
  await f.done();
  await f.until(() => f.followUps.length === 1);

  assert.equal(rejectedPanelCount, 1, "page 1 panel must actually be attempted and rejected once");
  assert.equal(accepted.length, 3, "all 3 pages must be delivered");
  assert.deepEqual(accepted.map(c => c.uuid), ["m-rv01-dm-late:0", "m-rv01-dm-late:1", "m-rv01-dm-late:2"]);
  assert.ok(accepted[1].text.includes("step_30 = 30") && accepted[1].text.includes(midMarker));
  assert.ok(accepted[2].text.includes(tailMarker), "complete reply tail must reach the user");
  assert.equal(f.followUps.length, 1);
  assert.equal(f.followUps[0].messageId, accepted[2].messageId, "follow-up must attach to the real last page");
  const saved = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(saved.jobs[0].reply?.state, "sent");
  assert.equal(saved.jobs[0].reply?.cardsSent, 3);
  assert.equal(warnings.filter(w => w[1] === "INTERNAL").length, 0);
  assert.equal(warnings.filter(w => (w[2] as Record<string, unknown>)?.operation === "reply.codeFoldFallback").length, 1);

  // Case 2: Exact probe input from R-review-probes.log ("A"*17400 + code + "Z"*17500 + marker) also delivers full tail.
  const probeMarker = "RV_PROBE_TAIL";
  f.paseo.response = "A".repeat(17400) + "\n\n" + makeCodeBlock(30, "python") + "\n\n" + "Z".repeat(17500) + probeMarker;
  const acceptedBefore = accepted.length;
  await f.emit("m-rv01-dm-probe", "exact review probe");
  await f.done();
  await f.until(() => f.followUps.length === 2);
  const probeAccepted = accepted.slice(acceptedBefore);
  assert.ok(probeAccepted.some(c => c.text.includes(probeMarker)), "review probe tail must reach the user");
  assert.equal(f.followUps[1].messageId, probeAccepted.at(-1)?.messageId);
});
