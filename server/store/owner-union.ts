import { join } from "node:path";
import { OwnerUnionSchema, type OwnerUnionRecord, type PluginState } from "../../shared/state.ts";
import { WriteChain } from "./chain.ts";
import { atomicWrite, readJsonStrict, StateWriteFence } from "./files.ts";
import { ensureDir } from "./paths.ts";
import type { StateStore } from "./state-store.ts";

export const OWNER_UNION_FILE = "owner-union.v1.json";

export function matchOwnerUnion(
  record: OwnerUnionRecord | null,
  identity: PluginState["verifiedFeishuIdentity"],
): string | null {
  if (!record || !identity) return null;
  if (
    record.appId === identity.appId &&
    record.openId === identity.openId &&
    record.verifiedAt === identity.verifiedAt
  ) {
    return record.unionId;
  }
  return null;
}

export class OwnerUnionStore {
  private readonly root: string;
  private readonly path: string;
  private readonly chain = new WriteChain();
  private readonly fence: StateWriteFence;
  private state: OwnerUnionRecord | null = null;
  private loaded = false;

  constructor({ root }: { root: string }) {
    this.root = root;
    this.path = join(root, OWNER_UNION_FILE);
    this.fence = new StateWriteFence(this.path);
  }

  private async reload(): Promise<void> {
    await this.fence.beforeLoad();
    this.state = await readJsonStrict(this.path, OwnerUnionSchema);
    this.loaded = true;
  }

  load(): Promise<void> {
    return this.chain.run(async () => {
      try {
        await this.reload();
      } catch (error) {
        this.state = null;
        this.loaded = false;
        throw error;
      }
    });
  }

  match(identity: PluginState["verifiedFeishuIdentity"]): string | null {
    if (!this.loaded) return null;
    return matchOwnerUnion(this.state, identity);
  }

  write(record: OwnerUnionRecord, beforePublish?: () => void): Promise<OwnerUnionRecord> {
    return this.chain.run(async () => {
      this.fence.assertOpen();
      if (!this.loaded) await this.reload();
      const next = OwnerUnionSchema.parse(record);
      beforePublish?.();
      await ensureDir(this.root);
      await atomicWrite(this.path, JSON.stringify(next), this.fence, beforePublish);
      this.fence.assertOpen();
      this.state = next;
      return structuredClone(next);
    });
  }

  close(): Promise<void> {
    return this.fence.close();
  }

  drain(): Promise<void> {
    return this.chain.drain();
  }
}

/**
 * Migrates any legacy `verifiedFeishuIdentity.unionId` out of root `state.json`
 * into `owner-union.v1.json`. Always persists `owner-union.v1.json` BEFORE
 * deleting `unionId` from root `state.json` so a crash mid-way cannot lose it.
 */
export async function migrateLegacyOwnerUnion(
  stateStore: StateStore,
  ownerUnion: OwnerUnionStore,
  guard?: () => void,
): Promise<void> {
  await ownerUnion.load();
  const identity = stateStore.get().verifiedFeishuIdentity;
  if (!identity?.unionId) return;
  const record: OwnerUnionRecord = {
    appId: identity.appId,
    openId: identity.openId,
    verifiedAt: identity.verifiedAt,
    unionId: identity.unionId,
  };
  await ownerUnion.write(record, guard);
  await stateStore.update(draft => {
    guard?.();
    const current = draft.verifiedFeishuIdentity;
    if (
      current?.appId === record.appId &&
      current.openId === record.openId &&
      current.verifiedAt === record.verifiedAt &&
      current.unionId !== undefined
    ) {
      delete current.unionId;
    }
  }, guard);
}
