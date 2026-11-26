import { AppIdSchema, type GroupCreation, type PluginState } from "../../shared/state.ts";
import { UserFacingError } from "../core/errors.ts";
import { syncIdentityApp } from "../core/feishu-identity.ts";
import { isGroupCreationInFlight, markGroupCreationForReview } from "../core/group-create.ts";
import { StateStore } from "../store/state-store.ts";

/** Normalizes a configured App ID to the schema-valid F6 scope key or null. */
export function normalizeF6AppId(appId: string | null): string | null {
  return appId !== null && AppIdSchema.safeParse(appId).success ? appId : null;
}

/** True once any F6 field has been persisted so legacy empty state files stay untouched. */
export function hasF6Data(state: PluginState): boolean {
  return state.f6AppId !== null
    || state.verifiedFeishuIdentity !== null
    || state.feishuIdentityChallenge !== null
    || state.groupCreations.length > 0;
}

/** Applies an App ID switch or credential clear to F6 identity, challenge, and active ops. */
export function applyAppSwitchState(
  state: PluginState,
  targetAppId: string | null,
  now: string,
): { state: PluginState; changed: boolean } {
  if (!hasF6Data(state)) return { state, changed: false };
  let next = state;
  let changed = false;

  if (next.f6AppId !== targetAppId) {
    next = syncIdentityApp(next, targetAppId);
    changed = true;
  }

  for (const op of next.groupCreations) {
    if (!isGroupCreationInFlight(op) || op.appId === targetAppId) continue;
    if (op.state === "needs_reconciliation" && op.code === "F6_APP_CHANGED") continue;
    const review = markGroupCreationForReview(next, { operationId: op.id, revision: op.revision }, "F6_APP_CHANGED", now);
    if (review.kind === "updated") {
      next = review.state;
      changed = true;
    }
  }

  return { state: next, changed };
}

/** Recovers persisted F6 operations on runtime startup and returns any resumable member check. */
export function applyStartupRecoveryState(
  state: PluginState,
  targetAppId: string | null,
  now: string,
): { state: PluginState; changed: boolean; resumeOp: GroupCreation | null } {
  const switched = applyAppSwitchState(state, targetAppId, now);
  let next = switched.state;
  let changed = switched.changed;
  let resumeOp: GroupCreation | null = null;

  if (targetAppId === null) {
    return { state: next, changed, resumeOp };
  }

  for (const op of next.groupCreations) {
    if (!isGroupCreationInFlight(op) || op.appId !== targetAppId) continue;
    if (op.state === "creating") {
      const review = markGroupCreationForReview(next, { operationId: op.id, revision: op.revision }, "F6_CREATE_UNCERTAIN", now);
      if (review.kind === "updated") {
        next = review.state;
        changed = true;
      }
      continue;
    }
    if (op.state === "checking_member") {
      if (op.external === true) {
        const review = markGroupCreationForReview(next, { operationId: op.id, revision: op.revision }, "F6_EXTERNAL_CHAT", now);
        if (review.kind === "updated") {
          next = review.state;
          changed = true;
        }
      } else {
        resumeOp = op;
      }
    }
  }

  return { state: next, changed, resumeOp };
}

/** Synchronizes persisted F6 state on disk when credentials change while runtime is stopped. */
export async function syncAppSwitchOnDisk(root: string, targetAppId: string | null, now: string, ownedStore?: StateStore): Promise<void> {
  const store = ownedStore ?? new StateStore({ root });
  try {
    await store.load();
    const preview = applyAppSwitchState(store.get(), targetAppId, now);
    if (!preview.changed) return;
    await store.update(draft => {
      const applied = applyAppSwitchState(draft, targetAppId, now);
      if (applied.changed) Object.assign(draft, applied.state);
    });
  } catch (error) {
    if (error instanceof UserFacingError && error.code === "STORE_CORRUPT") return;
    throw error;
  } finally {
    if (!ownedStore) await store.close();
  }
}

/** Recovers persisted F6 operations on a loaded StateStore before inbound delivery begins. */
export async function recoverStoreOnStart(
  store: StateStore,
  targetAppId: string | null,
  now: string,
  current: () => boolean,
  fenceWrites = false,
): Promise<GroupCreation | null> {
  const preview = applyStartupRecoveryState(store.get(), targetAppId, now);
  if (!preview.changed) return preview.resumeOp;

  let resumeOp: GroupCreation | null = null;
  await store.update(draft => {
    if (!current()) throw new UserFacingError("STOPPED");
    const applied = applyStartupRecoveryState(draft, targetAppId, now);
    resumeOp = applied.resumeOp;
    if (applied.changed) Object.assign(draft, applied.state);
  }, fenceWrites ? () => { if (!current()) throw new UserFacingError("STOPPED"); } : undefined);
  return resumeOp;
}
