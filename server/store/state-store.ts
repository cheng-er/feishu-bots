import { join } from "node:path";
import { emptyState, PluginStateSchema, type PluginState } from "../../shared/state.ts";
import { WriteChain } from "./chain.ts";
import { atomicWrite, readJsonStrict } from "./files.ts";
import { ensureDir } from "./paths.ts";

export class StateStore {
  private readonly chain = new WriteChain();
  private readonly root: string;
  private readonly path: string;
  private state: PluginState | null = null;

  constructor({ root }: { root: string }) {
    this.root = root;
    this.path = join(root, "state.json");
  }

  private async reload(): Promise<void> {
    this.state = await readJsonStrict(this.path, PluginStateSchema) ?? emptyState();
  }

  load(): Promise<void> {
    return this.chain.run(async () => {
      try {
        await this.reload();
      } catch (error) {
        // Force a fresh read before permitting any subsequent write.
        this.state = null;
        throw error;
      }
    });
  }

  get(): PluginState {
    if (!this.state) throw new Error("State has not been loaded");
    return structuredClone(this.state);
  }

  update(mutator: (draft: PluginState) => void): Promise<PluginState> {
    return this.chain.run(async () => {
      if (!this.state) await this.reload();
      const draft = this.get();
      const result: unknown = mutator(draft);
      if (typeof (result as PromiseLike<unknown> | null)?.then === "function") {
        // Observe a later rejection while reporting the invalid mutator to the caller now.
        void Promise.resolve(result).catch(() => {});
        throw new Error("State mutators must be synchronous");
      }
      const next = PluginStateSchema.parse(draft);
      await ensureDir(this.root);
      await atomicWrite(this.path, JSON.stringify(next));
      this.state = next;
      return this.get();
    });
  }

  drain(): Promise<void> {
    return this.chain.drain();
  }
}
