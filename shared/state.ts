import { z } from "zod";

const id = z.string().min(1).max(128);
const isoTime = z.string().min(1).max(40);
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

export const BindingSchema = z
  .object({
    chatId: id,
    ownerOpenId: id,
    agentId: id,
    boundAt: isoTime,
  })
  .strict();

export const ReplySchema = z
  .object({
    text: z.string().max(60000),
    state: z.enum(["pending", "sent", "failed"]),
    attempts: z.number().int().min(0).max(1000),
    cardsSent: z.number().int().min(0).max(100),
    nextAt: isoTime,
    code: z.string().max(64).nullable(),
    messageId: id.nullable(),
    // F3: what the reply text is. Drives the final status-card view.
    outcome: z.enum(["reply", "interrupted", "error"]).default("reply"),
  })
  .strict();

// F3: one status-card view. endedAt is set only for the final kinds (done, stopped, failed).
export const CardViewSchema = z
  .object({
    kind: z.enum(["queued", "thinking", "tool", "writing", "waiting", "done", "stopped", "failed"]),
    endedAt: isoTime.nullable(),
  })
  .strict();

// F3: best-effort status card for one job. shown is the view Feishu last accepted.
export const StatusCardSchema = z
  .object({
    messageId: id.nullable(),
    shown: CardViewSchema.nullable(),
    attempts: z.number().int().min(0).max(10),
    nextAt: isoTime,
    closed: z.boolean(),
    // F4: Feishu card entity id. Non-null means this card streams through cardkit for its whole life.
    cardId: id.nullable().default(null),
  })
  .strict();

export const JobSchema = z
  .object({
    id,
    chatId: id,
    agentId: id,
    text: z.string().max(12000),
    createdAt: isoTime,
    dispatch: z.enum(["pending", "sending", "sent", "failed"]),
    after: z.object({ epoch: z.string().max(128), seq: z.number().int().min(0) }).strict().nullable(),
    reply: ReplySchema.nullable(),
    card: StatusCardSchema.nullable().default(null),
  })
  .strict();

// F1: a pending pairing code for one agent. Only the SHA-256 of the canonical code is stored.
export const PairingSchema = z
  .object({
    agentId: id,
    codeHash: sha256Hex,
    createdAt: isoTime,
    expiresAt: isoTime,
  })
  .strict();

// F1: wrong-code attempts per chat. failures holds attempt times inside the current window.
export const PairLockSchema = z
  .object({
    chatId: id,
    failures: z.array(isoTime).max(5),
    lockedUntil: isoTime.nullable(),
  })
  .strict();

// F5: one approval card for one pending Paseo permission request.
export const ApprovalChoiceSchema = z
  .object({
    // "allow" | "deny" | "act:<actionId>" | "opt:<index>"
    id: z.string().min(1).max(64),
    label: z.string().min(1).max(100),
    // PermissionReply sent to Paseo when this choice is clicked.
    reply: z.record(z.string(), z.unknown()),
  })
  .strict();

export const ApprovalSchema = z
  .object({
    id,
    jobId: id,
    chatId: id,
    agentId: id,
    requestId: z.string().min(1).max(256),
    kind: z.enum(["tool", "plan", "question", "other"]),
    title: z.string().max(200),
    body: z.string().max(2000),
    // Empty means the request must be answered in Paseo.
    choices: z.array(ApprovalChoiceSchema).max(5),
    nonce: z.string().regex(/^[0-9a-f]{32}$/),
    state: z.enum(["sending", "open", "answering", "answered", "failed", "elsewhere", "dropped"]),
    chosen: z.string().max(64).nullable(),
    // "retry" means the last submit was rejected and the card shows a retry line.
    note: z.enum(["retry"]).nullable(),
    messageId: id.nullable(),
    attempts: z.number().int().min(0).max(10),
    nextAt: isoTime,
    createdAt: isoTime,
  })
  .strict();

function unique<T>(items: T[], key: (item: T) => string, path: string, ctx: z.RefinementCtx) {
  const keys = new Set<string>();
  for (const item of items) {
    const value = key(item);
    if (keys.has(value)) ctx.addIssue({ code: "custom", message: "duplicate " + path, path: [path] });
    keys.add(value);
  }
}

// Fields added after the first release use .default(...) so older v1 files still load.
// A change that older files cannot satisfy needs a new version literal and a migration.
export const PluginStateSchema = z
  .object({
    version: z.literal(1),
    bindings: z.array(BindingSchema).max(500),
    seen: z.array(id).max(1000),
    jobs: z.array(JobSchema).max(200),
    pairings: z.array(PairingSchema).max(50).default([]),
    pairLocks: z.array(PairLockSchema).max(500).default([]),
    approvals: z.array(ApprovalSchema).max(200).default([]),
  })
  .strict()
  .superRefine((state, ctx) => {
    unique(state.bindings, b => b.chatId, "bindings", ctx);
    unique(state.bindings, b => b.agentId, "bindings", ctx);
    unique(state.pairings, p => p.agentId, "pairings", ctx);
    unique(state.pairings, p => p.codeHash, "pairings", ctx);
    unique(state.pairLocks, l => l.chatId, "pairLocks", ctx);
    unique(state.approvals, a => a.id, "approvals", ctx);
  });

export type Binding = z.infer<typeof BindingSchema>;
export type Reply = z.infer<typeof ReplySchema>;
export type Job = z.infer<typeof JobSchema>;
export type CardView = z.infer<typeof CardViewSchema>;
export type StatusCard = z.infer<typeof StatusCardSchema>;
export type Pairing = z.infer<typeof PairingSchema>;
export type PairLock = z.infer<typeof PairLockSchema>;
export type ApprovalChoice = z.infer<typeof ApprovalChoiceSchema>;
export type Approval = z.infer<typeof ApprovalSchema>;
export type PluginState = z.infer<typeof PluginStateSchema>;

export function emptyState(): PluginState {
  return { version: 1, bindings: [], seen: [], jobs: [], pairings: [], pairLocks: [], approvals: [] };
}
