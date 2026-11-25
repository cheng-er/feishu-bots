import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createTransferTool } from "../../../server/transfer/tool.ts";
import { messages } from "../../../server/i18n.ts";
import {
  APP, FakeCards, FakeTransferPort, MemoryStore, QUESTION, REQUEST_ID, declaration, ready,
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

function tool(root: string, overrides: { locale?: "en" | "zh-CN"; cards?: FakeCards } = {}) {
  const store = new MemoryStore();
  const port = new FakeTransferPort();
  const cards = overrides.cards ?? new FakeCards();
  const created = createTransferTool({
    root,
    readSession: () => ready(),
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
  assert.equal(missing.created.current(), undefined);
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
  await until(() => valid.created.current() !== undefined, "tool loaded");
  assert.equal(valid.created.approved(QUESTION.agentId), true);
  assert.equal(valid.created.approved("agent-coding"), false);
  const definition = valid.created.current()!;
  assert.equal(definition.name, "feishu_bots_transfer");
  for (const invalid of [
    { requestId: REQUEST_ID, routeId: "unknown", text: "请处理" },
    { requestId: REQUEST_ID, routeId: "to-assistant", text: "请处理", chatId: "oc_manual" },
    { requestId: REQUEST_ID, routeId: "to-assistant", text: "请处理", agentId: "agent-manual" },
    { requestId: "not-a-uuid", routeId: "to-assistant", text: "请处理" },
    { requestId: REQUEST_ID, routeId: "to-assistant", text: " " },
  ]) {
    assert.equal(definition.input.safeParse(invalid).success, false, JSON.stringify(invalid));
  }
  valid.created.stop();
  assert.equal(valid.created.approved(QUESTION.agentId), false);
  assert.equal(valid.created.current(), undefined);
});

test("G3-04e an approved tool returns the structured result and localized copy", async t => {
  const root = await scratch(t);
  await install(root, declaration);
  const zh = tool(root, { locale: "zh-CN" });
  await until(() => zh.created.current() !== undefined, "tool loaded");
  const definition = zh.created.current()!;
  const result = await definition.execute(definition.input.parse({ requestId: REQUEST_ID, routeId: "to-assistant", text: "请处理" }),
    context());
  assert.deepEqual(result, {
    structuredContent: { status: "confirmed" },
    text: "已转给 助理",
  });
  assert.equal(zh.cards.sent.length, 1);
  assert.equal(zh.port.sends.length, 1);

  const en = tool(root);
  await until(() => en.created.current() !== undefined, "tool loaded");
  const rejected = await en.created.current()!.execute(
    en.created.current()!.input.parse({ requestId: REQUEST_ID, routeId: "to-question", text: "请处理" }), context());
  assert.deepEqual(rejected.structuredContent, { status: "rejected", code: "G_NOT_AUTHORIZED", retryAfterMs: null });
  assert.equal(rejected.text, messages("en").errG_NOT_AUTHORIZED);
  assert.equal(rejected.isError, true);
  assert.equal(en.port.sends.length, 0);
  zh.created.stop();
  en.created.stop();
});
