import { access } from "node:fs/promises";
import { join } from "node:path";
import { AppIdSchema, PluginStateSchema } from "../../shared/state.ts";
import { BotCatalogSchema, type BotCatalog } from "../../shared/bots.ts";
import { WriteChain } from "./chain.ts";
import { atomicWrite, readJsonStrict, StateWriteFence } from "./files.ts";
import { ensureDir } from "./paths.ts";

export function appDataRoot(root: string, appId: string): string {
  return join(root, "apps", AppIdSchema.parse(appId));
}
async function exists(path: string): Promise<boolean> {
  try { await access(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
export class BotCatalogStore {
  private readonly root: string;
  private readonly path: string;
  private readonly chain = new WriteChain();
  private readonly fence: StateWriteFence;
  private catalog: BotCatalog | null = null;
  constructor({ root }: { root: string }) {
    this.root = root;
    this.path = join(root, "bots.v2.json");
    this.fence = new StateWriteFence(this.path);
  }
  private async reload() {
    await this.fence.beforeLoad();
    const existing = await readJsonStrict(this.path, BotCatalogSchema);
    if (existing) { this.catalog = existing; return; }
    const statePath = join(this.root, "state.json");
    const hasState = await exists(statePath);
    const hasSecret = await exists(join(this.root, "secrets", "app.json"));
    if (hasState) await readJsonStrict(statePath, PluginStateSchema);
    const next: BotCatalog = { version: 2, legacy: hasState || hasSecret ? { layout: "root" } : null, apps: {} };
    if (next.legacy) {
      await ensureDir(this.root);
      await atomicWrite(this.path, JSON.stringify(next), this.fence);
    }
    this.fence.assertOpen();
    this.catalog = next;
  }
  load(): Promise<void> {
    return this.chain.run(async () => {
      try { await this.reload(); } catch (error) { this.catalog = null; throw error; }
    });
  }
  get(): BotCatalog {
    if (!this.catalog) throw new Error("Catalog has not been loaded");
    return structuredClone(this.catalog);
  }
  update(mutator: (draft: BotCatalog) => void): Promise<BotCatalog> {
    return this.chain.run(async () => {
      this.fence.assertOpen();
      if (!this.catalog) await this.reload();
      const draft = this.get();
      const result: unknown = mutator(draft);
      if (typeof (result as PromiseLike<unknown> | null)?.then === "function") {
        void Promise.resolve(result).catch(() => {});
        throw new Error("Catalog mutators must be synchronous");
      }
      const next = BotCatalogSchema.parse(draft);
      await ensureDir(this.root);
      await atomicWrite(this.path, JSON.stringify(next), this.fence);
      this.fence.assertOpen();
      this.catalog = next;
      return this.get();
    });
  }
  close(): Promise<void> { return this.fence.close(); }
  drain(): Promise<void> { return this.chain.drain(); }
}
