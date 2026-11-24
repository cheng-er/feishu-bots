import type { ErrorCode } from "../../shared/errors.ts";
import type { GroupCreation, PluginState } from "../../shared/state.ts";
import type { ChatHasMemberResult, CreateChatResult } from "./types.ts";

export const F6_GROUP_NAME_MAX = 60;
export const F6_HINT_SUPPRESSION_MS = 60_000;
export const F6_DEDUP_WINDOW_MS = 36_000_000;
export const F6_REPLAY_MARGIN_MS = 60_000;
export const F6_OPERATION_LIMIT = 50;
export const F6_RATE_LIMIT_DEFAULT_MS = 5_000;
export const BINDING_LIMIT = 500;

export type StartGroupCreationInput = {
  appId: string;
  agentId: string;
  title: string;
  operationId: string;
  previousOperationId: string | null;
};
export type GroupCreationAction = { operationId: string; revision: number };
export type GroupCreationRetryMode = "same_request" | "check_member";
export type GroupCreationChange = { state: PluginState } & (
  | { kind: "started" | "updated" | "existing"; operation: GroupCreation }
  | { kind: "rejected"; code: ErrorCode; retryNotBefore: string | null }
);

export function isGroupCreationInFlight(operation: GroupCreation): boolean {
  return operation.state === "creating" || operation.state === "checking_member"
    || operation.state === "needs_reconciliation";
}

export function inFlightGroupCreationForApp(state: PluginState, appId: string): GroupCreation | undefined {
  return state.groupCreations.find(op => op.appId === appId && isGroupCreationInFlight(op));
}

export function hasGroupCreationReservation(state: PluginState, agentId: string): boolean {
  return state.groupCreations.some(op => op.agentId === agentId && isGroupCreationInFlight(op));
}

export function bindingSlotsUsed(state: PluginState): number {
  return state.bindings.length + state.groupCreations.filter(isGroupCreationInFlight).length;
}

export function groupCreationName(title: string): string {
  return Array.from(title.trim() || "Paseo agent").slice(0, F6_GROUP_NAME_MAX).join("").trimEnd();
}

function reject(state: PluginState, code: ErrorCode, retryNotBefore: string | null = null): GroupCreationChange {
  return { state, kind: "rejected", code, retryNotBefore };
}

export function startGroupCreation(state: PluginState, input: StartGroupCreationInput, now: string): GroupCreationChange {
  const { appId, agentId, operationId, previousOperationId, title } = input;
  if (state.f6AppId !== appId) return reject(state, "F6_APP_CHANGED");
  const history = state.groupCreations.filter(op => op.appId === appId && op.agentId === agentId);
  const latest = history.at(-1);
  if (previousOperationId !== null && !history.some(op => op.id === previousOperationId)) {
    return reject(state, "F6_OPERATION_STALE");
  }
  if (latest && (latest.id !== previousOperationId || isGroupCreationInFlight(latest))) {
    return { state, kind: "existing", operation: latest };
  }
  if (state.bindings.some(binding => binding.agentId === agentId)) return reject(state, "F6_AGENT_BOUND");
  const identity = state.verifiedFeishuIdentity;
  if (!identity || identity.appId !== appId) return reject(state, "F6_IDENTITY_REQUIRED");
  if (inFlightGroupCreationForApp(state, appId) || hasGroupCreationReservation(state, agentId)) {
    return reject(state, "F6_ACTIVE");
  }
  const time = Date.parse(now);
  if (state.pairings.some(pair => pair.agentId === agentId && Date.parse(pair.expiresAt) > time)) {
    return reject(state, "F6_PAIRING_ACTIVE");
  }
  if (latest?.state === "failed" && latest.retryNotBefore !== null && time < Date.parse(latest.retryNotBefore)) {
    return reject(state, "FEISHU_RATE_LIMIT", latest.retryNotBefore);
  }
  if (bindingSlotsUsed(state) >= BINDING_LIMIT) return reject(state, "F6_BINDING_LIMIT");
  if (state.groupCreations.some(op => op.id === operationId)) return reject(state, "F6_OPERATION_STALE");

  let groupCreations = state.groupCreations;
  if (groupCreations.length >= F6_OPERATION_LIMIT) {
    let oldest: GroupCreation | undefined;
    for (const op of groupCreations) {
      if (!isGroupCreationInFlight(op) && (!oldest || Date.parse(op.updatedAt) < Date.parse(oldest.updatedAt))) {
        oldest = op;
      }
    }
    if (!oldest) return reject(state, "F6_OPERATION_LIMIT");
    groupCreations = groupCreations.filter(op => op !== oldest);
  }
  const operation: GroupCreation = {
    id: operationId, uuid: operationId, appId, agentId, openId: identity.openId, name: groupCreationName(title),
    chatId: null, external: null, state: "creating", code: null,
    createdAt: now, updatedAt: now, revision: 1, createAttempts: 1, retryNotBefore: null,
  };
  return { state: { ...state, groupCreations: [...groupCreations, operation] }, kind: "started", operation };
}

function operationForAction(state: PluginState, action: GroupCreationAction): GroupCreation | GroupCreationChange {
  const operation = state.groupCreations.find(op => op.id === action.operationId);
  if (!operation) return reject(state, "F6_OPERATION_STALE");
  if (operation.revision !== action.revision) return { state, kind: "existing", operation };
  return operation;
}

function updateOperation(state: PluginState, old: GroupCreation, fields: Partial<GroupCreation>, now: string,
  kind: "started" | "updated" = "updated"): GroupCreationChange {
  const operation = { ...old, ...fields, updatedAt: now, revision: old.revision + 1 };
  return { state: { ...state, groupCreations: state.groupCreations.map(op => op === old ? operation : op) },
    kind, operation };
}

function retryBlock(state: PluginState, operation: GroupCreation, now: string): ErrorCode | null {
  if (operation.state !== "needs_reconciliation") return "F6_OPERATION_STALE";
  if (operation.appId !== state.f6AppId) return "F6_APP_CHANGED";
  if (operation.external === true) return "F6_EXTERNAL_CHAT";
  const identity = state.verifiedFeishuIdentity;
  if (identity?.appId !== operation.appId || identity.openId !== operation.openId) return "F6_IDENTITY_REQUIRED";
  const time = Date.parse(now);
  if (operation.retryNotBefore !== null && time < Date.parse(operation.retryNotBefore)) return "FEISHU_RATE_LIMIT";
  const elapsed = time - Date.parse(operation.createdAt);
  if (operation.chatId === null && (elapsed < 0 || elapsed > F6_DEDUP_WINDOW_MS - F6_REPLAY_MARGIN_MS)) {
    return "F6_RETRY_EXPIRED";
  }
  return null;
}

export function groupCreationRetryMode(state: PluginState, operation: GroupCreation, now: string): GroupCreationRetryMode | null {
  if (retryBlock(state, operation, now)) return null;
  return operation.chatId === null ? "same_request" : "check_member";
}

export function retryGroupCreation(state: PluginState, action: GroupCreationAction, now: string): GroupCreationChange {
  const operation = operationForAction(state, action);
  if ("kind" in operation) return operation;
  const code = retryBlock(state, operation, now);
  if (code) return reject(state, code, code === "FEISHU_RATE_LIMIT" ? operation.retryNotBefore : null);
  const fields: Partial<GroupCreation> = operation.chatId === null
    ? { state: "creating", createAttempts: operation.createAttempts + 1 }
    : { state: "checking_member" };
  return updateOperation(state, operation, { ...fields, code: null, retryNotBefore: null }, now, "started");
}

export function abandonGroupCreation(state: PluginState, action: GroupCreationAction, now: string): GroupCreationChange {
  const operation = operationForAction(state, action);
  if ("kind" in operation) return operation;
  if (operation.state !== "needs_reconciliation") return reject(state, "F6_OPERATION_STALE");
  return updateOperation(state, operation, { state: "abandoned" }, now);
}

export function markGroupCreationForReview(state: PluginState, action: GroupCreationAction, code: ErrorCode,
  now: string): GroupCreationChange {
  const operation = operationForAction(state, action);
  if ("kind" in operation) return operation;
  if (!isGroupCreationInFlight(operation)) return reject(state, "F6_OPERATION_STALE");
  return updateOperation(state, operation, { state: "needs_reconciliation", code }, now);
}

function rateLimitDeadline(now: string, retryAfterMs: number | null): string {
  const time = Date.parse(now);
  if (retryAfterMs !== null && retryAfterMs >= 0) {
    const deadline = new Date(time + Math.ceil(retryAfterMs));
    if (deadline.getUTCFullYear() <= 9999) return deadline.toISOString();
  }
  return new Date(time + F6_RATE_LIMIT_DEFAULT_MS).toISOString();
}

export function applyGroupCreateResult(state: PluginState, action: GroupCreationAction, result: CreateChatResult,
  now: string): GroupCreationChange {
  const operation = operationForAction(state, action);
  if ("kind" in operation) return operation;
  if (operation.appId !== state.f6AppId) return reject(state, "F6_APP_CHANGED");
  if (operation.state !== "creating") return reject(state, "F6_OPERATION_STALE");
  if (result.kind === "created") {
    const { chatId, external } = result;
    return updateOperation(state, operation, {
      chatId, external, state: external === true ? "needs_reconciliation" : "checking_member",
      code: external === true ? "F6_EXTERNAL_CHAT" : null,
    }, now);
  }
  const nextState = operation.createAttempts === 1 && result.kind !== "unknown" ? "failed" : "needs_reconciliation";
  return updateOperation(state, operation, {
    state: nextState,
    code: result.kind === "rate_limited" ? "FEISHU_RATE_LIMIT" : result.code,
    retryNotBefore: result.kind === "rate_limited" ? rateLimitDeadline(now, result.retryAfterMs) : null,
  }, now);
}

export function applyGroupMemberResult(state: PluginState, action: GroupCreationAction, result: ChatHasMemberResult,
  now: string): GroupCreationChange {
  const operation = operationForAction(state, action);
  if ("kind" in operation) return operation;
  if (operation.appId !== state.f6AppId) return reject(state, "F6_APP_CHANGED");
  const { chatId, agentId, openId } = operation;
  if (operation.state !== "checking_member" || chatId === null) return reject(state, "F6_OPERATION_STALE");
  if (operation.external === true) return markGroupCreationForReview(state, action, "F6_EXTERNAL_CHAT", now);
  if (result.kind !== "present") {
    const code = result.kind === "absent" ? "F6_MEMBER_UNCONFIRMED"
      : result.kind === "rate_limited" ? "FEISHU_RATE_LIMIT" : result.code;
    return updateOperation(state, operation, {
      state: "needs_reconciliation", code,
      retryNotBefore: result.kind === "rate_limited" ? rateLimitDeadline(now, result.retryAfterMs) : null,
    }, now);
  }
  if (state.bindings.some(binding => binding.agentId === agentId || binding.chatId === chatId)) {
    return markGroupCreationForReview(state, action, "F6_BINDING_CONFLICT", now);
  }
  const updated = updateOperation(state, operation, { state: "bound", code: null, retryNotBefore: null }, now);
  const bindings = [...state.bindings, { chatId, agentId, ownerOpenId: openId, boundAt: now }];
  return { ...updated, state: { ...updated.state, bindings } };
}

export function suppressUnboundHint(state: PluginState, appId: string, chatId: string, now: string): boolean {
  if (state.f6AppId !== appId) return false;
  const operation = inFlightGroupCreationForApp(state, appId);
  if (!operation) return false;
  if (operation.chatId !== null) return operation.chatId === chatId;
  return Date.parse(now) < Date.parse(operation.createdAt) + F6_HINT_SUPPRESSION_MS;
}
