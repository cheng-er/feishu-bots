import { z } from "zod";
import { AppIdSchema } from "../../shared/state.ts";
import { WriteChain } from "./chain.ts";
import { atomicWrite, readJsonStrict, StateWriteFence, STORE_RENAME_DELAYS } from "./files.ts";
import { ensureDir } from "./paths.ts";
import { join } from "node:path";
import { locales } from "../../shared/settings.ts";
import { WizardSelectionSchema, WizardSnapshotSchema } from "../../shared/provision.ts";

const id = z.string().min(1).max(128);
const time = z.string().min(1).max(40);
export const BotSetupOperationSchema = z.object({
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
  // P023: name prefilled on the Feishu page, kept once the real name replaces `name`;
  // the auto-created folder was named after it. nameCheckedAt marks a successful read-back.
  presetName: z.string().min(1).max(200).optional(), nameCheckedAt: time.optional(),
}).strict();
export const BotOperationsSchema = z.object({
  version: z.literal(1), operations: z.record(id, BotSetupOperationSchema),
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
export type BotSetupOperation = z.infer<typeof BotSetupOperationSchema>;
export type BotOperations = z.infer<typeof BotOperationsSchema>;

export class BotOperationsStore {
  private readonly root: string;
  private readonly path: string;
  private readonly chain = new WriteChain();
  private readonly fence: StateWriteFence;
  private state: BotOperations | null = null;
  private rootEnsured = false;
  constructor({ root }: { root: string }) {
    this.root = root;
    this.path = join(root, "bot-operations.v1.json");
    this.fence = new StateWriteFence(this.path);
  }
  getRoot(): string { return this.root; }
  private async reload(): Promise<void> {
    await this.fence.beforeLoad();
    this.state = await readJsonStrict(this.path, BotOperationsSchema) ?? { version: 1, operations: {} };
  }
  load(): Promise<void> {
    return this.chain.run(async () => {
      try { await this.reload(); } catch (error) { this.state = null; throw error; }
    });
  }
  get(): BotOperations {
    if (!this.state) throw new Error("Bot operations have not been loaded");
    return structuredClone(this.state);
  }
  update(mutator: (draft: BotOperations) => void, beforePublish?: () => void): Promise<BotOperations> {
    return this.chain.run(async () => {
      this.fence.assertOpen();
      if (!this.state) await this.reload();
      const draft = this.get();
      const result: unknown = mutator(draft);
      if (typeof (result as PromiseLike<unknown> | null)?.then === "function") {
        void Promise.resolve(result).catch(() => {});
        throw new Error("Bot operation mutators must be synchronous");
      }
      const next = BotOperationsSchema.parse(draft);
      if (!this.rootEnsured) {
        await ensureDir(this.root);
        this.rootEnsured = true;
      }
      try {
        await atomicWrite(this.path, JSON.stringify(next), this.fence, beforePublish, { renameDelays: STORE_RENAME_DELAYS });
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") this.rootEnsured = false;
        throw error;
      }
      this.fence.assertOpen();
      this.state = next;
      return this.get();
    });
  }
  close(): Promise<void> { return this.fence.close(); }
  drain(): Promise<void> { return this.chain.drain(); }
}
