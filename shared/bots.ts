import { z } from "zod";
import { AppIdSchema } from "./state.ts";

const id = z.string().min(1).max(128);
export const RoleTargetSchema = z.object({
  agentId: id, cwd: z.string().min(1),
  ownerOpenId: id, boundAt: z.string().min(1).max(40),
}).strict();
export const RoleBotSchema = z.object({
  appId: AppIdSchema, name: z.string().min(1), description: z.string(),
  origin: z.enum(["register", "import"]),
  importHandoff: z.literal(true).optional(),
  managementRevision: z.string().regex(/^[a-f0-9]{48}$/).optional(),
  managedBy: z.object({ appId: AppIdSchema, openId: id }).strict(),
  enabled: z.boolean(), target: RoleTargetSchema.nullable(),
}).strict();
export const BotCatalogSchema = z.object({
  version: z.literal(2), legacy: z.object({ layout: z.literal("root") }).strict().nullable(),
  apps: z.record(AppIdSchema, RoleBotSchema),
}).strict().superRefine((catalog, ctx) => {
  const ids = new Set<string>();
  for (const [key, bot] of Object.entries(catalog.apps)) {
    const normalized = key.toLowerCase();
    if (key !== bot.appId || ids.has(normalized)) {
      ctx.addIssue({ code: "custom", message: "Conflicting application ID", path: ["apps", key] });
    }
    ids.add(normalized);
  }
});
export type BotCatalog = z.infer<typeof BotCatalogSchema>;
