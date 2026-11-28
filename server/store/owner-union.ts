import { rename } from "node:fs/promises";
import { join } from "node:path";
import { OwnerUnionSchema, type OwnerUnionRecord, type PluginState } from "../../shared/state.ts";
import { UserFacingError } from "../core/errors.ts";
import type { NormalizedMessage } from "../core/types.ts";
import { logDiagnostic } from "../diag/log.ts";
import { WriteChain } from "./chain.ts";
import { atomicWrite, readJsonStrict, StateWriteFence, STORE_RENAME_DELAYS } from "./files.ts";
import { ensureDir } from "./paths.ts";
import { CorruptSidecarTracker } from "./sidecar-backup.ts";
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
  private readonly corrupt: CorruptSidecarTracker;
  private state: OwnerUnionRecord | null = null;
  private loaded = false;

  constructor({ root }: { root: string }) {
    this.root = root;
    this.path = join(root, OWNER_UNION_FILE);
    this.fence = new StateWriteFence(this.path);
    this.corrupt = new CorruptSidecarTracker(this.path, "ownerUnion", rename);
  }

  private async reload(): Promise<void> {
    await this.fence.beforeLoad();
    try {
      this.state = await readJsonStrict(this.path, OwnerUnionSchema);
      this.corrupt.clear();
    } catch (error) {
      await this.corrupt.handleCorruptLoad(error);
      this.state = null;
    }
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

  attach(
    identity: PluginState["verifiedFeishuIdentity"],
    expectedAppId?: string | null,
  ): PluginState["verifiedFeishuIdentity"] {
    if (!identity || identity.appId !== expectedAppId) return null;
    const unionId = this.match(identity);
    return unionId ? { ...identity, unionId } : identity;
  }

  write(record: OwnerUnionRecord, beforePublish?: () => void): Promise<OwnerUnionRecord> {
    return this.chain.run(async () => {
      this.fence.assertOpen();
      const wasLoaded = this.loaded;
      if (!this.loaded) await this.reload();
      const next = OwnerUnionSchema.parse(record);
      beforePublish?.();
      await this.corrupt.ensureBackedUpBeforeOverwrite(wasLoaded);
      await ensureDir(this.root);
      await atomicWrite(this.path, JSON.stringify(next), this.fence, beforePublish, { renameDelays: STORE_RENAME_DELAYS });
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

export function captureOwnerUnionCandidate(
  ownerUnion: OwnerUnionStore,
  appId: string,
  message: Pick<NormalizedMessage, "chatType" | "senderType" | "senderOpenId" | "senderUnionId">,
  owner: PluginState["verifiedFeishuIdentity"],
): OwnerUnionRecord | undefined {
  if (
    owner?.appId === appId &&
    owner.openId === message.senderOpenId &&
    message.chatType === "p2p" &&
    message.senderType === "user" &&
    message.senderUnionId &&
    ownerUnion.match(owner) === null
  ) {
    return {
      appId: owner.appId,
      openId: owner.openId,
      verifiedAt: owner.verifiedAt,
      unionId: message.senderUnionId,
    };
  }
  return undefined;
}

export async function persistOwnerUnion(
  stateStore: StateStore,
  ownerUnion: OwnerUnionStore,
  candidate: OwnerUnionRecord | undefined,
  isCurrent: () => boolean,
): Promise<void> {
  if (!candidate) return;
  const guard = () => {
    if (!isCurrent()) throw new UserFacingError("STOPPED");
    const current = stateStore.get().verifiedFeishuIdentity;
    if (
      !current ||
      current.appId !== candidate.appId ||
      current.openId !== candidate.openId ||
      current.verifiedAt !== candidate.verifiedAt
    ) {
      throw new UserFacingError("STOPPED");
    }
  };
  guard();
  try {
    await ownerUnion.write(candidate, guard);
  } catch (error) {
    if (error instanceof UserFacingError && error.code === "STOPPED") throw error;
    logDiagnostic("INTERNAL", { operation: "ownerUnion.write" });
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
  try {
    await ownerUnion.write(record, guard);
  } catch (error) {
    if (error instanceof UserFacingError && error.code === "STOPPED") throw error;
    logDiagnostic("INTERNAL", { operation: "ownerUnion.migrate" });
    return;
  }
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
