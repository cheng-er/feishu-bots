import { rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { atomicWrite, readJsonStrict } from "./files.ts";
import { ensureDir } from "./paths.ts";

const markerName = "group-status-revocation.json";
const markerSchema = z.literal(true);

export async function hasPendingStatusRevocation(root: string): Promise<boolean> {
  return (await readJsonStrict(join(root, "secrets", markerName), markerSchema)) ?? false;
}

export async function markPendingStatusRevocation(root: string): Promise<void> {
  const directory = join(root, "secrets");
  await ensureDir(directory);
  await atomicWrite(join(directory, markerName), "true");
}

export function clearPendingStatusRevocation(root: string): Promise<void> {
  return rm(join(root, "secrets", markerName), { force: true });
}
