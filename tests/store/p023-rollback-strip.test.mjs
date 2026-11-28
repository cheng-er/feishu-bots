// P023 返工 1（Major-1）：退回 3902412 之前，用 scripts/rollback-p023-strip.mjs 删掉 P023 新增的两个字段。
// 3902412 的 schema 带 .strict()，不认识 presetName、nameCheckedAt，读到就判存储损坏，所有子机器人都起不来。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { z } from "zod";

import { AppIdSchema } from "../../shared/state.ts";
import { locales } from "../../shared/settings.ts";
import { WizardSelectionSchema, WizardSnapshotSchema } from "../../shared/provision.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";

const script = fileURLToPath(new URL("../../scripts/rollback-p023-strip.mjs", import.meta.url));

// ---- 3902412:feishu-bots/server/store/bot-operations.ts 原样复制，作为对照（不要跟着新版改） ----
const id = z.string().min(1).max(128);
const time = z.string().min(1).max(40);
const BotSetupOperationSchema3902412 = z.object({
  id, managerAppId: AppIdSchema, managerOwnerOpenId: id, managerVerifiedAt: time.optional(), formMessageId: id, formChatId: id.optional(),
  confirmationMessageId: id.optional(),
  phase: z.enum(["starting", "awaiting_confirmation", "needs_reconciliation", "saving_credentials",
    "verifying_owner", "creating_agent", "connecting", "sending_welcome", "updating_confirmation",
    "complete", "cancelled", "expired"]),
  name: z.string().min(1).max(200), description: z.string().max(4000),
  provider: id, model: z.string().min(1).max(256), thinkingOptionId: id.optional(), modeId: id.optional(),
  directoryFingerprint: z.string().min(1).max(512).optional(), directoryKey: id.optional(), cwd: z.string().min(1).max(4096),
  expiresAt: time.optional(), appId: AppIdSchema.optional(), creatorOpenId: id.optional(), creatorUnionId: id.optional(),
  confirmationClosedReason: z.enum(["cancelled", "expired"]).optional(), plannedAgentId: id.optional(),
  agentOwnerOpenId: id.optional(), agentIdempotencyKey: id.optional(),
  welcomeUuid: id.optional(), welcomeMessageId: id.optional(), welcomeChatId: id.optional(),
  welcomeStartedAt: time.optional(), welcomeNextAt: time.optional(), welcomeLocale: z.enum(locales).optional(),
  confirmationNextAt: z.number().nonnegative().optional(), welcomeFailureReported: z.boolean().optional(),
  confirmationWithdrawn: z.object({ messageId: id, reason: z.enum(["cancelled", "expired"]) }).strict().optional(),
  errorCode: z.string().min(1).max(128).optional(),
}).strict();
const BotOperationsSchema3902412 = z.object({
  version: z.literal(1), operations: z.record(id, BotSetupOperationSchema3902412),
  wizardForms: z.record(id, z.object({
    appId: AppIdSchema, owner: id, verifiedAt: time, messageId: id, chatId: id,
    snapshot: WizardSnapshotSchema, expiresAt: z.number(), operationId: id,
    step: z.union([z.literal(1),z.literal(2),z.literal(3),z.literal(4)]),
    revision: z.number().int().nonnegative(), draft: WizardSelectionSchema.partial(), pending: z.boolean(), closed: z.boolean().optional(), withdrawn: z.boolean().optional(),
  }).strict()).optional(),
  wizardPrompts: z.record(id, z.object({
    appId: AppIdSchema,
    owner: id,
    verifiedAt: time,
    messageId: id,
    chatId: id,
    expiresAt: z.number(),
    targetKind: z.enum(["form", "operation"]),
    targetId: id,
    closed: z.boolean().optional(),
  }).strict()).optional(),
}).strict().superRefine((state, ctx) => {
  for (const [key, operation] of Object.entries(state.operations)) {
    if (key !== operation.id) ctx.addIssue({ code: "custom", message: "Operation ID does not match key", path: ["operations", key] });
  }
});
// ---- 对照结束 ----

const base = { managerAppId: "cli_0000000000000700", managerOwnerOpenId: "owner", formMessageId: "form",
  description: "", provider: "codex", model: "m", cwd: "/work", appId: "cli_0000000000000701" };
const run = dir => spawnSync(process.execPath, [script, dir], { encoding: "utf8", timeout: 30_000 });

async function dataDir(t, operations) {
  const root = await mkdtemp(join(tmpdir(), "p023-strip-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  if (operations) {
    const store = new BotOperationsStore({ root });
    await store.load();
    await store.update(state => { Object.assign(state.operations, operations); });
    await store.close();
  }
  return root;
}
const file = root => join(root, "bot-operations.v1.json");

test("P023-R1 after stripping, a file written by P023 is readable by the 3902412 schema", async t => {
  const root = await dataDir(t, {
    renamed: { ...base, id: "renamed", phase: "complete", name: "飞书名", presetName: "AI 助手", nameCheckedAt: "2026-11-28T10:00:00.000Z" },
    checked: { ...base, id: "checked", phase: "complete", name: "研发助手", nameCheckedAt: "2026-11-28T10:00:00.000Z" },
    untouched: { ...base, id: "untouched", phase: "connecting", name: "Old" },
  });
  const before = await readFile(file(root), "utf8");
  assert.equal(BotOperationsSchema3902412.safeParse(JSON.parse(before)).success, false, "3902412 rejects the P023 fields");

  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
  const after = JSON.parse(await readFile(file(root), "utf8"));
  const parsed = BotOperationsSchema3902412.safeParse(after);
  assert.ok(parsed.success, JSON.stringify(parsed.error?.issues));
  assert.equal(after.operations.renamed.name, "飞书名", "the real name stays");
  assert.equal(after.operations.renamed.presetName, undefined);
  assert.equal(after.operations.checked.nameCheckedAt, undefined);
  assert.deepEqual(after.operations.untouched, JSON.parse(before).operations.untouched);

  const backups = (await readdir(root)).filter(name => name.startsWith("bot-operations.v1.json.") && name.includes("p023-backup"));
  assert.equal(backups.length, 1, "one backup of the original");
  assert.equal(await readFile(join(root, backups[0]), "utf8"), before);
  assert.deepEqual((await readdir(root)).filter(name => name.includes(".tmp")), [], "no temp file left behind");

  const again = run(root);
  assert.equal(again.status, 0, again.stderr);
  assert.equal((await readdir(root)).filter(name => name.includes("p023-backup")).length, 1, "second run is a no-op");
});

test("P023-R2 a missing file or a file without the fields is left alone", async t => {
  const empty = await dataDir(t);
  const missing = run(empty);
  assert.equal(missing.status, 0, missing.stderr);
  assert.deepEqual(await readdir(empty), []);

  const root = await dataDir(t, { old: { ...base, id: "old", phase: "complete", name: "Old" } });
  const before = await readFile(file(root), "utf8");
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(file(root), "utf8"), before);
  assert.deepEqual((await readdir(root)).filter(name => name.includes("p023-backup")), []);
});

test("P023-R3 an unreadable file is not touched and the script fails", async t => {
  const root = await dataDir(t);
  await writeFile(file(root), "{not json");
  const result = run(root);
  assert.notEqual(result.status, 0);
  assert.equal(await readFile(file(root), "utf8"), "{not json");
  assert.deepEqual((await readdir(root)).sort(), ["bot-operations.v1.json"]);
  const noArg = spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 30_000 });
  assert.notEqual(noArg.status, 0, "usage error without a directory");
});
