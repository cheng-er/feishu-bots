// P023: after Feishu creates the app, the plugin reads the bot name back with the new app's own
// credentials and uses it everywhere the name was recorded. Fixture adapted from b7-provision.test.mjs.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { createBotCoordinator } from "../../server/bots/coordinator.ts";
import { ProvisionRegistration } from "../../server/channel/feishu/register-app.ts";
import { createRuntime } from "../../server/runtime.ts";
import { BotCatalogStore } from "../../server/store/bot-catalog.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { directoryFingerprint } from "../../server/paseo/provision-agent.ts";
import { planAutoDirectory } from "../../server/store/provision-directory.ts";
import { mkdir } from "node:fs/promises";
import { assembleStorage } from "../../server/store/paths.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";

const manager = "cli_0000000000000700";
const app = "cli_0000000000000701";
const other = "cli_0000000000000702";
const verifiedAt = "2026-01-01T00:00:00.000Z";

async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail("expected observable effect");
}

async function fixture(t, { manualReady = false, lostReceipt = false, patchFails = false, createAgent = false, beforeWelcome,
  welcomeResponse, beforePatch, beforeRoleHost, beforeAgentClose, operationFields, botInfo, autoDirectory = false, catalogName, botInfoFor,
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "b7-"));
  const roles = {};
  for (const [appId, openId] of [[manager, "manager-owner"], [app, "creator"], [other, "other-owner"]]) {
    const storage = assembleStorage(root, appId === manager ? undefined : appId);
    await storage.secrets.write({ appId, appSecret: "fixture" });
    await storage.state.update(state => {
      state.f6AppId = appId;
      state.verifiedFeishuIdentity = { appId, openId, verifiedAt };
    });
    await storage.close();
    if (appId !== manager) roles[appId] = {
      appId, name: appId === app && catalogName ? catalogName : "Fixture", description: "", enabled: true, origin: appId === app ? "register" : "import",
      managedBy: { appId: manager, openId: "manager-owner" },
      target: { agentId: appId === app ? "reserved-agent" : "other-agent", cwd: root, ownerOpenId: openId, boundAt: verifiedAt },
    };
  }
  const autoRoot = join(root, "auto-root");
  await mkdir(autoRoot);
  const directories = { version: 1, directories: [{ key: "w", name: "Work", path: root }], ...(autoDirectory ? { autoCreateRoot: autoRoot } : {}) };
  const autoCwd = autoDirectory ? await planAutoDirectory(autoRoot, "Fixture", "op") : undefined;
  if (createAgent) {
    delete roles[app];
    await writeFile(join(root, "bot-dirs.v1.json"), JSON.stringify(directories));
  }
  const catalog = new BotCatalogStore({ root });
  await catalog.update(state => { state.apps = roles; });
  await catalog.close();
  const operations = new BotOperationsStore({ root });
  await operations.update(state => {
    state.operations.op = {
      id: "op", appId: app, managerAppId: manager, managerOwnerOpenId: "manager-owner", managerVerifiedAt: verifiedAt,
      phase: "connecting", formMessageId: "form", formChatId: "manager-dm", confirmationMessageId: "original-card",
      name: "Fixture", description: "", cwd: root, provider: "codex", model: "m",
      creatorOpenId: "creator", agentOwnerOpenId: "creator",
      ...(createAgent ? { phase: "verifying_owner", directoryKey: autoDirectory ? "__auto__" : "w", directoryFingerprint: directoryFingerprint(directories),
        ...(autoCwd ? { cwd: autoCwd } : {}) } :
        { plannedAgentId: "reserved-agent" }),
      ...operationFields,
    };
  });
  await operations.close();

  const saved = async () => JSON.parse(await readFile(join(root, "bot-operations.v1.json"), "utf8")).operations.op;
  const larks = Object.fromEntries([manager, app, other].map(id => [id, new FakeLark()]));
  larks[app].autoReady = !manualReady;
  if (botInfo !== undefined) larks[app].botInfo = botInfo;
  // P023 返工 1: answer bot/v3/info per call (first call is the pre-agent read-back, later ones the connection start).
  if (botInfoFor) { let calls = 0; Object.defineProperty(larks[app], "botInfo", { get: () => botInfoFor(++calls), set: () => {} }); }
  const welcomes = [];
  if (patchFails) larks[manager].patchResults.push({ code: 230001 });
  const attempts = [], delivered = new Map(), dispatches = [], creates = [];
  let agent;
  const clock = new FakeClock();
  let coordinator, legacy, managerState;
  function launch() {
    const managerDeps = larks[manager].deps;
    const feishu = { ...managerDeps, createClient(...args) {
      const client = managerDeps.createClient(...args);
      const patch = client.im.v1.message.patch;
      client.im.v1.message.patch = async req => {
        await beforePatch?.();
        const [guard] = Object.getOwnPropertySymbols(req.data);
        if (guard && !req.data[guard]()) throw new Error("retired before PATCH");
        return patch(req);
      };
      return client;
    } };
    coordinator = createBotCoordinator({
      root, home: root, clock, statusCards: false, feishu,
      connect: async () => new FakePaseo(clock),
      claimApplication: async () => async () => {},
      provisionAgentHost: async () => {
        assert.ok(createAgent, "the reserved agent must not be created again");
        return { close: async () => { await beforeAgentClose?.(); }, host: {
          read: async id => {
            if (!agent) return { kind: "absent" };
            assert.equal(id, agent.id);
            return { kind: "found", agent };
          },
          create: async request => {
            const op = await saved();
            assert.equal(op.phase, "creating_agent");
            assert.equal(op.plannedAgentId, request.agentId);
            assert.equal(op.agentIdempotencyKey, request.idempotencyKey);
            assert.equal(request.ownerOpenId, "creator");
            assert.equal(request.appId, app);
            assert.equal(request.background, true);
            assert.deepEqual(request.config, { provider: "codex/m" });
            creates.push(request);
            agent = { ...request, id: request.agentId, archived: false };
          },
        } };
      },
      feishuForApp: async appId => {
        const deps = larks[appId].deps;
        return { ...deps, createClient(...args) {
          const client = deps.createClient(...args);
          const send = client.im.v1.message.create;
          client.im.v1.message.create = async req => {
            if (req.params.receive_id_type !== "open_id") return send(req);
            const op = await saved();
            assert.equal(op.phase, "sending_welcome");
            assert.equal(op.welcomeUuid, req.data.uuid, "UUID is on disk before the POST");
            await beforeWelcome?.();
            const [guard] = Object.getOwnPropertySymbols(req.data);
            if (guard && !req.data[guard]()) throw new Error("retired before POST");
            attempts.push({ appId, recipient: req.data.receive_id, uuid: req.data.uuid });
            welcomes.push(JSON.parse(req.data.content));
            if (welcomeResponse) return welcomeResponse(attempts.length, req.data.uuid);
            delivered.set(req.data.uuid, "welcome-receipt");
            if (lostReceipt && attempts.length === 1) throw new Error("response lost after delivery");
            return { code: 0, data: { message_id: delivered.get(req.data.uuid), chat_id: "role-dm" } };
          };
          return client;
        } };
      },
      connectRole: async (_home, {clientId}) => {
        if (clientId === "feishu-bots:" + app) await beforeRoleHost?.();
        return {
          connected: () => true, close: async () => {}, agent: {
            receiptsSupported: async () => true, snapshot: async () => ({ archived: false, busy: false }),
            tail: async () => ({ epoch: "fixture", seq: 0 }),
            send: async (agent, text, key) => { dispatches.push({ clientId, agent, text, key }); return "accepted"; },
            permissions: async () => [], finalReply: async () => ({ kind: "reply", text: "B7 reply" }),
          },
        };
      },
    }, deps => {
      legacy = createRuntime({ ...deps, prepareStorage: async () => {
        const storage = await deps.prepareStorage();
        managerState = storage.state;
        return storage;
      } });
      return legacy;
    });
    return coordinator.start();
  }
  t.after(async () => { await coordinator?.dispose(); await rm(root, { recursive: true, force: true }); });
  return { root, larks, attempts, welcomes, delivered, dispatches, creates, saved, launch, clock, get coordinator() { return coordinator; },
    get legacy() { return legacy; }, get managerState() { return managerState; },
  };
}

async function settle(f) {
  for (let i = 0; i < 50 && (await f.saved()).phase !== "complete"; i++) {
    await f.coordinator.refreshProvisioning();
    await delay(10);
  }
  return f.saved();
}
const catalogName = async f => JSON.parse(await readFile(join(f.root, "bots.v2.json"), "utf8")).apps[app].name;

test("P023-V1 a different name read back from Feishu replaces the prefilled name everywhere", async t => {
  const f = await fixture(t, { createAgent: true, botInfo: { code: 0, bot: { open_id: "bot", app_name: "飞书里的名字" } } });
  await f.launch();
  const op = await settle(f);
  assert.equal(op.phase, "complete");
  assert.equal(op.name, "飞书里的名字", "operation record");
  assert.equal(await catalogName(f), "飞书里的名字", "bot directory display name (My bots list)");
  assert.equal(f.creates.length, 1);
  assert.equal(f.creates[0].title, "飞书里的名字", "Paseo agent title");
  assert.equal(f.welcomes.length, 1);
  assert.match(JSON.stringify(f.welcomes[0]), /飞书里的名字/, "welcome card");
  assert.doesNotMatch(JSON.stringify(f.welcomes[0]), /Fixture/);
  const [patch] = f.larks[manager].patched.filter(p => p.messageId === "original-card");
  assert.match(JSON.stringify(patch.card), /飞书里的名字/, "the ready card");
});

test("P023-V2 when the name cannot be read back the prefilled name stays and setup completes", async t => {
  const f = await fixture(t, { createAgent: true });
  await f.launch();
  const op = await settle(f);
  assert.equal(op.phase, "complete");
  assert.equal(op.name, "Fixture");
  assert.equal(await catalogName(f), "Fixture");
  assert.equal(f.creates[0].title, "Fixture");
  assert.match(JSON.stringify(f.welcomes[0]), /Fixture/);
});

test("P023-V3 a renamed bot in an auto-created folder still passes the folder check", async t => {
  const f = await fixture(t, { createAgent: true, autoDirectory: true, botInfo: { code: 0, bot: { open_id: "bot", app_name: "New Name" } } });
  await f.launch();
  const op = await settle(f);
  assert.equal(op.phase, "complete", "phase " + op.phase + " " + (op.errorCode ?? ""));
  assert.equal(op.name, "New Name");
  assert.match(op.cwd, /Fixture-/, "the folder keeps the prefilled name");
});

// ---- P023 返工 1 (Major-2) ----
const info = name => ({ code: 0, bot: { open_id: "bot", app_name: name } });
const welcomeText = f => JSON.stringify(f.welcomes[0]);
const readyCard = f => JSON.stringify(f.larks[manager].patched.filter(p => p.messageId === "original-card").at(-1)?.card);

test("P023-V4 a name the owner changed in My bots is not overwritten by the name read back from Feishu", async t => {
  // Kills mutation M3 (coordinator adoptName without `row.name === previous`).
  const f = await fixture(t, { catalogName: "Renamed by owner", botInfo: info("飞书里的名字") });
  await f.launch();
  const op = await settle(f);
  assert.equal(op.phase, "complete");
  assert.equal(await catalogName(f), "Renamed by owner", "local display name chosen in My bots wins");
  assert.equal(op.name, "飞书里的名字", "the operation still records the real Feishu name");
});

test("P023-V5 the read-back at connection ready adopts the Feishu name (operation already past agent creation)", async t => {
  // Fixture starts at phase connecting, so only the ready-time read-back (coordinator :651) can adopt the name.
  const f = await fixture(t, { botInfo: info("Ready Name") });
  await f.launch();
  const op = await settle(f);
  assert.equal(op.phase, "complete");
  assert.equal(op.name, "Ready Name");
  assert.equal(op.presetName, "Fixture");
  assert.ok(op.nameCheckedAt, "read-back recorded");
  assert.equal(await catalogName(f), "Ready Name");
  assert.match(welcomeText(f), /Ready Name/);
  assert.match(readyCard(f), /Ready Name/);
});

test("P023-V6 a failed read before agent creation is retried when the connection is ready", async t => {
  const f = await fixture(t, { createAgent: true, botInfoFor: call => call === 1 ? new Error("network") : info("Late Name") });
  await f.launch();
  const op = await settle(f);
  assert.equal(op.phase, "complete");
  assert.equal(op.name, "Late Name");
  assert.equal(await catalogName(f), "Late Name");
  assert.match(welcomeText(f), /Late Name/);
  assert.match(readyCard(f), /Late Name/);
  // Known limit (Minor-1, follow-up): the agent was already created with the prefilled title.
  assert.equal(f.creates[0].title, "Fixture");
});

for (const [label, raw] of [["a control character", "Bot\u0007"], ["a newline", "Bot\nName"], ["only spaces", "   "],
  ["a C1 control", "Bot\u0085"], ["a line separator", "Bot\u2028Name"], ["a paragraph separator", "Bot\u2029Name"]]) {
  test(`P023-V7 an untrusted Feishu name with ${label} is ignored and the prefill stays`, async t => {
    const f = await fixture(t, { botInfo: info(raw) });
    await f.launch();
    const op = await settle(f);
    assert.equal(op.phase, "complete");
    assert.equal(op.name, "Fixture");
    assert.equal(op.presetName, undefined);
    assert.equal(await catalogName(f), "Fixture");
    assert.match(welcomeText(f), /Fixture/);
  });
}

test("P023-V8 an over-long Feishu name is cut on whole characters before it is used", async t => {
  const f = await fixture(t, { botInfo: info("a".repeat(99) + "🤖tail") });
  await f.launch();
  const op = await settle(f);
  assert.equal(op.phase, "complete");
  assert.equal(op.name, "a".repeat(99));
  assert.equal(await catalogName(f), "a".repeat(99));
});

test("P023-V9 a Feishu name with mentions or markdown is shown as plain text and escaped in My bots", async t => {
  const raw = "<at id=all></at> **bold** [link](https://x.test) _x_";
  const f = await fixture(t, { botInfo: info(raw) });
  await f.launch();
  const op = await settle(f);
  assert.equal(op.phase, "complete");
  assert.equal(op.name, raw);
  // Welcome and ready cards only carry the name in plain_text nodes.
  const plainOnly = card => {
    const hits = [];
    (function walk(node) {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!node || typeof node !== "object") return;
      for (const [k, v] of Object.entries(node)) {
        if (typeof v === "string" && v.includes("<at id=all>")) hits.push({ key: k, tag: node.tag });
        else walk(v);
      }
    })(card);
    return hits;
  };
  for (const card of [f.welcomes[0], f.larks[manager].patched.filter(p => p.messageId === "original-card").at(-1).card]) {
    const hits = plainOnly(card);
    assert.ok(hits.length > 0, "name shown");
    for (const hit of hits) assert.equal(hit.tag, "plain_text", JSON.stringify(hit));
  }
  const { managementListCard } = await import("../../server/bots/management-cards.ts");
  const list = JSON.stringify(managementListCard([{ appId: app, name: await catalogName(f), status: "online", model: "codex/m", cwd: f.root, generation: "g" }], { locale: "zh-CN" }));
  assert.doesNotMatch(list, /<at id=all>/);
  assert.doesNotMatch(list, /\*\*bold\*\*|\[link\]\(/);
});
