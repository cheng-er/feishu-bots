import type { FeishuIdentityChallenge, PluginState } from "../../shared/state.ts";
import type { NormalizedMessage } from "./types.ts";

const IDENTITY_TTL_MS = 600_000;

type IdentityCommand = { kind: "pass" } | { kind: "consume"; lowerHex: string | null };

export function parseIdentityCommand(text: string): IdentityCommand {
  const trimmed = text.trim();
  const prefix = /^F6-ID(?=\s|$)/i.exec(trimmed);
  if (!prefix) return { kind: "pass" };

  const suffix = trimmed.slice(prefix[0].length).trim();
  return { kind: "consume", lowerHex: /^[0-9a-f]{24}$/i.test(suffix) ? suffix.toLowerCase() : null };
}

export function issueIdentityChallenge(
  state: PluginState, appId: string, input: Pick<FeishuIdentityChallenge, "id" | "codeHash">, now: string,
): PluginState {
  if (state.f6AppId !== appId) return state;
  const expiresAt = new Date(Date.parse(now) + IDENTITY_TTL_MS).toISOString();
  return {
    ...state,
    feishuIdentityChallenge: { id: input.id, appId, codeHash: input.codeHash, createdAt: now, expiresAt },
  };
}

function activeIdentityChallenge(state: PluginState, appId: string | null, now: string): FeishuIdentityChallenge | null {
  const challenge = state.feishuIdentityChallenge;
  if (!challenge || state.f6AppId !== appId || challenge.appId !== appId) return null;
  return Date.parse(challenge.expiresAt) > Date.parse(now) ? challenge : null;
}

export function identityChallengeView(
  state: PluginState, appId: string | null, now: string,
): Pick<FeishuIdentityChallenge, "id" | "expiresAt"> | null {
  const challenge = activeIdentityChallenge(state, appId, now);
  return challenge ? { id: challenge.id, expiresAt: challenge.expiresAt } : null;
}

export function attemptIdentityChallenge(
  state: PluginState,
  appId: string,
  message: Pick<NormalizedMessage, "text" | "chatType" | "senderType" | "senderOpenId">,
  now: string,
  hashCode: (appId: string, lowerHex: string) => string,
): { state: PluginState; consumed: boolean } {
  const command = parseIdentityCommand(message.text);
  if (command.kind === "pass") return { state, consumed: false };

  if (command.lowerHex !== null && message.chatType === "p2p" && message.senderType === "user") {
    const challenge = activeIdentityChallenge(state, appId, now);
    if (challenge && hashCode(appId, command.lowerHex) === challenge.codeHash) {
      state = recordVerifiedIdentity(state, appId, message.senderOpenId, now);
    }
  }
  return { state, consumed: true };
}

export function recordVerifiedIdentity(state: PluginState, appId: string, openId: string, now: string): PluginState {
  if (state.f6AppId !== appId) return state;
  return {
    ...state,
    verifiedFeishuIdentity: { appId, openId, verifiedAt: now,
      ...(state.verifiedFeishuIdentity?.openId === openId && state.verifiedFeishuIdentity.unionId
        ? { unionId: state.verifiedFeishuIdentity.unionId } : {}) },
    feishuIdentityChallenge: null,
  };
}

export function syncIdentityApp(state: PluginState, appId: string | null): PluginState {
  if (state.f6AppId === appId) return state;
  return { ...state, f6AppId: appId, verifiedFeishuIdentity: null, feishuIdentityChallenge: null };
}
