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
  })
  .strict()
  .superRefine((state, ctx) => {
    unique(state.bindings, b => b.chatId, "bindings", ctx);
    unique(state.bindings, b => b.agentId, "bindings", ctx);
    unique(state.pairings, p => p.agentId, "pairings", ctx);
    unique(state.pairings, p => p.codeHash, "pairings", ctx);
    unique(state.pairLocks, l => l.chatId, "pairLocks", ctx);
  });

export type Binding = z.infer<typeof BindingSchema>;
export type Reply = z.infer<typeof ReplySchema>;
export type Job = z.infer<typeof JobSchema>;
export type Pairing = z.infer<typeof PairingSchema>;
export type PairLock = z.infer<typeof PairLockSchema>;
export type PluginState = z.infer<typeof PluginStateSchema>;

export function emptyState(): PluginState {
  return { version: 1, bindings: [], seen: [], jobs: [], pairings: [], pairLocks: [] };
}
