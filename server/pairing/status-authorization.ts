import type { Binding, PluginState } from "../../shared/state.ts";

// Called in the same state transaction that installs the binding.
export function authorizeBindingStatus(state: PluginState, appId: string, chatId: string) {
  const binding = state.bindings.find(row => row.chatId === chatId);
  if (!binding) throw new Error("Cannot authorize a missing binding");
  const generation = (state.groupStatusAuthorizationGeneration ?? 0) + 1;
  state.groupStatusAuthorizationGeneration = generation;
  state.groupStatusAppAnchor = appId;
  binding.groupStatusAuthorization = { appId, generation };
}

function legacyStatusAllowed(state: PluginState, appId: string, binding: Binding): boolean {
  const legacyApp = state.groupStatusApp ?? null;
  if ((state.groupStatusAppAnchor ?? null) === null && legacyApp !== null) {
    if (legacyApp.appId !== appId) return false;
    const floor = Date.parse(legacyApp.since ?? "");
    const boundAt = Date.parse(binding.boundAt);
    if (floor > 0 && (!Number.isFinite(boundAt) || boundAt < floor)) return false;
  }
  return !(state.groupStatusRevoked ?? []).some(row =>
    row.chatId === binding.chatId && row.agentId === binding.agentId &&
    row.ownerOpenId === binding.ownerOpenId && row.boundAt === binding.boundAt);
}

export function reconcileBindingStatus(state: PluginState, appId: string, revoke: boolean) {
  if (revoke) {
    for (const binding of state.bindings) delete binding.groupStatusAuthorization;
  } else {
    const eligible = state.bindings.filter(binding => legacyStatusAllowed(state, appId, binding));
    for (const binding of eligible) authorizeBindingStatus(state, appId, binding.chatId);
  }
  state.groupStatusAppAnchor = appId;
  state.groupStatusAuthorizationGeneration ??= 0;
  delete state.groupStatusApp;
  delete state.groupStatusRevoked;
  delete state.groupStatusAppCleared;
}
