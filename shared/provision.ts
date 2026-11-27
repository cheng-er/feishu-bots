import { z } from "zod";

// The file contains server-owned paths. Card submissions contain only directory keys.
export const AUTO_DIRECTORY_KEY = "__auto__";
const absolutePath = z.string().min(1).refine((value) =>
  !value.includes("\0") && (value.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value)),
  "Expected an absolute path");
const directory = z.object({
  key: z.string().trim().min(1).max(128).refine((value) => value !== AUTO_DIRECTORY_KEY, "Reserved key"),
  name: z.string().min(1).max(128),
  path: absolutePath,
}).strict();
export const BotDirsConfigSchema = z.object({
  version: z.literal(1),
  directories: z.array(directory),
  autoCreateRoot: absolutePath.optional(),
}).strict().superRefine((config, ctx) => {
  const keys = new Set<string>();
  for (const [index, entry] of config.directories.entries()) {
    if (keys.has(entry.key)) ctx.addIssue({ code: "custom", message: "Duplicate directory key", path: ["directories", index, "key"] });
    keys.add(entry.key);
  }
});
export type BotDirsConfig = z.infer<typeof BotDirsConfigSchema>;
export function parseBotDirsConfig(text: string): BotDirsConfig {
  return BotDirsConfigSchema.parse(JSON.parse(text));
}
export const BOT_DIRS_FILENAME = "bot-dirs.v1.json";
export interface BotDirsReader { readText(filename: string): Promise<string> }
export async function readBotDirsConfig(reader: BotDirsReader): Promise<BotDirsConfig> {
  return parseBotDirsConfig(await reader.readText(BOT_DIRS_FILENAME));
}

// B6: Snapshot only presentation and validation data returned by Paseo.
const wizardOption = z.object({ id: z.string().min(1).max(256), label: z.string().min(1).max(200) }).passthrough();
const wizardModel = wizardOption.extend({ isDefault: z.boolean().nullable().optional(), thinkingOptions: z.array(wizardOption).default([]), defaultThinkingOptionId: z.string().nullable().optional() }).passthrough();
const wizardProvider = z.object({ provider: z.string().min(1).max(128), label: z.string().min(1).max(200), enabled: z.boolean(), status: z.string(), modes: z.array(wizardOption).default([]), models: z.array(wizardModel).default([]) }).passthrough();
export const WizardSelectionSchema = z.object({ role: z.string().trim().min(1).max(200).refine(v => !/[\u0000-\u001f\u007f]/.test(v)), directoryKey: z.string().min(1), provider: z.string().min(1), model: z.string().min(1), thinkingOptionId: z.string().min(1).optional(), modeId: z.string().min(1).optional() }).strict();
export type WizardSelection = z.infer<typeof WizardSelectionSchema>;
export const WizardSnapshotSchema = z.object({
  providers: z.array(z.object({
    id: z.string(), label: z.string(), modes: z.array(z.object({id:z.string(),label:z.string()})),
    models: z.array(z.object({id:z.string(),label:z.string(),isDefault:z.boolean(),
      thinkingOptions:z.array(z.object({id:z.string(),label:z.string()})),defaultThinkingOptionId:z.string().nullable()})),
  })),
  directories: BotDirsConfigSchema,
});
export type WizardSnapshot = ReturnType<typeof createWizardSnapshot>;
export function createWizardSnapshot(input: unknown, dirs: unknown) {
  const parsed = z.array(wizardProvider).parse(input);
  const unique = (items: {id:string}[]) => { if (new Set(items.map(x=>x.id)).size !== items.length) throw new Error("Duplicate option identity"); };
  const providers = parsed.filter(p=>p.enabled && (p.status === "available" || p.status === "ready")).map(p=>({
    id:p.provider, label:p.label,
    modes:p.modes.map(m=>({id:m.id,label:m.label})),
    models:p.models.map(m=>({id:m.id,label:m.label,isDefault:m.isDefault === true,
      thinkingOptions:m.thinkingOptions.map(t=>({id:t.id,label:t.label})),defaultThinkingOptionId:m.defaultThinkingOptionId ?? null})),
  }));
  unique(providers); for (const p of providers) { unique(p.modes); unique(p.models); for (const m of p.models) unique(m.thinkingOptions); }
  return { providers, directories: BotDirsConfigSchema.parse(dirs) };
}
export const OPEN_MODE: Record<string, string> = {
  codex: "full-access",
  claude: "bypassPermissions",
  antigravity: "full-access",
  opencode: "build",
};

export function encodeProviderModel(provider: string, model: string): string {
  return JSON.stringify([provider, model]);
}

export function decodeProviderModel(raw: unknown): { provider: string; model: string } | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [provider, model] = parsed;
    if (typeof provider !== "string" || !provider || typeof model !== "string" || !model) return null;
    return { provider, model };
  } catch {
    return null;
  }
}

export function isPreferredRecommendedModel(providerId: string, model: { id: string; label: string }): boolean {
  return providerId === "antigravity" &&
    (model.id === "gemini-4-hydrogen" || /gemini[\s_-]*4[\s_-]*hydrogen/i.test(model.label));
}

export function recommendedProviderModel(snapshot: WizardSnapshot): { provider: string; model: string } | null {
  for (const provider of snapshot.providers) {
    const preferred = provider.models.find(model => isPreferredRecommendedModel(provider.id, model));
    if (preferred) return { provider: provider.id, model: preferred.id };
  }
  const antigravity = snapshot.providers.find(p => p.id === "antigravity" && p.models.length > 0);
  if (antigravity) {
    const model = antigravity.models.find(m => m.isDefault) ?? antigravity.models[0];
    return { provider: antigravity.id, model: model.id };
  }
  for (const provider of snapshot.providers) {
    const def = provider.models.find(m => m.isDefault);
    if (def) return { provider: provider.id, model: def.id };
  }
  const first = snapshot.providers.find(p => p.models.length > 0);
  return first ? { provider: first.id, model: first.models[0].id } : null;
}

export function recommendedThinkingOptionId(
  model: WizardSnapshot["providers"][number]["models"][number],
): string | undefined {
  if (model.thinkingOptions.some(t => t.id === "high")) return "high";
  return model.defaultThinkingOptionId ?? undefined;
}

export function recommendedModeId(provider: WizardSnapshot["providers"][number]): string | undefined {
  const candidate = OPEN_MODE[provider.id];
  return candidate && provider.modes.some(m => m.id === candidate) ? candidate : undefined;
}

export function validateWizardSelection(value: unknown, snapshot: WizardSnapshot) {
  const parsed = WizardSelectionSchema.safeParse(value);
  if (!parsed.success) return { ok:false as const };
  const data=parsed.data, provider=snapshot.providers.find(p=>p.id===data.provider), model=provider?.models.find(m=>m.id===data.model);
  if (!provider || !model || (provider.modes.length ? !provider.modes.some(m=>m.id===data.modeId) : data.modeId !== undefined) ||
      (model.thinkingOptions.length ? !model.thinkingOptions.some(t=>t.id===data.thinkingOptionId) : data.thinkingOptionId !== undefined)) return {ok:false as const};
  const dir=snapshot.directories.directories.find(d=>d.key===data.directoryKey);
  if (data.directoryKey===AUTO_DIRECTORY_KEY && snapshot.directories.autoCreateRoot) return {ok:true as const,value:{...data,directory:{kind:"auto" as const,root:snapshot.directories.autoCreateRoot}}};
  return dir ? {ok:true as const,value:{...data,directory:{kind:"preset" as const,key:dir.key,path:dir.path}}} : {ok:false as const};
}
