import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { approvedTransferAgent, loadTransferDeclaration, transferRouteIds } from "../../../server/transfer/declaration.ts";
import { declaration } from "./fakes.ts";

async function scratch(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "feishu-g3-decl-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function install(root: string, value: unknown) {
  await mkdir(join(root, "extensions"), { recursive: true });
  const text = typeof value === "string" ? value : JSON.stringify(value);
  await writeFile(join(root, "extensions", "capabilities.v1.json"), text, "utf8");
}

const diagnostic = { status: "invalid", diagnostic: { operation: "load-capabilities", code: "G_CONFIG_INVALID" } };

test("G3-01a a missing declaration disables transfer and a malformed or oversized one is a fixed diagnostic", async t => {
  const root = await scratch(t);
  assert.deepEqual(await loadTransferDeclaration(root), { status: "disabled" });
  await install(root, "{broken");
  assert.deepEqual(await loadTransferDeclaration(root), diagnostic);
  await install(root, { ...declaration, extra: true });
  assert.deepEqual(await loadTransferDeclaration(root), diagnostic);
  const oversized = JSON.stringify(declaration) + " ".repeat(65537);
  await install(root, oversized);
  assert.deepEqual(await loadTransferDeclaration(root), diagnostic);
  await install(root, declaration);
  assert.deepEqual(await loadTransferDeclaration(root), { status: "loaded", declaration });
});

test("G3-01b only a bound agent with a transfer grant and a source route is approved", async t => {
  const root = await scratch(t);
  await install(root, declaration);
  const loaded = await loadTransferDeclaration(root);
  assert.equal(loaded.status, "loaded");
  if (loaded.status !== "loaded") return;
  assert.deepEqual(transferRouteIds(loaded.declaration), ["to-assistant", "to-coding", "q-to-coding", "to-question"]);
  assert.equal(approvedTransferAgent(loaded.declaration, "agent-question"), true);
  assert.equal(approvedTransferAgent(loaded.declaration, "agent-assistant"), true);
  assert.equal(approvedTransferAgent(loaded.declaration, "agent-coding"), false);
  const noGrant = {
    ...declaration,
    capabilities: [{ bindingId: "question", capability: "transfer" as const }],
  };
  assert.equal(approvedTransferAgent(noGrant, "agent-assistant"), false);
  const noRoute = { ...declaration, routes: [] };
  assert.equal(approvedTransferAgent(noRoute, "agent-question"), false);
});
