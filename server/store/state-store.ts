import { join } from "node:path";
import { emptyState, PluginStateSchema, type PluginState } from "../../shared/state.ts";
import { WriteChain } from "./chain.ts";
import { atomicWrite, readJsonStrict, StateWriteFence, STORE_RENAME_DELAYS } from "./files.ts";
import { ensureDir } from "./paths.ts";

type StateMutation = (draft: PluginState) => void;
type StateWriter = (mutator: StateMutation) => Promise<PluginState>;

export class StateStore {
  private coordinate?: (mutator: StateMutation, write: StateWriter) => Promise<PluginState>;
  private fence: StateWriteFence;
  private readonly chain = new WriteChain();
  private readonly root: string;
  private readonly path: string;
  private state: PluginState | null = null;

  constructor({ root }: { root: string }) {
    this.root = root;
    this.path = join(root, "state.json");
    this.fence = new StateWriteFence(this.path);
  }

  private async reload(): Promise<void> {
    await this.fence.beforeLoad();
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

  coordinateUpdates(coordinate: NonNullable<StateStore["coordinate"]>) {
    this.coordinate = coordinate;
  }

  update(mutator: StateMutation, beforePublish?: () => void): Promise<PluginState> {
    return this.coordinate ? this.coordinate(mutator, draft => this.write(draft, beforePublish)) : this.write(mutator, beforePublish);
  }

  private write(mutator: StateMutation, beforePublish?: () => void): Promise<PluginState> {
    return this.chain.run(async () => {
      this.fence.assertOpen();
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
      await atomicWrite(this.path, JSON.stringify(next), this.fence, beforePublish, { renameDelays: STORE_RENAME_DELAYS });
      this.fence.assertOpen();
      this.state = next;
      return this.get();
    });
  }

  close(): Promise<void> {
    return this.fence.close();
  }

  reopen(): void {
    this.fence = new StateWriteFence(this.path);
    this.state = null;
  }

  drain(): Promise<void> {
    return this.chain.drain();
  }
}
