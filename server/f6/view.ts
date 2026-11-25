import type { F6OperationView, F6Read } from "../../shared/contracts.ts";
import type { GroupCreation, PluginState } from "../../shared/state.ts";
import { identityChallengeView } from "../core/feishu-identity.ts";
import { groupCreationRetryMode } from "../core/group-create.ts";

/** Projects an internal GroupCreation record into the safe RPC operation view. */
export function projectOperationView(
  state: PluginState,
  operation: GroupCreation,
  currentAppId: string | null,
  canRetry: boolean,
  now: string,
): F6OperationView {
  return {
    id: operation.id,
    agentId: operation.agentId,
    name: operation.name,
    chatId: operation.chatId,
    currentApp: currentAppId !== null && operation.appId === currentAppId,
    state: operation.state,
    code: operation.code,
    revision: operation.revision,
    updatedAt: operation.updatedAt,
    retryMode: canRetry ? groupCreationRetryMode(state, operation, now) : null,
    retryNotBefore: operation.retryNotBefore,
    bindingPresent: operation.chatId !== null
      && state.bindings.some(binding => binding.agentId === operation.agentId && binding.chatId === operation.chatId),
  };
}

/** Projects the full F6 read snapshot without exposing openId, appId, or hashes. */
export function projectF6Read(
  state: PluginState,
  currentAppId: string | null,
  canRetry: boolean,
  now: string,
): F6Read {
  const verified = state.verifiedFeishuIdentity;
  const identity = currentAppId !== null
    && state.f6AppId === currentAppId
    && verified !== null
    && verified.appId === currentAppId
    ? { verifiedAt: verified.verifiedAt }
    : null;
  return {
    identity,
    challenge: identityChallengeView(state, currentAppId, now),
    operations: [...state.groupCreations].reverse().map(
      operation => projectOperationView(state, operation, currentAppId, canRetry, now),
    ),
  };
}
