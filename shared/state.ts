import { z } from "zod";

const id = z.string().min(1).max(128);
const isoTime = z.string().min(1).max(40);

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

export const PluginStateSchema = z
  .object({
    version: z.literal(1),
    bindings: z.array(BindingSchema).max(500),
    seen: z.array(id).max(1000),
    jobs: z.array(JobSchema).max(200),
  })
  .strict()
  .superRefine((state, ctx) => {
    const chats = new Set<string>();
    for (const binding of state.bindings) {
      if (chats.has(binding.chatId)) {
        ctx.addIssue({ code: "custom", message: "duplicate chatId binding", path: ["bindings"] });
      }
      chats.add(binding.chatId);
    }
  });

export type Binding = z.infer<typeof BindingSchema>;
export type Reply = z.infer<typeof ReplySchema>;
export type Job = z.infer<typeof JobSchema>;
export type PluginState = z.infer<typeof PluginStateSchema>;

export function emptyState(): PluginState {
  return { version: 1, bindings: [], seen: [], jobs: [] };
}
