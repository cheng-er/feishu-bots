import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createTransferTool } from "../../../server/transfer/tool.ts";
import { messages } from "../../../server/i18n.ts";
import {
  APP, ASSISTANT, FakeCards, FakeTransferPort, MemoryStore, OTHER_APP, QUESTION, REQUEST_ID, declaration, ready,
} from "./fakes.ts";

async function scratch(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "feishu-g3-tool-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function install(root: string, value: unknown) {
  await mkdir(join(root, "extensions"), { recursive: true });
  await writeFile(join(root, "extensions", "capabilities.v1.json"),
    typeof value === "string" ? value : JSON.stringify(value), "utf8");
}

async function until(condition: () => boolean, label: string) {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(label);
}

function tool(root: string, overrides: {
  locale?: "en" | "zh-CN"; cards?: FakeCards; readSession?: () => ReturnType<typeof ready>;
} = {}) {
  const store = new MemoryStore();
  const port = new FakeTransferPort();
  const cards = overrides.cards ?? new FakeCards();
  const created = createTransferTool({
    root,
    readSession: overrides.readSession ?? (() => ready()),
    sendCard: cards.send,
    store,
    agent: port,
    locale: () => overrides.locale ?? "en",
  });
  return { created, store, port, cards };
}

const context = (agentId = QUESTION.agentId) => ({
  agent: { id: agentId, workspaceId: null, parentAgentId: null, provider: "example", cwd: "C:\\fixture", title: null, background: false, metadata: {} },
  paseo: {} as never,
  signal: new AbortController().signal,
});

test("G3-01f the tool appears only after a valid declaration and only for a bound transfer source", async t => {
  const root = await scratch(t);
  const missing = tool(root);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(missing.created.approved(QUESTION.agentId), false);
  assert.equal(missing.created.current(QUESTION.agentId), undefined);
  missing.created.stop();

  await install(root, "{broken");
  const warn = t.mock.method(console, "warn", () => {});
  const broken = tool(root);
  await until(() => warn.mock.calls.some(call => call.arguments[1] === "G_CONFIG_INVALID"), "invalid diagnostic");
  assert.deepEqual(warn.mock.calls.find(call => call.arguments[1] === "G_CONFIG_INVALID")?.arguments[2],
    { operation: "load-capabilities" });
  assert.equal(broken.created.approved(QUESTION.agentId), false);
  broken.created.stop();

  await install(root, declaration);
  const valid = tool(root);
  await until(() => valid.created.current(QUESTION.agentId) !== undefined, "tool loaded");
  assert.equal(valid.created.approved(QUESTION.agentId), true);
  assert.equal(valid.created.approved(ASSISTANT.agentId), true);
  assert.equal(valid.created.approved("agent-coding"), false);
  const definition = valid.created.current(QUESTION.agentId)!;
  assert.equal(definition.name, "feishu_bots_transfer");
  for (const invalid of [
    { requestId: REQUEST_ID, routeId: "unknown", text: "请处理" },
    { requestId: REQUEST_ID, routeId: "to-coding", text: "请处理" },
    { requestId: REQUEST_ID, routeId: "to-assistant", text: "请处理", chatId: "oc_manual" },
    { requestId: REQUEST_ID, routeId: "to-assistant", text: "请处理", agentId: "agent-manual" },
    { requestId: "not-a-uuid", routeId: "to-assistant", text: "请处理" },
    { requestId: REQUEST_ID, routeId: "to-assistant", text: " " },
  ]) {
    assert.equal(definition.input.safeParse(invalid).success, false, JSON.stringify(invalid));
  }
  assert.equal(definition.input.safeParse({ requestId: REQUEST_ID, routeId: "q-to-coding", text: "请处理" }).success, true);
  const assistantTool = valid.created.current(ASSISTANT.agentId)!;
  assert.equal(assistantTool.input.safeParse({ requestId: REQUEST_ID, routeId: "to-coding", text: "请处理" }).success, true);
  assert.equal(assistantTool.input.safeParse({ requestId: REQUEST_ID, routeId: "to-assistant", text: "请处理" }).success, false);
  valid.created.stop();
  assert.equal(valid.created.approved(QUESTION.agentId), false);
  assert.equal(valid.created.current(QUESTION.agentId), undefined);
});

test("G3-04e an approved tool returns the structured result and localized copy", async t => {
  const root = await scratch(t);
  await install(root, declaration);
  const zh = tool(root, { locale: "zh-CN" });
  await until(() => zh.created.current(QUESTION.agentId) !== undefined, "tool loaded");
  const definition = zh.created.current(QUESTION.agentId)!;
  const result = await definition.execute(definition.input.parse({ requestId: REQUEST_ID, routeId: "to-assistant", text: "请处理" }),
    context());
  assert.deepEqual(result, {
    structuredContent: { status: "confirmed" },
    text: "已转给 助理",
  });
  assert.equal(zh.cards.sent.length, 1);
  assert.equal(zh.port.sends.length, 1);

  const en = tool(root);
  await until(() => en.created.current(QUESTION.agentId) !== undefined, "tool loaded");
  const enTool = en.created.current(QUESTION.agentId)!;
  const rejected = await enTool.execute(
    enTool.input.parse({ requestId: REQUEST_ID, routeId: "to-question", text: "请处理" }), context());
  assert.deepEqual(rejected.structuredContent, { status: "rejected", code: "G_NOT_AUTHORIZED", retryAfterMs: null });
  assert.equal(rejected.text, messages("en").errG_NOT_AUTHORIZED);
  assert.equal(rejected.isError, true);
  assert.equal(en.port.sends.length, 0);
  zh.created.stop();
  en.created.stop();
});

test("G3-R8a contribution follows the live app and source binding and the route enum is per source", async t => {
  const root = await scratch(t);
  await install(root, declaration);
  let session = ready();
  const store = new MemoryStore();
  const port = new FakeTransferPort();
  const cards = new FakeCards();
  const created = createTransferTool({
    root, readSession: () => session, sendCard: cards.send, store, agent: port, locale: () => "en",
  });
  await until(() => created.current(QUESTION.agentId) !== undefined, "tool loaded");
  const questionTool = created.current(QUESTION.agentId)!;
  assert.equal(questionTool.input.safeParse({ requestId: REQUEST_ID, routeId: "to-coding", text: "x" }).success, false);
  assert.equal(questionTool.input.safeParse({ requestId: REQUEST_ID, routeId: "q-to-coding", text: "x" }).success, true);
  const foreign = await questionTool.execute(undefined, context());
  assert.deepEqual((foreign as { structuredContent: unknown }).structuredContent,
    { status: "rejected", code: "G_NOT_AUTHORIZED", retryAfterMs: null });
  assert.equal(port.sends.length, 0);
  assert.equal(cards.sent.length, 0);

  session = ready([{ ...QUESTION, chatId: "oc_moved", boundAt: "2026-02-02T00:00:00.000Z" }, ASSISTANT]);
  assert.equal(created.approved(QUESTION.agentId), false);
  assert.equal(created.current(QUESTION.agentId), undefined);
  assert.equal(created.current(ASSISTANT.agentId) !== undefined, true);

  session = ready([QUESTION, ASSISTANT], OTHER_APP);
  assert.equal(created.current(QUESTION.agentId), undefined);
  assert.equal(created.current(ASSISTANT.agentId), undefined);
  created.stop();
});
