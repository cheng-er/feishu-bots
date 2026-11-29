import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import axios from "axios";
import { createRoleRuntime } from "../../server/runtime.ts";
import { createFeishuDeps, type FeishuDeps } from "../../server/channel/feishu/feishu-channel.ts";
import { resetReplyFollowUpStateForTest } from "../../server/channel/feishu/follow-up.ts";
import { loadLark, type LarkModule } from "../../server/channel/feishu/runtime-loader.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";
import { readJsonIfPresent } from "../helpers/wait.ts";

const larkMod = await loadLark();

type WireCall = {
  endpoint: "reply" | "create";
  messageId?: string;
  chatId?: string;
  content: Record<string, unknown>;
  replyInThread?: boolean;
  uuid?: string;
};

function makeCodeBlock(lines: number, lang = "python"): string {
  const body = Array.from({ length: lines }, (_, i) => `step_${i + 1} = ${i + 1}`).join("\n");
  return `\`\`\`${lang}\n${body}\n\`\`\``;
}

test("P025-R-RV01 role group late-page panel rejection delivers complete tail without INTERNAL error", async t => {
  resetReplyFollowUpStateForTest();
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });

  const appId = "cli_0000000000000493";
  const now = "2026-01-01T00:00:00.000Z";
  const root = await mkdtemp(join(tmpdir(), "p025r-rv01-role-"));
  const clock = new FakeClock(now);
  const lark = new FakeLark();
  lark.botInfo = { code: 0, bot: { open_id: "bot-role" } };
  const paseo = new FakePaseo(clock);
  paseo.receipts = true;

  const attempts: WireCall[] = [];
  const accepted: WireCall[] = [];
  const baseDeps = lark.deps;
  const deps: FeishuDeps = {
    ...baseDeps,
    supportsStopGuard: true,
    createClient: (cred, signal, purpose) => {
      const baseClient = baseDeps.createClient(cred, signal, purpose);
      const http = axios.create({
        adapter: async config => {
          const url = String(config.url ?? "");
          const data = typeof config.data === "string" ? JSON.parse(config.data) : (config.data ?? {});
          const replyMatch = /\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/.exec(url);
          const parsedContent = typeof data.content === "string" ? JSON.parse(data.content) : data.content;
          const call: WireCall = replyMatch
            ? {
                endpoint: "reply",
                messageId: decodeURIComponent(replyMatch[1]),
                content: parsedContent,
                replyInThread: data.reply_in_thread,
                uuid: data.uuid,
              }
            : {
                endpoint: "create",
                chatId: data.receive_id,
                content: parsedContent,
                uuid: data.uuid,
              };
          attempts.push(call);
          const raw = JSON.stringify(parsedContent ?? "");
          if (raw.includes("collapsible_panel")) {
            return { status: 200, statusText: "OK", headers: {}, config, data: { code: 230001, msg: "unsupported card element" } };
          }
          accepted.push(call);
          return {
            status: 200,
            statusText: "OK",
            headers: {},
            config,
            data: { code: 0, data: { message_id: `om_role_ok_${accepted.length}`, thread_id: "omt_role" } },
          };
        },
      });
      http.interceptors.response.use(r => r.data);
      class SpyClient {
        constructor(options: { httpInstance: { request(o: object): Promise<unknown> } }) {
          baseClient.im.v1.message.create = ({ data }) =>
            options.httpInstance.request({ method: "POST", url: "/open-apis/im/v1/messages", data });
          (baseClient.im.v1.message as Record<string, unknown>).reply = ({ path, data }: { path: { message_id: string }; data: object }) =>
            options.httpInstance.request({
              method: "POST",
              url: `/open-apis/im/v1/messages/${encodeURIComponent(path.message_id)}/reply`,
              data,
            });
          return baseClient as unknown as SpyClient;
        }
      }
      const sdk = { ...larkMod, Client: SpyClient, defaultHttpInstance: http } as unknown as LarkModule;
      return createFeishuDeps(sdk).createClient(cred, signal, purpose);
    },
  };

  const storage = assembleStorage(root, appId);
  await storage.secrets.write({ appId, appSecret: "example-secret" });
  await storage.state.update(draft => {
    draft.f6AppId = appId;
    draft.verifiedFeishuIdentity = { appId, openId: "owner", verifiedAt: now };
    draft.bindings.push({ chatId: "oc_role_grp", agentId: "agent-role", ownerOpenId: "owner", boundAt: now });
  });
  await storage.close();

  const role = {
    appId,
    name: "Role Bot",
    description: "",
    enabled: true,
    origin: "import" as const,
    managedBy: { appId: "cli_00000000000003ff", openId: "owner" },
    target: { agentId: "agent-role", ownerOpenId: "owner", boundAt: now, cwd: root },
  };
  const activeStorage = assembleStorage(root, appId);
  const runtime = createRoleRuntime(role, activeStorage, {
    home: root,
    clock,
    statusCards: true,
    mediaLocale: () => "zh-CN",
    claimApplication: async () => async () => {},
    feishuForApp: async () => deps,
    connectRole: async () => ({ connected: () => true, close: async () => {}, agent: paseo }),
  });
  t.after(async () => {
    resetReplyFollowUpStateForTest();
    await runtime.stop();
    await activeStorage.close();
    await rm(root, { recursive: true, force: true });
  });
  await runtime.start();

  const tailMarker = "ROLE_UNSENT_TAIL";
  const midMarker = "ROLE_MID_MARKER";
  paseo.response = [
    "A".repeat(17850),
    makeCodeBlock(30, "python"),
    `${"B".repeat(16000)}${midMarker}`,
    `${"Z".repeat(2500)}${tailMarker}`,
  ].join("\n\n");

  const raw = wireEvent({
    sender: { sender_id: { open_id: "owner" }, sender_type: "user" },
    message: {
      message_id: "om_role_late_panel",
      chat_id: "oc_role_grp",
      chat_type: "group",
      message_type: "text",
      create_time: "1767225600000",
      content: JSON.stringify({ text: "@_bot reply" }),
      mentions: [{ key: "@_bot", id: { open_id: "bot-role" }, mentioned_type: "bot" }],
    },
  });
  assert.deepEqual(await lark.emit({ ...raw, header: { ...raw.header, app_id: appId } }), { acked: true });

  const statePath = join(root, "apps", appId, "state.json");
  const end = performance.now() + 15_000;
  while (performance.now() < end) {
    const saved = await readJsonIfPresent<{ jobs: Array<{ reply?: { state?: string } }> }>(statePath);
    if (saved?.jobs[0]?.reply?.state === "sent") break;
    clock.advance(0);
    await delay(10);
  }

  const saved = JSON.parse(await readFile(statePath, "utf8"));
  const replyAccepted = accepted.filter(c => c.uuid?.startsWith("om_role_late_panel:"));
  assert.equal(saved.jobs[0]?.reply?.state, "sent", "role reply must settle as sent");
  assert.equal(saved.jobs[0]?.reply?.cardsSent, 3);
  assert.deepEqual(replyAccepted.map(c => c.uuid), ["om_role_late_panel:0", "om_role_late_panel:1", "om_role_late_panel:2"]);
  assert.ok(attempts.some(c => c.uuid === "om_role_late_panel:1" && JSON.stringify(c.content).includes("collapsible_panel")));
  assert.ok(replyAccepted[1].content && JSON.stringify(replyAccepted[1].content).includes(midMarker));
  assert.ok(replyAccepted[2].content && JSON.stringify(replyAccepted[2].content).includes(tailMarker), "complete role reply tail must reach user");
  assert.equal(warnings.filter(w => w[1] === "INTERNAL").length, 0, "must not hit INTERNAL error on role.job");
  assert.equal(warnings.filter(w => (w[2] as Record<string, unknown>)?.operation === "reply.codeFoldFallback").length, 1);
});
