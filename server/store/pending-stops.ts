import { createHash } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { BindingSchema } from "../../shared/state.ts";
import { atomicWrite, readJsonStrict } from "./files.ts";
import { ensureDir } from "./paths.ts";

const entrySchema = z.object({
  jobId: z.string().min(1).max(128), binding: BindingSchema,
  // Entries without a turn ID were written only after confirmation.
  turnId: z.string().min(1).optional(),
}).strict();
export type PendingStop = z.infer<typeof entrySchema>;
const directory = (root: string) => join(root, "pending-stops");
const name = (jobId: string) => createHash("sha256").update(jobId).digest("hex") + ".json";

export async function savePendingStop(root: string, entry: PendingStop): Promise<void> {
  const checked = entrySchema.parse(entry);
  await ensureDir(directory(root));
  await atomicWrite(join(directory(root), name(entry.jobId)), JSON.stringify(checked));
}

export async function clearPendingStop(root: string, jobId: string): Promise<void> {
  await rm(join(directory(root), name(jobId)), { force: true });
}

export async function loadPendingStops(root: string): Promise<PendingStop[]> {
  let names: string[];
  try { names = await readdir(directory(root)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const entries: PendingStop[] = [];
  for (const filename of names.filter(item => /^[a-f0-9]{64}\.json$/.test(item))) {
    const entry = await readJsonStrict(join(directory(root), filename), entrySchema);
    if (!entry || name(entry.jobId) !== filename) throw new Error("invalid pending stop journal");
    entries.push(entry);
  }
  return entries;
}
