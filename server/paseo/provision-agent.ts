import { createHash } from "node:crypto";
import { z } from "zod";

const jsonRecord = z.record(z.string(), z.json());
const profileSchema = z.object({
  id: z.string().optional(), name: z.string().optional(), icon: z.string().optional(), color: z.string().optional(), notes: z.string().optional(),
  provider: z.string().min(1).refine(value => !value.includes("/")), model: z.string().min(1).optional(),
  modeId: z.string().min(1).optional(), thinkingOptionId: z.string().min(1).optional(),
  options: jsonRecord.optional(), featureValues: jsonRecord.optional(),
}).strict();
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
export function profileFingerprint(input: unknown): string {
  return createHash("sha256").update(canonical(profileSchema.parse(input))).digest("hex");
}
export function mapProfile(input: unknown) {
  const p = profileSchema.parse(input);
  const options = p.options || p.featureValues ? { ...p.featureValues, ...p.options } : undefined;
  return { provider: p.model ? `${p.provider}/${p.model}` : p.provider,
    ...(p.modeId ? { modeId: p.modeId } : {}), ...(p.thinkingOptionId ? { thinkingOptionId: p.thinkingOptionId } : {}),
    ...(options ? { options } : {}) };
}
