import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { atomicWrite, readJsonStrict, StateWriteFence, STORE_RENAME_DELAYS } from "./files.ts";
import { ensureDir } from "./paths.ts";
import { WriteChain } from "./chain.ts";

const credentials = z.object({ appId: z.string().min(1), appSecret: z.string().min(1) }).strict();
export type Credentials = z.infer<typeof credentials>;

export function parseAppCredentials(value: unknown): Credentials {
  const parsed = credentials.safeParse(value);
  if (!parsed.success) throw new Error("Invalid app credentials");
  return parsed.data;
}

export function readAppSecret(root: string): Promise<Credentials | null> {
  return readJsonStrict(join(root, "secrets", "app.json"), credentials);
}

export async function writeAppSecret(root: string, value: Credentials): Promise<void> {
  const parsed = parseAppCredentials(value);
  const folder = join(root, "secrets");
  await ensureDir(folder);
  await atomicWrite(join(folder, "app.json"), JSON.stringify(parsed));
}

export function secretHint(value: Credentials | null) {
  return value && value.appSecret.length >= 8 ? value.appSecret.slice(-4) : null;
}

export async function deleteAppSecret(root: string) {
  try {
    await unlink(join(root, "secrets", "app.json"));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

// One instance per application, closed when its runtime is retired.
export class SecretStore {
  private readonly fence: StateWriteFence;
  private readonly chain = new WriteChain();
  private readonly root: string;
  constructor(root: string) {
    this.root = root;
    this.fence = new StateWriteFence(join(root, "secrets", "app.json"));
  }
  read(): Promise<Credentials | null> {
    return this.chain.run(async () => {
      await this.fence.beforeLoad();
      return readAppSecret(this.root);
    });
  }
  write(value: Credentials, beforePublish?: () => void): Promise<void> {
    return this.chain.run(async () => {
      this.fence.assertOpen();
      const parsed = parseAppCredentials(value);
      const folder = join(this.root, "secrets");
      await ensureDir(folder);
      await atomicWrite(join(folder, "app.json"), JSON.stringify(parsed), this.fence, beforePublish, { renameDelays: STORE_RENAME_DELAYS });
      this.fence.assertOpen();
    });
  }
  delete(): Promise<boolean> {
    return this.chain.run(() => {
      this.fence.assertOpen();
      return deleteAppSecret(this.root);
    });
  }
  close(): Promise<void> { return this.fence.close(); }
  drain(): Promise<void> { return this.chain.drain(); }
}
