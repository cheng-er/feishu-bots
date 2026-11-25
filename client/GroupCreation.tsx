import { useEffect, useRef, useState } from "react";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { copyText, Loading, useToast } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import {
  f6Abandon,
  f6CreateChat,
  f6Retry,
  f6StartIdentity,
  type F6OperationView,
  type F6Read,
} from "../shared/contracts.ts";
import type { ErrorCode } from "../shared/errors.ts";
import { Actions, Button, Confirmation, Notice, type Colors } from "./controls.tsx";
import { type Dashboard, useAction } from "./hooks.ts";
import { messages } from "./messages.ts";
import { bindingTime, countdown, errorKey, secondsLeft } from "./model.ts";

export type LocalIdentityChallenge = {
  challengeId: string;
  codeText: string;
  expiresAt: string;
  appId: string | null;
  baselineReadId: number;
  baselineRead: F6Read | undefined;
};

export type AppF6Sync = {
  loaded: boolean;
  appId: string | null;
  pendingBaselineReadId: number | null;
  pendingBaselineRead: F6Read | undefined;
};

export type F6ViewInput = {
  f6: F6Read | undefined;
  f6Error?: ErrorCode | null;
  bindings: readonly { chatId: string; agentId: string }[] | undefined;
  pairings: readonly { agentId: string; expiresAt: string }[] | undefined;
  localPairingActive?: boolean;
  selectedAgentId: string;
  connected: boolean;
  credentialsLoaded?: boolean;
  currentAppId: string | null;
  appSwitchPending?: boolean;
  localChallenge: LocalIdentityChallenge | null;
  challengeExpired: boolean;
  busy: boolean;
  now: number;
};

export type F6OperationItem = {
  operation: F6OperationView;
  statusKey: "f6Creating" | "f6CheckingMember" | "f6Reconciliation";
  previousAppKey: "f6PreviousApp" | null;
  errorCode: ErrorCode | null;
  canCopyChatId: boolean;
  retryNotBefore: string | null;
  retryAction: {
    mode: "same_request" | "check_member";
    labelKey: "f6RetrySame" | "f6CheckAgain";
    disabled: boolean;
  } | null;
  canAbandon: boolean;
  abandonDisabled: boolean;
};

export type GroupCreationView = {
  identity: {
    status: "loading" | "error" | "unverified" | "verified";
    promptKey: "f6VerifyRequired" | null;
    labelKey: "f6IdentityVerified" | null;
    verifiedAt: string | null;
    generateButton: {
      labelKey: "f6IdentityGenerate" | "f6IdentityVerifyAgain";
      disabled: boolean;
    };
    challenge:
      | { kind: "none" }
      | { kind: "expired"; messageKey: "f6IdentityExpired" }
      | {
          kind: "active_local";
          challengeId: string;
          codeText: string;
          expiresAt: string;
          remainingSeconds: number;
          canCopy: true;
        }
      | {
          kind: "active_remote";
          challengeId: string;
          expiresAt: string;
          remainingSeconds: number;
          canCopy: false;
        };
  };
  create: {
    visible: boolean;
    disabled: boolean;
    labelKey: "f6CreateChat" | "f6Creating" | "f6CheckingMember";
    previousOperationId: string | null;
    reasonCode: ErrorCode | null;
    reasonCodes: ErrorCode[];
    retryNotBefore: string | null;
    boundNoticeKey: "f6Bound" | null;
    lastFailure: {
      operationId: string;
      titleKey: "f6Failed";
      code: ErrorCode | null;
      retryNotBefore: string | null;
    } | null;
  };
  operations: F6OperationItem[];
  f1Blocked: boolean;
  f1BlockedCode: "F6_ACTIVE" | null;
  ticking: boolean;
};

type ObservedOperation = {
  operation: F6OperationView;
  baselineReadId: number;
  baselineRead: F6Read | undefined;
};

const staleRefreshCodes = new Set<ErrorCode>([
  "F6_OPERATION_STALE",
  "F6_ACTIVE",
  "F6_AGENT_BOUND",
  "F6_PAIRING_ACTIVE",
  "F6_IDENTITY_REQUIRED",
]);

/** True when a group creation operation is still in-flight or waiting for review. */
export function isInFlightF6State(
  state: F6OperationView["state"],
): state is "creating" | "checking_member" | "needs_reconciliation" {
  return state === "creating" || state === "checking_member" || state === "needs_reconciliation";
}

/** True when the given agent currently has an in-flight or unresolved group creation. */
export function hasAgentInFlightF6(
  operations: readonly F6OperationView[] | undefined,
  agentId: string,
): boolean {
  return !!agentId && !!operations?.some(op => op.agentId === agentId && isInFlightF6State(op.state));
}

/** Checks whether an `f6.get` read is strictly newer than a captured baseline read. */
export function isFreshF6Read(
  current: F6Read | undefined,
  currentReadId: number | undefined,
  baseline: F6Read | undefined,
  baselineReadId: number,
): boolean {
  if (!current) return false;
  if (typeof currentReadId === "number") return currentReadId > baselineReadId;
  return current !== baseline;
}

/** Checks whether an in-flight RPC callback still belongs to the active app session. */
export function isCurrentAppAction(
  startEpoch: number,
  currentEpoch: number,
  startAppId: string | null,
  currentAppId: string | null,
): boolean {
  return startEpoch === currentEpoch && startAppId === currentAppId;
}

/** Advances the app-switch synchronization gate until a fresh `f6.get` read confirms the new app. */
export function advanceAppSync(
  prev: AppF6Sync,
  ctx: {
    credentialsLoaded: boolean;
    currentAppId: string | null;
    f6: F6Read | undefined;
    f6ReadId?: number;
    f6StartedReadId?: number;
  },
): AppF6Sync {
  if (!ctx.credentialsLoaded) return prev;
  if (!prev.loaded) {
    return {
      loaded: true,
      appId: ctx.currentAppId,
      pendingBaselineReadId: null,
      pendingBaselineRead: undefined,
    };
  }
  if (prev.appId !== ctx.currentAppId) {
    return {
      loaded: true,
      appId: ctx.currentAppId,
      pendingBaselineReadId: Math.max(ctx.f6ReadId ?? 0, ctx.f6StartedReadId ?? 0),
      pendingBaselineRead: ctx.f6,
    };
  }
  if (
    prev.pendingBaselineReadId !== null &&
    isFreshF6Read(ctx.f6, ctx.f6ReadId, prev.pendingBaselineRead, prev.pendingBaselineReadId)
  ) {
    return {
      loaded: true,
      appId: ctx.currentAppId,
      pendingBaselineReadId: null,
      pendingBaselineRead: undefined,
    };
  }
  return prev;
}

/** Reconciles the in-memory verification challenge against expiry, app switches, and fresh reads. */
export function reconcileLocalChallenge(
  local: LocalIdentityChallenge | null,
  ctx: { f6: F6Read | undefined; f6ReadId?: number; currentAppId: string | null; now: number },
): { next: LocalIdentityChallenge | null; expired: boolean } {
  if (!local) return { next: null, expired: false };
  if (ctx.currentAppId !== local.appId) return { next: null, expired: false };
  if (secondsLeft(local.expiresAt, ctx.now) === 0) return { next: null, expired: true };
  if (isFreshF6Read(ctx.f6, ctx.f6ReadId, local.baselineRead, local.baselineReadId)) {
    if (!ctx.f6?.challenge || ctx.f6.challenge.id !== local.challengeId) {
      return { next: null, expired: false };
    }
  }
  return { next: local, expired: false };
}

/** Overlays newer RPC-returned operation snapshots onto the latest polled operation list. */
export function mergeObservedOperations(
  serverOps: readonly F6OperationView[] | undefined,
  observedOps: readonly F6OperationView[],
): F6OperationView[] {
  const base = [...(serverOps ?? [])];
  if (!observedOps.length) return base;
  const byId = new Map<string, F6OperationView>();
  for (const obs of observedOps) {
    const prev = byId.get(obs.id);
    if (!prev || obs.revision >= prev.revision) byId.set(obs.id, obs);
  }
  const merged: F6OperationView[] = [];
  const handled = new Set<string>();
  for (const op of base) {
    const obs = byId.get(op.id);
    if (obs && obs.revision >= op.revision) {
      merged.push(obs);
      handled.add(op.id);
    } else {
      merged.push(op);
      handled.add(op.id);
    }
  }
  const prepended: F6OperationView[] = [];
  for (const obs of byId.values()) {
    if (!handled.has(obs.id)) prepended.push(obs);
  }
  return [...prepended, ...merged];
}

/** Confirms an operation actually succeeded by checking both `bindingPresent` and `bindings.list`. */
export function isConfirmedBoundOperation(
  op: F6OperationView | null | undefined,
  bindings: readonly { chatId: string; agentId: string }[] | undefined,
): boolean {
  if (!op || op.state !== "bound" || !op.bindingPresent || op.chatId === null) return false;
  return !!bindings?.some(b => b.agentId === op.agentId && b.chatId === op.chatId);
}

/** Returns tracked operation IDs that have reached confirmed bound state and have not toasted yet. */
export function newlyBoundOperationIds(
  operations: readonly F6OperationView[],
  bindings: readonly { chatId: string; agentId: string }[] | undefined,
  trackedIds: ReadonlySet<string>,
  toastedIds: ReadonlySet<string>,
): string[] {
  const ids: string[] = [];
  for (const op of operations) {
    if (trackedIds.has(op.id) && !toastedIds.has(op.id) && isConfirmedBoundOperation(op, bindings)) {
      ids.push(op.id);
    }
  }
  return ids;
}

/** Formats a rate-limit retry deadline timestamp in the active locale. */
export function retryTime(timestamp: string, locale: string, timeZone?: string): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  }).format(new Date(timestamp));
}

function activeRetryDeadline(retryNotBefore: string | null, now: number): string | null {
  if (!retryNotBefore) return null;
  return secondsLeft(retryNotBefore, now) > 0 ? retryNotBefore : null;
}

function operationStatusKey(
  state: "creating" | "checking_member" | "needs_reconciliation",
): F6OperationItem["statusKey"] {
  if (state === "creating") return "f6Creating";
  if (state === "checking_member") return "f6CheckingMember";
  return "f6Reconciliation";
}

/** Derives the complete F6 identity, create-group, and operation-review view state. */
export function buildGroupCreationView(input: F6ViewInput): GroupCreationView {
  const {
    f6,
    f6Error,
    bindings,
    pairings,
    localPairingActive = false,
    selectedAgentId,
    connected,
    credentialsLoaded = true,
    currentAppId,
    appSwitchPending = false,
    localChallenge,
    challengeExpired,
    busy,
    now,
  } = input;

  const credentialsPending = !credentialsLoaded;
  const appMissing = credentialsPending || !currentAppId;

  const ops = f6?.operations ?? [];
  const verifiedAt = appSwitchPending ? null : (f6?.identity?.verifiedAt ?? null);
  const identityStatus: GroupCreationView["identity"]["status"] =
    appSwitchPending || !f6
      ? f6Error
        ? "error"
        : "loading"
      : verifiedAt
        ? "verified"
        : "unverified";

  let challenge: GroupCreationView["identity"]["challenge"] = { kind: "none" };
  if (!appSwitchPending) {
    if (localChallenge) {
      const remaining = secondsLeft(localChallenge.expiresAt, now);
      if (remaining > 0) {
        challenge = {
          kind: "active_local",
          challengeId: localChallenge.challengeId,
          codeText: localChallenge.codeText,
          expiresAt: localChallenge.expiresAt,
          remainingSeconds: remaining,
          canCopy: true,
        };
      } else {
        challenge = { kind: "expired", messageKey: "f6IdentityExpired" };
      }
    } else if (challengeExpired) {
      challenge = { kind: "expired", messageKey: "f6IdentityExpired" };
    } else if (f6?.challenge) {
      const remaining = secondsLeft(f6.challenge.expiresAt, now);
      if (remaining > 0) {
        challenge = {
          kind: "active_remote",
          challengeId: f6.challenge.id,
          expiresAt: f6.challenge.expiresAt,
          remainingSeconds: remaining,
          canCopy: false,
        };
      } else if (!verifiedAt) {
        challenge = { kind: "expired", messageKey: "f6IdentityExpired" };
      }
    }
  }

  const inFlightOps = ops.filter(op => isInFlightF6State(op.state));
  const sortedInFlight = [
    ...inFlightOps.filter(op => op.currentApp),
    ...inFlightOps.filter(op => !op.currentApp),
  ];

  const operationItems: F6OperationItem[] = sortedInFlight.map(op => {
    const effectiveCurrentApp = !appSwitchPending && op.currentApp;
    const itemRetryNotBefore = effectiveCurrentApp ? activeRetryDeadline(op.retryNotBefore, now) : null;
    const state = op.state as "creating" | "checking_member" | "needs_reconciliation";
    let retryAction: F6OperationItem["retryAction"] = null;
    if (effectiveCurrentApp && op.state === "needs_reconciliation" && op.retryMode !== null) {
      retryAction = {
        mode: op.retryMode,
        labelKey: op.retryMode === "check_member" ? "f6CheckAgain" : "f6RetrySame",
        disabled: appMissing || !connected || !verifiedAt || itemRetryNotBefore !== null || busy,
      };
    }
    return {
      operation: op,
      statusKey: operationStatusKey(state),
      previousAppKey: effectiveCurrentApp ? null : "f6PreviousApp",
      errorCode: op.code,
      canCopyChatId: op.chatId !== null,
      retryNotBefore: itemRetryNotBefore,
      retryAction,
      canAbandon: op.state === "needs_reconciliation",
      abandonDisabled: credentialsPending || appSwitchPending || busy,
    };
  });

  const isSelectedAgentBound = !!selectedAgentId && !!bindings?.some(b => b.agentId === selectedAgentId);
  const f6ReportsBound =
    !appSwitchPending &&
    !!selectedAgentId &&
    ops.some(op => op.agentId === selectedAgentId && op.state === "bound" && op.bindingPresent);
  const selectedCurrentOp =
    !appSwitchPending && selectedAgentId
      ? ops.find(op => op.currentApp && op.agentId === selectedAgentId) ?? null
      : null;
  const selectedLatestOp =
    !appSwitchPending && selectedAgentId
      ? ops.find(op => op.agentId === selectedAgentId) ?? null
      : null;
  const selectedAgentInFlight = selectedAgentId
    ? inFlightOps.find(op => op.agentId === selectedAgentId) ?? null
    : null;
  const currentAppInFlight = appSwitchPending ? null : (inFlightOps.find(op => op.currentApp) ?? null);
  const blockingInFlight = selectedAgentInFlight ?? currentAppInFlight;

  const hasActiveF1Pairing =
    !!selectedAgentId &&
    (localPairingActive ||
      !!pairings?.some(row => row.agentId === selectedAgentId && secondsLeft(row.expiresAt, now) > 0));

  const createRateLimit = selectedCurrentOp?.currentApp
    ? activeRetryDeadline(selectedCurrentOp.retryNotBefore, now)
    : null;

  const createVisible = !!selectedAgentId && !isSelectedAgentBound;
  let createLabelKey: GroupCreationView["create"]["labelKey"] = "f6CreateChat";
  if (selectedAgentInFlight?.state === "creating") createLabelKey = "f6Creating";
  else if (selectedAgentInFlight?.state === "checking_member") createLabelKey = "f6CheckingMember";

  const reasonCodes: ErrorCode[] = [];
  if (createVisible && f6 && bindings && !appSwitchPending && !f6ReportsBound) {
    if (blockingInFlight) {
      const selectedActivelyCreating =
        selectedAgentInFlight !== null &&
        (selectedAgentInFlight.state === "creating" || selectedAgentInFlight.state === "checking_member");
      if (!selectedActivelyCreating || blockingInFlight !== selectedAgentInFlight) {
        reasonCodes.push("F6_ACTIVE");
      }
    } else if (connected) {
      if (!verifiedAt) reasonCodes.push("F6_IDENTITY_REQUIRED");
      if (hasActiveF1Pairing) reasonCodes.push("F6_PAIRING_ACTIVE");
    }
  }
  const reasonCode = reasonCodes[0] ?? null;

  const createDisabled =
    appMissing ||
    appSwitchPending ||
    !createVisible ||
    !f6 ||
    !bindings ||
    f6ReportsBound ||
    blockingInFlight !== null ||
    !connected ||
    !verifiedAt ||
    hasActiveF1Pairing ||
    createRateLimit !== null ||
    busy;

  const boundNoticeKey =
    !appSwitchPending && selectedAgentId && isConfirmedBoundOperation(selectedLatestOp, bindings)
      ? "f6Bound"
      : null;

  const lastFailure =
    !appSwitchPending && createVisible && selectedCurrentOp?.state === "failed"
      ? {
          operationId: selectedCurrentOp.id,
          titleKey: "f6Failed" as const,
          code: selectedCurrentOp.code,
          retryNotBefore: createRateLimit,
        }
      : null;

  const ticking =
    challenge.kind === "active_local" ||
    challenge.kind === "active_remote" ||
    createRateLimit !== null ||
    operationItems.some(item => item.retryNotBefore !== null) ||
    hasActiveF1Pairing;

  return {
    identity: {
      status: identityStatus,
      promptKey: identityStatus === "unverified" ? "f6VerifyRequired" : null,
      labelKey: identityStatus === "verified" ? "f6IdentityVerified" : null,
      verifiedAt,
      generateButton: {
        labelKey: identityStatus === "verified" ? "f6IdentityVerifyAgain" : "f6IdentityGenerate",
        disabled: appMissing || appSwitchPending || !connected || !f6 || busy,
      },
      challenge,
    },
    create: {
      visible: createVisible,
      disabled: createDisabled,
      labelKey: createLabelKey,
      previousOperationId: selectedCurrentOp?.id ?? null,
      reasonCode,
      reasonCodes,
      retryNotBefore: createRateLimit,
      boundNoticeKey,
      lastFailure,
    },
    operations: operationItems,
    f1Blocked: selectedAgentInFlight !== null,
    f1BlockedCode: selectedAgentInFlight !== null ? "F6_ACTIVE" : null,
    ticking,
  };
}

/** Settings sub-panel for recipient identity verification, Feishu group creation, and review actions. */
export function GroupCreation({
  data,
  colors,
  compact,
  selectedAgentId,
  agentNames,
  localPairingActive,
  externalBusy,
  onBusyChange,
  onObservedOperationsChange,
}: {
  data: Dashboard;
  colors: Colors;
  compact: boolean;
  selectedAgentId: string;
  agentNames: ReadonlyMap<string, string>;
  localPairingActive: boolean;
  externalBusy: boolean;
  onBusyChange?: (busy: boolean) => void;
  onObservedOperationsChange?: (ops: readonly F6OperationView[]) => void;
}) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();
  const startIdentity = useRpc(f6StartIdentity);
  const createChat = useRpc(f6CreateChat);
  const retryOp = useRpc(f6Retry);
  const abandonOp = useRpc(f6Abandon);
  const { busy, error, run } = useAction(data);

  const connected = data.connection.value?.state === "running";
  const credentialsLoaded = data.credentials.value !== undefined;
  const currentAppId = data.credentials.value?.appId ?? null;
  const f6Value = data.f6?.value;
  const f6ReadId = data.f6?.readId;
  const bindings = data.list.value?.bindings;
  const pairings = data.list.value?.pairings;

  const [now, setNow] = useState(Date.now);
  const [localChallenge, setLocalChallenge] = useState<LocalIdentityChallenge | null>(null);
  const [challengeExpired, setChallengeExpired] = useState(false);
  const [observedOps, setObservedOps] = useState<ObservedOperation[]>([]);
  const [abandonTarget, setAbandonTarget] = useState<{ operationId: string; revision: number } | null>(null);
  const [appSync, setAppSync] = useState<AppF6Sync>(() => ({
    loaded: credentialsLoaded,
    appId: currentAppId,
    pendingBaselineReadId: null,
    pendingBaselineRead: undefined,
  }));

  const trackedOpsRef = useRef(new Set<string>());
  const toastedOpsRef = useRef(new Set<string>());
  const lastReportedSigRef = useRef("");
  const prevVerifiedAtRef = useRef(f6Value?.identity?.verifiedAt ?? null);
  const prevTrackedAppRef = useRef<string | null | undefined>(credentialsLoaded ? currentAppId : undefined);
  const appEpochRef = useRef(0);
  const latestAppIdRef = useRef<string | null>(currentAppId);
  const latestF6Ref = useRef({
    value: f6Value,
    readId: f6ReadId,
    startedReadId: data.f6?.startedReadId,
  });
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;
  const onObservedRef = useRef(onObservedOperationsChange);
  onObservedRef.current = onObservedOperationsChange;

  if (credentialsLoaded) {
    if (prevTrackedAppRef.current !== undefined && prevTrackedAppRef.current !== currentAppId) {
      appEpochRef.current += 1;
    }
    prevTrackedAppRef.current = currentAppId;
  }
  latestAppIdRef.current = currentAppId;
  latestF6Ref.current = {
    value: f6Value,
    readId: f6ReadId,
    startedReadId: data.f6?.startedReadId,
  };

  const nextAppSync = advanceAppSync(appSync, {
    credentialsLoaded,
    currentAppId,
    f6: f6Value,
    f6ReadId,
    f6StartedReadId: data.f6?.startedReadId?.(),
  });
  const appSwitchPending = nextAppSync.pendingBaselineReadId !== null;
  const appChangedNow = appSync.loaded && nextAppSync.appId !== appSync.appId;

  const activeObserved =
    appSwitchPending || appChangedNow
      ? []
      : observedOps
          .filter(item => !isFreshF6Read(f6Value, f6ReadId, item.baselineRead, item.baselineReadId))
          .map(item => item.operation);

  const effectiveOps = mergeObservedOperations(f6Value?.operations, activeObserved);
  const effectiveF6: F6Read | undefined = f6Value
    ? { ...f6Value, operations: effectiveOps }
    : undefined;

  const reconciled = reconcileLocalChallenge(
    appSwitchPending || appChangedNow ? null : localChallenge,
    {
      f6: effectiveF6,
      f6ReadId,
      currentAppId,
      now,
    },
  );

  const view = buildGroupCreationView({
    f6: effectiveF6,
    f6Error: data.f6?.error ?? null,
    bindings,
    pairings,
    localPairingActive,
    selectedAgentId,
    connected,
    credentialsLoaded,
    currentAppId,
    appSwitchPending,
    localChallenge: reconciled.next,
    challengeExpired:
      !appSwitchPending && !appChangedNow && (challengeExpired || reconciled.expired),
    busy: !!busy || externalBusy,
    now,
  });

  useEffect(() => {
    onBusyChangeRef.current?.(!!busy);
  }, [busy]);

  useEffect(() => () => onBusyChangeRef.current?.(false), []);

  const observedSig = activeObserved.map(op => `${op.id}:${op.revision}:${op.state}`).join("|");
  useEffect(() => {
    if (lastReportedSigRef.current === observedSig) return;
    lastReportedSigRef.current = observedSig;
    onObservedRef.current?.(activeObserved);
  }, [observedSig, activeObserved]);

  useEffect(() => () => onObservedRef.current?.([]), []);

  useEffect(() => {
    if (
      nextAppSync.loaded !== appSync.loaded ||
      nextAppSync.appId !== appSync.appId ||
      nextAppSync.pendingBaselineReadId !== appSync.pendingBaselineReadId ||
      nextAppSync.pendingBaselineRead !== appSync.pendingBaselineRead
    ) {
      const switched = appSync.loaded && nextAppSync.appId !== appSync.appId;
      setAppSync(nextAppSync);
      if (switched) {
        setLocalChallenge(null);
        setChallengeExpired(false);
        setObservedOps([]);
        setAbandonTarget(null);
        trackedOpsRef.current.clear();
      }
    }
  }, [appSync, nextAppSync]);

  useEffect(() => {
    if (appSwitchPending) return;
    const nextVerifiedAt = f6Value?.identity?.verifiedAt ?? null;
    if (nextVerifiedAt && nextVerifiedAt !== prevVerifiedAtRef.current) {
      setChallengeExpired(false);
    }
    prevVerifiedAtRef.current = nextVerifiedAt;
  }, [appSwitchPending, f6Value?.identity?.verifiedAt]);

  useEffect(() => {
    if (appSwitchPending) return;
    if (localChallenge && !reconciled.next) {
      setLocalChallenge(null);
      if (reconciled.expired && currentAppId === localChallenge.appId) {
        setChallengeExpired(true);
      }
    }
  }, [appSwitchPending, localChallenge, reconciled.next, reconciled.expired, currentAppId]);

  useEffect(() => {
    if (!f6Value || appSwitchPending) return;
    const remaining = observedOps.filter(
      item => !isFreshF6Read(f6Value, f6ReadId, item.baselineRead, item.baselineReadId),
    );
    if (remaining.length !== observedOps.length) {
      setObservedOps(remaining);
    }
  }, [appSwitchPending, f6Value, f6ReadId, observedOps]);

  useEffect(() => {
    if (appSwitchPending) return;
    for (const op of effectiveOps) {
      if (isInFlightF6State(op.state)) trackedOpsRef.current.add(op.id);
    }
    for (const boundId of newlyBoundOperationIds(
      effectiveOps,
      bindings,
      trackedOpsRef.current,
      toastedOpsRef.current,
    )) {
      toastedOpsRef.current.add(boundId);
      trackedOpsRef.current.delete(boundId);
      toast.show(t("f6Bound"), { variant: "success" });
    }
  }, [appSwitchPending, effectiveOps, bindings, t, toast]);

  useEffect(() => {
    if (!view.ticking) return;
    setNow(Date.now());
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [view.ticking]);

  useEffect(() => () => setLocalChallenge(null), []);

  function copy(value: string) {
    void copyText(value).then(
      () => {},
      () => toast.error(t("errINTERNAL")),
    );
  }

  function captureActionContext() {
    const startEpoch = appEpochRef.current;
    const startAppId = latestAppIdRef.current;
    return {
      startAppId,
      isCurrent: () => isCurrentAppAction(startEpoch, appEpochRef.current, startAppId, latestAppIdRef.current),
    };
  }

  async function refreshOnStale<Result extends { ok: true } | { ok: false; code: ErrorCode }>(
    isCurrent: () => boolean,
    call: () => Promise<Result>,
  ): Promise<Result> {
    const result = await call();
    if (!result.ok && staleRefreshCodes.has(result.code) && isCurrent()) {
      void data.f6?.refresh(true);
      void data.list.refresh(true);
    }
    return result;
  }

  function recordObserved(operation: F6OperationView) {
    const current = latestF6Ref.current;
    const baselineReadId = Math.max(current.readId ?? 0, current.startedReadId?.() ?? 0);
    const baselineRead = current.value;
    setObservedOps(prev => [
      ...prev.filter(item => item.operation.id !== operation.id),
      { operation, baselineReadId, baselineRead },
    ]);
  }

  function handleStartIdentity() {
    if (!credentialsLoaded || !latestAppIdRef.current) return;
    const { startAppId, isCurrent } = captureActionContext();
    void run(
      "identityStart",
      () => refreshOnStale(isCurrent, () => startIdentity({})),
      result => {
        if (!isCurrent()) return;
        const current = latestF6Ref.current;
        const baselineReadId = Math.max(current.readId ?? 0, current.startedReadId?.() ?? 0);
        setNow(Date.now());
        setChallengeExpired(false);
        setLocalChallenge({
          challengeId: result.challengeId,
          codeText: result.codeText,
          expiresAt: result.expiresAt,
          appId: startAppId,
          baselineReadId,
          baselineRead: current.value,
        });
      },
      isCurrent,
    );
  }

  function handleCreateChat() {
    if (!selectedAgentId || !credentialsLoaded || !latestAppIdRef.current) return;
    const { isCurrent } = captureActionContext();
    const previousOperationId = view.create.previousOperationId;
    void run(
      "f6Create",
      () => refreshOnStale(isCurrent, () => createChat({ agentId: selectedAgentId, previousOperationId })),
      result => {
        if (!isCurrent()) return;
        trackedOpsRef.current.add(result.operation.id);
        recordObserved(result.operation);
      },
      isCurrent,
    );
  }

  function handleRetry(operation: F6OperationView) {
    if (!credentialsLoaded || !latestAppIdRef.current) return;
    const { isCurrent } = captureActionContext();
    void run(
      "f6Retry",
      () => refreshOnStale(isCurrent, () => retryOp({ operationId: operation.id, revision: operation.revision })),
      result => {
        if (!isCurrent()) return;
        trackedOpsRef.current.add(result.operation.id);
        recordObserved(result.operation);
      },
      isCurrent,
    );
  }

  function handleAbandon(target: { operationId: string; revision: number }) {
    if (!credentialsLoaded) return;
    const { isCurrent } = captureActionContext();
    void run(
      "f6Abandon",
      () => refreshOnStale(isCurrent, () => abandonOp(target)),
      result => {
        if (!isCurrent()) return;
        recordObserved(result.operation);
      },
      isCurrent,
    );
  }

  const ch = view.identity.challenge;
  const actionOrReadError = error ?? (view.identity.status !== "error" ? data.f6?.error : null);

  return (
    <View style={{ width: "100%", padding: 14, gap: 12 }}>
      <View style={{ gap: 8 }}>
        {view.identity.status === "loading" && <Loading />}
        {view.identity.status === "error" && data.f6?.error && (
          <Notice color={colors.statusDanger}>{t(errorKey(data.f6.error))}</Notice>
        )}
        {view.identity.promptKey && (
          <Notice color={colors.foregroundMuted}>{t(view.identity.promptKey)}</Notice>
        )}
        {view.identity.labelKey && view.identity.verifiedAt && (
          <Notice color={colors.foregroundMuted}>
            {t(view.identity.labelKey)} · {bindingTime(view.identity.verifiedAt, locale)}
          </Notice>
        )}
        {ch.kind === "active_local" && (
          <View style={{ gap: 6, padding: 14, borderRadius: 8, backgroundColor: colors.surface2 }}>
            <Text selectable style={{ fontFamily: "monospace", fontSize: 18, fontWeight: "700", color: colors.foreground }}>
              {ch.codeText}
            </Text>
            <Notice color={colors.foregroundMuted}>{t("expires", { time: countdown(ch.remainingSeconds) })}</Notice>
            <Notice color={colors.foregroundMuted}>{t("f6IdentitySendDm")}</Notice>
            <Actions compact={compact}>
              <Button colors={colors} label={t("copy")} disabled={false} onPress={() => copy(ch.codeText)} />
            </Actions>
          </View>
        )}
        {ch.kind === "active_remote" && (
          <View style={{ gap: 6, padding: 14, borderRadius: 8, backgroundColor: colors.surface2 }}>
            <Notice color={colors.foregroundMuted}>{t("expires", { time: countdown(ch.remainingSeconds) })}</Notice>
            <Notice color={colors.foregroundMuted}>{t("f6IdentitySendDm")}</Notice>
          </View>
        )}
        {ch.kind === "expired" && (
          <Notice color={colors.statusWarning}>{t(ch.messageKey)}</Notice>
        )}
        <Actions compact={compact}>
          <Button
            colors={colors}
            label={t(busy === "identityStart" ? "working" : view.identity.generateButton.labelKey)}
            disabled={view.identity.generateButton.disabled}
            onPress={handleStartIdentity}
          />
        </Actions>
      </View>

      {view.create.boundNoticeKey && (
        <Notice color={colors.statusSuccess}>{t(view.create.boundNoticeKey)}</Notice>
      )}

      {view.create.visible && (
        <View style={{ gap: 8 }}>
          <Actions compact={compact}>
            <Button
              colors={colors}
              kind="primary"
              label={t(view.create.labelKey)}
              disabled={view.create.disabled}
              onPress={handleCreateChat}
            />
          </Actions>
          {view.create.reasonCodes.map(code => (
            <Notice key={code} color={colors.foregroundMuted}>{t(errorKey(code))}</Notice>
          ))}
          {view.create.lastFailure && (
            <View style={{ gap: 4 }}>
              <Notice color={colors.statusDanger}>{t(view.create.lastFailure.titleKey)}</Notice>
              {view.create.lastFailure.code && (
                <Notice color={colors.statusDanger}>{t(errorKey(view.create.lastFailure.code))}</Notice>
              )}
              {view.create.lastFailure.retryNotBefore && (
                <Notice color={colors.statusWarning}>
                  {t("f6RetryAfter", { time: retryTime(view.create.lastFailure.retryNotBefore, locale) })}
                </Notice>
              )}
            </View>
          )}
        </View>
      )}

      {actionOrReadError && <Notice color={colors.statusDanger}>{t(errorKey(actionOrReadError))}</Notice>}

      {view.operations.map(item => (
        <View
          key={item.operation.id}
          style={{ gap: 8, padding: 14, borderRadius: 8, backgroundColor: colors.surface2 }}
        >
          <View
            style={{
              flexDirection: compact ? "column" : "row",
              alignItems: compact ? "stretch" : "center",
              justifyContent: "space-between",
              gap: 6,
            }}
          >
            <Text style={{ fontWeight: "600", color: colors.foreground }}>
              {agentNames.get(item.operation.agentId) ?? t("agentGone")} · {item.operation.name}
            </Text>
            <Notice
              color={
                item.operation.state === "needs_reconciliation"
                  ? colors.statusWarning
                  : colors.foregroundMuted
              }
            >
              {t(item.statusKey)}
            </Notice>
          </View>
          {item.previousAppKey && (
            <Notice color={colors.statusWarning}>{t(item.previousAppKey)}</Notice>
          )}
          {item.errorCode && (
            <Notice color={colors.statusDanger}>{t(errorKey(item.errorCode))}</Notice>
          )}
          {item.retryNotBefore && (
            <Notice color={colors.statusWarning}>
              {t("f6RetryAfter", { time: retryTime(item.retryNotBefore, locale) })}
            </Notice>
          )}
          {item.canCopyChatId && item.operation.chatId && (
            <Text selectable style={{ fontFamily: "monospace", color: colors.foreground }}>
              {t("chatId", { id: item.operation.chatId })}
            </Text>
          )}
          {(item.canCopyChatId || item.retryAction || item.canAbandon) && (
            <Actions compact={compact}>
              {item.canCopyChatId && item.operation.chatId && (
                <Button
                  colors={colors}
                  label={t("copy")}
                  disabled={false}
                  onPress={() => copy(item.operation.chatId!)}
                />
              )}
              {item.retryAction && (
                <Button
                  colors={colors}
                  kind="primary"
                  label={t(item.retryAction.labelKey)}
                  disabled={item.retryAction.disabled}
                  onPress={() => handleRetry(item.operation)}
                />
              )}
              {item.canAbandon && (
                <Button
                  colors={colors}
                  kind="danger"
                  label={t("f6Abandon")}
                  disabled={item.abandonDisabled}
                  onPress={() =>
                    setAbandonTarget({
                      operationId: item.operation.id,
                      revision: item.operation.revision,
                    })
                  }
                />
              )}
            </Actions>
          )}
        </View>
      ))}

      {abandonTarget && (
        <Confirmation
          colors={colors}
          compact={compact}
          title={t("f6Abandon")}
          body={t("f6AbandonBody")}
          confirm={t("f6Abandon")}
          onClose={() => setAbandonTarget(null)}
          onConfirm={() => {
            const target = abandonTarget;
            setAbandonTarget(null);
            handleAbandon(target);
          }}
        />
      )}
    </View>
  );
}
