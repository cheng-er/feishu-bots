import assert from "node:assert/strict";
import { mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentToolContext, AgentToolDefinition, PluginHookPayload, PluginServerContext } from "@getpaseo/plugin/server";
import { createRuntime } from "../../server/runtime.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { MediaFileStore } from "../../server/store/media-files.ts";
import type { GCapabilitiesV1 } from "../../shared/g-common.ts";
import type { Locale } from "../../shared/settings.ts";
import type { PluginState } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";
import { wireEvent, wireMembership } from "../fakes/fake-lark.ts";
import {
  FakeMediaLarkHttp,
  MediaPaseo,
  PNG,
  TEXT,
  appId,
  declaration,
  imageKey,
  installDeclaration,
  listMediaFiles,
  tempHome,
} from "../g/media/media-support.ts";

const boundAt = "2026-01-01T00:00:00.000Z";
const ownerOpenId = "ou_owner";
const otherApp = "cli_00000000000000b2";
const toolName = "feishu_bots_send_file";
const requestId = "12345678-9abc-4def-8abc-123456789abc";
const DAY = 24 * 60 * 60 * 1000;
type Open = PluginHookPayload<"agent.open.before">["request"];
type Runtime = ReturnType<typeof createRuntime>;

async function until(condition: () => boolean | Promise<boolean>, label: string, advance: () => void) {
  for (let index = 0; index < 400; index++) {
    if (await condition()) return;
    advance();
    await delay(10);
  }
  assert.fail(label);
}

async function setup(t: TestContext, options: { capabilities?: GCapabilitiesV1 | null; locale?: Locale } = {}) {
  const { home, root } = await tempHome(t);
  const clock = new FakeClock();
  const binding = { agentId: "agent-question", chatId: "oc_question", boundAt, ownerOpenId };
  const paseo = new MediaPaseo(clock, home);
  const lark = new FakeMediaLarkHttp();
  const feishu = await lark.installMedia(t);
  const settings = new FakeSettings(options.locale);
  await writeAppSecret(root, { appId, appSecret: "fixture" });
  const seeded = new StateStore({ root });
  await seeded.load();
  await seeded.update(state => { state.bindings = [binding]; });
  await seeded.close();
  if (options.capabilities !== null) {
    await installDeclaration(root, options.capabilities ?? declaration(binding.agentId, binding.chatId, binding.boundAt));
  }

  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  let runtime!: Runtime;
  const factoryKey = Symbol.for("feishu.test.g1.runtime");
  Reflect.set(globalThis, factoryKey, (deps: Parameters<typeof createRuntime>[0]) => {
    assert.equal(deps.root, root);
    runtime = createRuntime({ ...deps, claimApplication: async () => async () => {}, connect: async () => paseo, feishu, clock, statusCards: false });
    return runtime;
  });
  const resolve = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "./server/runtime.ts" && context.parentURL?.includes("/index.server.ts")) {
        const code = 'export const createRuntime = (...args) => globalThis[Symbol.for("' + factoryKey.description + '")](...args);';
        return { url: "data:text/javascript," + encodeURIComponent(code), shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  const { default: contribute } = await import("../../index.server.ts?g1=" + encodeURIComponent(home));

  let hook: ((payload: { request: Open }, context: Omit<AgentToolContext, "agent">) => Promise<Open | void>) | undefined;
  let unload: (() => Promise<void>) | undefined;
  const server = {
    registerSettings: settings.registerSettings,
    handle: () => {},
    addHook(name: string, handler: typeof hook) {
      assert.equal(name, "agent.open.before");
      assert.equal(hook, undefined);
      hook = handler;
      return () => { hook = undefined; };
    },
  };
  t.after(async () => {
    try {
      await unload?.();
    } finally {
      resolve.deregister();
      Reflect.deleteProperty(globalThis, factoryKey);
      if (previous === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previous;
    }
  });

  const hostContext = { paseo: paseo.api as unknown as AgentToolContext["paseo"], signal: new AbortController().signal };
  function load() {
    unload = contribute(server as unknown as PluginServerContext);
  }
  async function stopRuntime() {
    await unload?.();
    unload = undefined;
  }
  async function start() {
    load();
    await runtime.start();
    await until(() => runtime.status().state === "running", "runtime running", () => clock.advance(1000));
  }
  async function open(agentId: string, patch: Partial<Open> = {}, signal = hostContext.signal) {
    const request: Open = {
      agentId, workspaceId: null, provider: "example-provider", cwd: home, reason: "resume",
      purpose: "interactive", title: null, background: false, labels: {}, metadata: {},
      tools: [], env: {}, mcpServers: {}, ...patch,
    };
    return await hook?.({ request }, { ...hostContext, signal }) ?? request;
  }
  async function tool(agentId = binding.agentId) {
    let result: AgentToolDefinition | undefined;
    assert.ok(hook, "agent.open.before registered");
    await until(async () => {
      result = (await open(agentId)).tools.find(value => value.name === toolName);
      return result !== undefined;
    }, "approved agent received the media tool", () => clock.advance(1000));
    return result!;
  }
  function invoke(definition: AgentToolDefinition, input: unknown, agentId = binding.agentId, signal = hostContext.signal) {
    return definition.execute(definition.input.parse(input), {
      ...hostContext, signal,
      agent: { id: agentId, workspaceId: null, parentAgentId: null, provider: "example-provider", cwd: home, title: null, background: false, metadata: {} },
    });
  }
  async function send(kind: "image" | "file", id: string, content: object, chatId = binding.chatId, senderOpenId = ownerOpenId) {
    await lark.invoke(wireEvent({
      sender: { sender_id: { open_id: senderOpenId }, sender_type: "user" },
      message: {
        message_id: id, chat_id: chatId, chat_type: "group", message_type: kind,
        create_time: String(Date.parse(clock.now())), content: JSON.stringify(content),
      },
    }));
    clock.advance(1000);
  }
  async function state() {
    return JSON.parse(await readFile(join(root, "state.json"), "utf8")) as PluginState;
  }
  async function seedJob(job: PluginState["jobs"][number]) {
    const store = new StateStore({ root });
    await store.load();
    await store.update(draft => { draft.jobs.push(job); });
    await store.close();
  }
  return {
    home, root, clock, binding, paseo, lark, settings, start, open, tool, invoke, send, state, seedJob,
    load, stopRuntime,
    waitFor: (condition: () => boolean | Promise<boolean>, label: string) =>
      until(condition, label, () => clock.advance(1000)),
    get runtime() { return runtime; },
    get hook() { return hook; },
  };
}

test("G1-01b an owner image is downloaded, saved and uploaded to the bound agent", async t => {
  const f = await setup(t);
  await f.start();
  f.lark.resource("om_image_1", imageKey, "image", { kind: "bytes", chunks: [PNG], contentType: "image/png" });
  await f.send("image", "om_image_1", { image_key: imageKey });
  await f.waitFor(() => f.paseo.mediaSends.length === 1, "attachment submitted to the agent");
  assert.deepEqual(f.lark.mediaRequests, [{ messageId: "om_image_1", fileKey: imageKey, type: "image" }]);
  assert.equal(f.paseo.uploads.length, 1);
  assert.equal(f.paseo.uploads[0].mimeType, "image/png");
  assert.deepEqual(Buffer.from(f.paseo.uploads[0].bytes), Buffer.from(PNG));
  assert.equal(f.paseo.mediaSends[0].attachments.length, 1);
  assert.equal(f.paseo.mediaSends[0].attachments[0].type, "uploaded_file");
  assert.equal(f.paseo.mediaSends[0].attachments[0].size, PNG.byteLength);
  const files = await listMediaFiles(f.root);
  assert.equal(files.length, 1);
  assert.match(files[0].path.replace(/\\/g, "/"), /\/media\/[0-9a-f]{32}\/[0-9a-f]{32}\.png$/);
  assert.ok(f.lark.sent.some(item => item.uuid === "media:om_image_1:0"), "queued acknowledgement sent");
  await f.waitFor(() => f.lark.sent.some(item => item.uuid === "om_image_1:0"), "reply sent");
  const job = (await f.state()).jobs[0];
  assert.equal(job.media?.stage, "uploaded");
  assert.equal(job.media?.upload?.size, PNG.byteLength);
  assert.equal(job.dispatch, "sent");
});

test("G1-01c a file is normalized with its name and only the owner in the bound group is accepted", async t => {
  const f = await setup(t);
  await f.start();
  f.lark.resource("om_file_1", "file_key_1", "file", { kind: "bytes", chunks: [TEXT], contentType: "text/plain" });
  await f.send("file", "om_file_1", { file_key: "file_key_1", file_name: "report.txt" });
  await f.waitFor(() => f.paseo.mediaSends.length === 1, "file submitted to the agent");
  assert.equal(f.paseo.uploads[0].fileName, "report.txt");
  assert.deepEqual(Buffer.from(f.paseo.uploads[0].bytes), Buffer.from(TEXT));
  const files = await listMediaFiles(f.root);
  assert.match(files[0].path, /\.txt$/);
  assert.deepEqual(f.lark.mediaRequests, [{ messageId: "om_file_1", fileKey: "file_key_1", type: "file" }]);

  await f.send("image", "om_not_owner", { image_key: imageKey }, f.binding.chatId, "ou_someone_else");
  await f.send("image", "om_unbound", { image_key: imageKey }, "oc_other");
  await delay(50);
  f.clock.advance(1000);
  await delay(20);
  assert.equal(f.paseo.mediaSends.length, 1);
  assert.equal(f.paseo.uploads.length, 1);
  assert.deepEqual((await f.state()).jobs.map(job => job.id), ["om_file_1"]);
});

test("G1-06a replaying the same message event does not queue or submit a second attachment", async t => {
  const f = await setup(t);
  await f.start();
  f.lark.resource("om_image_2", imageKey, "image", { kind: "bytes", chunks: [PNG] });
  const event = wireEvent({
    sender: { sender_id: { open_id: ownerOpenId }, sender_type: "user" },
    message: {
      message_id: "om_image_2", chat_id: f.binding.chatId, chat_type: "group", message_type: "image",
      create_time: "1700000000000", content: JSON.stringify({ image_key: imageKey }),
    },
  });
  await f.lark.invoke(event);
  await f.waitFor(() => f.paseo.mediaSends.length === 1, "first submission");
  await f.lark.invoke(event);
  await f.clock.advance(1000);
  await delay(30);
  assert.equal(f.paseo.mediaSends.length, 1);
  assert.equal(f.paseo.uploads.length, 1);
  assert.equal((await f.state()).jobs.length, 1);
});

test("G1-06b restart after an attempted submit does not resend when the timeline is empty", async t => {
  const f = await setup(t);
  await f.start();
  f.lark.resource("om_image_3", imageKey, "image", { kind: "bytes", chunks: [PNG] });
  const gate = Promise.withResolvers<void>();
  f.paseo.sendGate = gate.promise;
  await f.send("image", "om_image_3", { image_key: imageKey });
  await f.waitFor(() => f.paseo.uploads.length === 1 && f.paseo.calls.length === 1, "upload then submit blocked");
  const before = (await f.state()).jobs[0];
  assert.equal(before.media?.stage, "uploaded");
  assert.equal(before.dispatch, "sending");
  await f.stopRuntime();
  f.paseo.sendGate = undefined;
  await f.start();
  await f.waitFor(() => f.lark.sent.some(item => item.uuid === "om_image_3:0"), "unconfirmed settlement sent");
  assert.equal(f.paseo.received.size, 0);
  assert.equal(f.paseo.calls.length, 1);
  assert.equal(f.paseo.uploads.length, 1);
  const job = (await f.state()).jobs[0];
  assert.equal(job.dispatch, "failed");
  assert.match(job.reply?.text ?? "", /may not have arrived/i);
});

test("G1-03d an expired pending attachment settles with a resend prompt and is removed", async t => {
  const f = await setup(t);
  const files = new MediaFileStore({ root: f.root });
  const saved = await files.save({ binding: f.binding, jobId: "om_expired", extension: "txt", bytes: TEXT, now: "2026-01-01T00:00:00.000Z" });
  const old = new Date(Date.parse("2026-01-01T00:00:00.000Z") - DAY);
  await utimes(join(f.root, saved.path), old, old);
  await f.seedJob({
    id: "om_expired", chatId: f.binding.chatId, agentId: f.binding.agentId, text: "", createdAt: "2026-01-01T00:00:00.000Z",
    dispatch: "pending", after: null, reply: null, card: null,
    media: {
      kind: "file", fileKey: "file_key", fileName: "old.txt", appId, binding: f.binding, stage: "saved",
      path: saved.path, savedAt: "2026-01-01T00:00:00.000Z", mimeType: "text/plain", upload: null,
    },
  });
  f.clock.advance(8 * DAY);
  await f.start();
  await f.waitFor(() => f.lark.sent.some(item => item.uuid === "om_expired:0"), "resend prompt sent");
  assert.equal(f.paseo.mediaSends.length, 0);
  assert.match(JSON.stringify(f.lark.sent.find(item => item.uuid === "om_expired:0")?.card), /expired/i);
  assert.equal(await files.exists(saved.path), false);
  assert.equal((await f.state()).jobs[0].dispatch, "failed");
});

test("G1-07b a rebind or app change before submit terminates the old job without sending", async t => {
  for (const change of ["rebind", "app"] as const) {
    await t.test(change, async t => {
      const f = await setup(t);
      const upload = { id: "uf_old", fileName: "old.txt", mimeType: "text/plain", size: 1, path: "/host/old.txt" };
      await f.seedJob({
        id: "om_seeded", chatId: f.binding.chatId, agentId: f.binding.agentId, text: "", createdAt: "2026-01-01T00:00:00.000Z",
        dispatch: "pending", after: null, reply: null, card: null,
        media: {
          kind: "file", fileKey: "file_key", fileName: "old.txt",
          appId: change === "app" ? otherApp : appId,
          binding: change === "rebind" ? { ...f.binding, boundAt: "2026-01-02T00:00:00.000Z" } : f.binding,
          stage: "uploaded", path: "media/abcd/abcd.txt", savedAt: "2026-01-01T00:00:00.000Z",
          mimeType: "text/plain", upload,
        },
      });
      await f.start();
      await f.waitFor(() => f.lark.sent.some(item => item.uuid === "om_seeded:0"), "old job settled");
      assert.equal(f.paseo.mediaSends.length, 0);
      assert.match(JSON.stringify(f.lark.sent.find(item => item.uuid === "om_seeded:0")?.card), /I can’t handle this attachment/);
      assert.equal((await f.state()).jobs[0].dispatch, "failed");
    });
  }
});

test("G1-07c leaving the group while an upload is in flight blocks the submit", async t => {
  const f = await setup(t);
  const files = new MediaFileStore({ root: f.root });
  const savedAt = f.clock.now();
  const saved = await files.save({ binding: f.binding, jobId: "om_leaving", extension: "txt", bytes: TEXT, now: savedAt });
  await f.seedJob({
    id: "om_leaving", chatId: f.binding.chatId, agentId: f.binding.agentId, text: "", createdAt: savedAt,
    dispatch: "pending", after: null, reply: null, card: null,
    media: {
      kind: "file", fileKey: "file_key", fileName: "leaving.txt", appId, binding: f.binding, stage: "saved",
      path: saved.path, savedAt, mimeType: "text/plain", upload: null,
    },
  });
  const gate = Promise.withResolvers<void>();
  f.paseo.uploadGate = gate.promise;
  await f.start();
  await f.waitFor(() => f.paseo.uploads.length === 1, "upload blocked in flight");
  await f.lark.invoke(wireMembership("im.chat.member.bot.deleted_v1", "event-left-1", f.binding.chatId));
  gate.resolve();
  f.paseo.uploadGate = undefined;
  await f.waitFor(() => f.lark.sent.some(item => item.uuid === "om_leaving:0"), "old job settled after leaving");
  assert.equal(f.paseo.mediaSends.length, 0);
  assert.equal((await f.state()).bindings.length, 0);
  assert.equal((await f.state()).jobs[0].dispatch, "failed");
});

test("G1-04h the approved agent sends one cwd file to its group and restart replays the result", async t => {
  const f = await setup(t);
  await writeFile(join(f.home, "note.txt"), "hello from cwd");
  await f.start();
  const definition = await f.tool();
  assert.throws(() => definition.input.parse({ requestId, relativePath: "note.txt", chatId: f.binding.chatId }));
  const result = await f.invoke(definition, { requestId, relativePath: "note.txt" });
  assert.deepEqual(result, { structuredContent: { status: "confirmed" }, text: "Attachment sent" });
  assert.equal(f.lark.files.length, 1);
  assert.equal(f.lark.files[0].fileName, "note.txt");
  assert.deepEqual(Buffer.from(f.lark.files[0].bytes).toString("utf8"), "hello from cwd");
  assert.equal(f.lark.mediaMessages.length, 1);
  assert.deepEqual(f.lark.mediaMessages[0].content, { file_key: "file_1" });
  assert.equal(f.lark.mediaMessages[0].chatId, f.binding.chatId);

  assert.deepEqual(await f.invoke(definition, { requestId, relativePath: "note.txt" }),
    { structuredContent: { status: "confirmed" }, text: "Attachment sent" });
  assert.equal(f.lark.files.length, 1);
  assert.equal(f.lark.mediaMessages.length, 1);

  await writeFile(join(f.home, "other.txt"), "other");
  assert.deepEqual(await f.invoke(definition, { requestId, relativePath: "other.txt" }), {
    structuredContent: { status: "rejected", code: "G_REQUEST_CONFLICT", retryAfterMs: null },
    text: "The file was created, but the attachment wasn’t sent: This request ID was used with different input. Check the original request.",
    isError: true,
  });

  await f.stopRuntime();
  await f.start();
  const reloaded = await f.tool();
  assert.deepEqual(await f.invoke(reloaded, { requestId, relativePath: "note.txt" }),
    { structuredContent: { status: "confirmed" }, text: "Attachment sent" });
  assert.equal(f.lark.files.length, 1);
  assert.equal(f.lark.mediaMessages.length, 1);
});

test("G1-08f only approved foreground interactive agents receive the media tool", async t => {
  const f = await setup(t);
  f.load();
  assert.deepEqual((await f.open(f.binding.agentId)).tools, []);
  await f.runtime.start();
  await f.waitFor(() => f.runtime.status().state === "running", "runtime running");
  const definition = await f.tool();
  assert.deepEqual((await f.open(f.binding.agentId)).tools, [definition]);
  assert.deepEqual((await f.open("agent-other")).tools, []);
  assert.deepEqual((await f.open(f.binding.agentId, { background: true })).tools, []);
  assert.deepEqual((await f.open(f.binding.agentId, { purpose: "history" })).tools, []);
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual((await f.open(f.binding.agentId, {}, aborted.signal)).tools, []);
  await f.stopRuntime();
  assert.deepEqual((await f.invoke(definition, { requestId, relativePath: "missing.txt" })).structuredContent,
    { status: "rejected", code: "STOPPED", retryAfterMs: null });
});

test("G1-08g media stays off when the declaration omits receive_media", async t => {
  const fixed = declaration("agent-question", "oc_question", boundAt);
  const f = await setup(t, { capabilities: { ...fixed, capabilities: [{ bindingId: "question", capability: "send_file" }] } });
  await f.start();
  f.lark.resource("om_image_4", imageKey, "image", { kind: "bytes", chunks: [PNG] });
  await f.send("image", "om_image_4", { image_key: imageKey });
  await f.clock.advance(1000);
  await delay(30);
  assert.equal(f.lark.mediaRequests.length, 0);
  assert.equal(f.paseo.mediaSends.length, 0);
  assert.equal((await f.state()).jobs.length, 0);
});

test("G1-R1-20 an accepted host submit with a lost ACK is reconciled before any retry", async t => {
  const f = await setup(t);
  await f.start();
  const original = f.paseo.send.bind(f.paseo);
  let calls = 0;
  let reconciled = 0;
  f.paseo.submitted = async () => { reconciled++; return calls > 0 ? "found" : "absent"; };
  f.paseo.send = async (...args) => {
    calls++;
    const result = await original(...args);
    if (calls === 1) return "uncertain";
    return result;
  };
  f.lark.resource("om_ack", imageKey, "image", { kind: "bytes", chunks: [PNG] });
  await f.send("image", "om_ack", { image_key: imageKey });
  await f.waitFor(() => f.paseo.received.size === 1, "host accepted the first submit");
  await f.waitFor(async () => (await f.state()).jobs[0]?.dispatch === "sent", "job settled after reconciliation");
  await delay(30);
  assert.equal(calls, 1);
  assert.equal(reconciled, 1);
  assert.equal(f.paseo.uploads.length, 1);
});

test("G1-R1-21 a restored queued attachment rechecks the receive_media grant", async t => {
  const f = await setup(t, { capabilities: null });
  await f.seedJob({
    id: "om_revoked", chatId: f.binding.chatId, agentId: f.binding.agentId, text: "", createdAt: boundAt,
    dispatch: "pending", after: null, reply: null, card: null,
    media: { kind: "image", fileKey: imageKey, fileName: null, appId, binding: f.binding, stage: "queued", path: null, savedAt: null, mimeType: null, upload: null },
  });
  f.lark.resource("om_revoked", imageKey, "image", { kind: "bytes", chunks: [PNG] });
  await f.start();
  await delay(80);
  assert.equal(f.lark.mediaRequests.length, 0);
  assert.equal(f.paseo.uploads.length, 0);
  assert.equal(f.paseo.received.size, 0);
});

test("G1-R1-22 an uploaded but unsubmitted attachment past seven days is not submitted", async t => {
  const f = await setup(t);
  const files = new MediaFileStore({ root: f.root });
  const savedAt = "2026-01-01T00:00:00.000Z";
  const saved = await files.save({ binding: f.binding, jobId: "om_uploaded_expired", extension: "txt", bytes: TEXT, now: savedAt });
  const old = new Date(Date.parse(savedAt) - DAY);
  await utimes(join(f.root, saved.path), old, old);
  await f.seedJob({
    id: "om_uploaded_expired", chatId: f.binding.chatId, agentId: f.binding.agentId, text: "", createdAt: savedAt,
    dispatch: "pending", after: null, reply: null, card: null,
    media: {
      kind: "file", fileKey: "file_key", fileName: "old.txt", appId, binding: f.binding, stage: "uploaded",
      path: saved.path, savedAt, mimeType: "text/plain",
      upload: { id: "uf_old", fileName: "old.txt", mimeType: "text/plain", size: TEXT.length, path: join(f.home, "fixture-ref") },
    },
  });
  f.clock.advance(8 * DAY);
  await f.start();
  await f.waitFor(() => f.lark.sent.some(item => item.uuid === "om_uploaded_expired:0"), "expired submit settled");
  assert.equal(f.paseo.received.size, 0);
  assert.match(JSON.stringify(f.lark.sent.find(item => item.uuid === "om_uploaded_expired:0")?.card), /expired/i);
});

test("G1-R1-23 a live plugin periodically sweeps expired media", async t => {
  const f = await setup(t);
  await f.start();
  const files = new MediaFileStore({ root: f.root });
  const saved = await files.save({ binding: f.binding, jobId: "om_live_retention", extension: "txt", bytes: TEXT, now: f.clock.now() });
  await utimes(join(f.root, saved.path), new Date(f.clock.now()), new Date(f.clock.now()));
  f.clock.advance(8 * DAY);
  for (let index = 0; index < 40 && await files.exists(saved.path); index++) await delay(10);
  assert.equal(await files.exists(saved.path), false);
});

test("G1-R1-15 an oversized inbound image gets a explicit size prompt and no upload", async t => {
  const f = await setup(t);
  await f.start();
  const big = Buffer.alloc(10 * 1024 * 1024 + 1);
  PNG.forEach((value, index) => { big[index] = value; });
  f.lark.resource("om_big", imageKey, "image", { kind: "bytes", chunks: [big] });
  await f.send("image", "om_big", { image_key: imageKey });
  await f.waitFor(() => f.lark.sent.some(item => item.uuid === "om_big:0"), "oversize prompt sent");
  assert.equal(f.paseo.uploads.length, 0);
  assert.equal(f.paseo.mediaSends.length, 0);
  assert.match(JSON.stringify(f.lark.sent.find(item => item.uuid === "om_big:0")?.card), /too large/i);
});

test("G1-R2-03 unbinding during the submit reconciliation blocks the old attachment", async t => {
  const f = await setup(t);
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  f.paseo.submitted = async () => { entered.resolve(); await gate.promise; return "absent"; };
  await f.seedJob({
    id: "om_unbind_reconcile", chatId: f.binding.chatId, agentId: f.binding.agentId, text: "", createdAt: boundAt,
    dispatch: "sending", after: { epoch: "e", seq: 0 }, reply: null, card: null,
    media: {
      kind: "file", fileKey: "file_key", fileName: "note.txt", appId, binding: f.binding, stage: "uploaded",
      path: "media/abcd/abcd.txt", savedAt: boundAt, mimeType: "text/plain",
      upload: { id: "uf_old", fileName: "note.txt", mimeType: "text/plain", size: TEXT.length, path: join(f.home, "ref") },
    },
  });
  await f.start();
  f.clock.advance(1000);
  await entered.promise;
  assert.deepEqual(await f.runtime.pairing.remove(f.binding.chatId), { removed: true });
  gate.resolve();
  await f.waitFor(() => f.lark.sent.some(item => item.uuid === "om_unbind_reconcile:0"), "old job settled after unbind");
  assert.equal(f.paseo.received.size, 0);
  assert.equal((await f.state()).jobs[0].dispatch, "failed");
});

test("G1-R2-04 an empty timeline after a lost ACK never resubmits", async t => {
  const f = await setup(t);
  await f.start();
  const original = f.paseo.send.bind(f.paseo);
  let calls = 0;
  f.paseo.submitted = async () => "absent";
  f.paseo.send = async (...args) => {
    calls++;
    const result = await original(...args);
    return calls === 1 ? "uncertain" : result;
  };
  f.lark.resource("om_empty_timeline", imageKey, "image", { kind: "bytes", chunks: [PNG] });
  await f.send("image", "om_empty_timeline", { image_key: imageKey });
  await f.waitFor(() => f.paseo.received.size === 1, "host accepted the first submit");
  for (let index = 0; index < 3; index++) {
    f.clock.advance(2000);
    await delay(20);
  }
  assert.equal(calls, 1);
  assert.equal((await f.state()).jobs[0].dispatch, "failed");
  assert.match(JSON.stringify((await f.state()).jobs[0].reply?.text), /may not have arrived/i);
});

test("G1-R3-03 a reconciliation exception after a lost ACK settles without another send", async t => {
  const f = await setup(t);
  const original = f.paseo.send.bind(f.paseo);
  let checks = 0;
  f.paseo.send = async (...args) => {
    const result = await original(...args);
    return f.paseo.mediaSends.length === 1 ? "uncertain" : result;
  };
  f.paseo.submitted = async () => {
    if (++checks === 1) throw new Error("agent reference unavailable");
    return "found";
  };
  await f.start();
  const id = "om_lost_ack_exception";
  f.lark.resource(id, imageKey, "image", { kind: "bytes", chunks: [PNG] });
  await f.send("image", id, { image_key: imageKey });
  await f.waitFor(async () => {
    const dispatch = (await f.state()).jobs[0]?.dispatch;
    return dispatch === "failed" || dispatch === "sent";
  }, "submit settles after reconciliation exception");
  assert.equal(f.paseo.received.size, 1);
  const job = (await f.state()).jobs[0];
  assert.deepEqual({ sends: f.paseo.mediaSends.length, checks, dispatch: job.dispatch, reply: job.reply?.text }, {
    sends: 1, checks: 1, dispatch: "failed",
    reply: "Your attachment may not have arrived. If I don’t reply soon, please send it again.",
  });
});

test("G1-R3-04 a restored submit with a reconciliation exception settles unconfirmed in Chinese", async t => {
  const f = await setup(t, { locale: "zh-CN" });
  let checks = 0;
  f.paseo.submitted = async () => {
    if (++checks === 1) throw new Error("agent reference unavailable");
    return "found";
  };
  await f.seedJob({
    id: "om_restored_exception", chatId: f.binding.chatId, agentId: f.binding.agentId, text: "", createdAt: boundAt,
    dispatch: "sending", after: { epoch: "e", seq: 0 }, reply: null, card: null,
    media: {
      kind: "file", fileKey: "file_key", fileName: "note.txt", appId, binding: f.binding, stage: "uploaded",
      path: "media/abcd/abcd.txt", savedAt: boundAt, mimeType: "text/plain",
      upload: { id: "uf_old", fileName: "note.txt", mimeType: "text/plain", size: TEXT.length, path: join(f.home, "ref") },
    },
  });
  await f.start();
  await f.waitFor(async () => (await f.state()).jobs[0].dispatch !== "sending", "restored submit settles");
  const job = (await f.state()).jobs[0];
  assert.deepEqual({ sends: f.paseo.mediaSends.length, checks, dispatch: job.dispatch, reply: job.reply?.text }, {
    sends: 0, checks: 1, dispatch: "failed", reply: "附件可能没送到，如果一会儿没有回复，请重新发送。",
  });
});

test("G1-R3-05 an unconfirmed outbound tool result asks the user to check the chat", async t => {
  for (const [locale, text] of [
    ["en", "The file was created, but I can’t confirm whether the attachment arrived. Check this chat before deciding whether to send it again."],
    ["zh-CN", "文件已生成，但暂时确认不了附件是否送到，请先看一下聊天记录，再决定要不要重发。"],
  ] as const) {
    await t.test(locale, async t => {
      const f = await setup(t, { locale });
      await writeFile(join(f.home, "note.txt"), TEXT);
      await f.start();
      const definition = await f.tool();
      f.lark.mediaResults.push(new Error("Feishu ACK lost"));
      const result = await f.invoke(definition, { requestId, relativePath: "note.txt" });
      assert.equal(f.lark.mediaMessages.length, 1);
      assert.deepEqual(result, {
        structuredContent: { status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null }, text, isError: true,
      });
    });
  }
});

test("H2-R1-02 disabled card receipt arrives before upload completes", async t => {
  const f = await setup(t);
  await f.start();
  const gate = Promise.withResolvers<void>();
  f.paseo.uploadGate = gate.promise;
  f.lark.resource("om_h2_r1", imageKey, "image", { kind: "bytes", chunks: [PNG], contentType: "image/png" });
  try {
    await f.send("image", "om_h2_r1", { image_key: imageKey });
    await f.waitFor(() => f.paseo.uploads.length === 1, "upload blocked");
    assert.equal(f.paseo.mediaSends.length, 0);
    assert.equal(f.lark.sent.filter(row => row.uuid === "media:om_h2_r1:0").length, 1);
  } finally {
    gate.resolve();
  }
});
