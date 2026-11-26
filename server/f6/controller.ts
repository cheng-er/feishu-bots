import { randomUUID } from "node:crypto";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type {
  F6AbandonInput,
  F6AbandonOutput,
  F6CreateChatInput,
  F6CreateChatOutput,
  F6GetOutput,
  F6RetryInput,
  F6RetryOutput,
  F6StartIdentityOutput,
} from "../../shared/contracts.ts";
import type { GroupCreation, PluginState } from "../../shared/state.ts";
import { UserFacingError, type ErrorCode } from "../core/errors.ts";
import { attemptIdentityChallenge, issueIdentityChallenge, recordVerifiedIdentity, syncIdentityApp } from "../core/feishu-identity.ts";
import {
  abandonGroupCreation,
  inFlightGroupCreationForApp,
  markGroupCreationForReview,
  retryGroupCreation,
  startGroupCreation,
} from "../core/group-create.ts";
import type { GroupCreatePort, NormalizedMessage } from "../core/types.ts";
import { generateIdentityCode, hashIdentityCode } from "../pairing/identity-code.ts";
import { isConnectionError } from "../paseo/agents.ts";
import { within } from "../paseo/deadline.ts";
import type { StateStore } from "../store/state-store.ts";
import { hasF6Data, normalizeF6AppId, recoverStoreOnStart, syncAppSwitchOnDisk } from "./recovery.ts";
import { projectF6Read, projectOperationView } from "./view.ts";
import { createGroupWorker, type GroupWorkerClock, type GroupWorkerPort } from "./worker.ts";

const AGENT_LOOKUP_TIMEOUT_MS = 5000;

type RuntimeStateKind = "stopped" | "not_configured" | "starting" | "running" | "error";

type LiveSession = {
  generation: number;
  store: StateStore;
  channel: GroupCreatePort;
  port: GroupWorkerPort;
  appId: string;
  signal: AbortSignal;
};

class ReadOnlyOutcome {
  readonly operation: GroupCreation;
  constructor(operation: GroupCreation) {
    this.operation = operation;
  }
}

export interface F6ControllerDeps {
  fenceWrites?: boolean;
  clock: GroupWorkerClock;
  runtimeState(): RuntimeStateKind;
  runtimeCode(): ErrorCode | null;
  generation(): number;
  isLoaded(): boolean;
  isLive(): boolean;
  isStopping(): boolean;
  hasChannel(): boolean;
}

/** Coordinates F6 identity verification, group creation lifecycle, recovery, and RPC APIs. */
export function createF6Controller(deps: F6ControllerDeps) {
  let currentStore: StateStore | null = null;
  let currentAppId: string | null = null;
  let synced = false;
  let storeError: ErrorCode | null = null;
  let liveSession: LiveSession | null = null;
  let pendingResume: { generation: number; op: GroupCreation } | null = null;
  let stopAbort = new AbortController();

  const worker = createGroupWorker({
    clock: deps.clock,
    fenceWrites: deps.fenceWrites,
    isSessionCurrent(generation, store, appId) {
      return deps.isLive()
        && !deps.isStopping()
        && deps.generation() === generation
        && currentStore === store
        && liveSession?.generation === generation
        && currentAppId === appId;
    },
    onStoreError(code) {
      storeError = code;
    },
  });

  function requireLoadedForLocal(): StateStore {
    if (deps.isStopping() || deps.runtimeState() === "stopped") throw new UserFacingError("STOPPED");
    if (storeError !== null) throw new UserFacingError(storeError);
    if (!deps.isLoaded() || !synced || !currentStore) {
      if (deps.runtimeState() === "error" && deps.runtimeCode() !== null) {
        throw new UserFacingError(deps.runtimeCode()!);
      }
      throw new UserFacingError("STOPPED");
    }
    return currentStore;
  }

  function requireFeishuReady(): { store: StateStore; appId: string; session: LiveSession | null } {
    const store = requireLoadedForLocal();
    const state = deps.runtimeState();
    if (state !== "running" || !deps.isLive() || !liveSession || currentAppId === null) {
      if (state === "starting" && deps.hasChannel()) throw new UserFacingError("FEISHU_UNAVAILABLE");
      throw new UserFacingError(state === "not_configured" ? "NOT_CONFIGURED" : deps.runtimeCode() ?? "STOPPED");
    }
    return { store, appId: currentAppId, session: liveSession };
  }

  function requireReadyForAction(): LiveSession {
    const { session } = requireFeishuReady();
    if (!session || session.port.connected?.() === false) throw new UserFacingError("PASEO_UNAVAILABLE");
    return session;
  }

  function assertSessionFeishuReady(store: StateStore, appId: string) {
    if (deps.isStopping() || !deps.isLive() || currentStore !== store || currentAppId !== appId || !liveSession) {
      throw new UserFacingError("STOPPED");
    }
    const state = deps.runtimeState();
    if (state !== "running") {
      if (state === "starting" && deps.hasChannel()) throw new UserFacingError("FEISHU_UNAVAILABLE");
      throw new UserFacingError(state === "not_configured" ? "NOT_CONFIGURED" : deps.runtimeCode() ?? "STOPPED");
    }
  }

  function assertSessionActionReady(session: LiveSession) {
    if (
      deps.isStopping()
      || !deps.isLive()
      || deps.generation() !== session.generation
      || currentStore !== session.store
      || currentAppId !== session.appId
      || liveSession !== session
    ) {
      throw new UserFacingError("STOPPED");
    }
    const state = deps.runtimeState();
    if (state !== "running") {
      if (state === "starting" && deps.hasChannel()) throw new UserFacingError("FEISHU_UNAVAILABLE");
      throw new UserFacingError(state === "not_configured" ? "NOT_CONFIGURED" : deps.runtimeCode() ?? "STOPPED");
    }
    if (session.port.connected?.() === false) {
      throw new UserFacingError("PASEO_UNAVAILABLE");
    }
  }

  function canRetryNow(): boolean {
    if (deps.isStopping() || storeError !== null || !deps.isLoaded() || !synced) return false;
    if (deps.runtimeState() !== "running" || !deps.isLive() || !liveSession || currentAppId === null) return false;
    return liveSession.port.connected?.() !== false;
  }

  async function refreshAgentTitle(
    agentId: string,
    paseo: PluginHandlerContext["paseo"],
    session: LiveSession,
    rpcSignal: AbortSignal,
  ): Promise<string> {
    const signal = AbortSignal.any([session.signal, rpcSignal, stopAbort.signal]);
    if (signal.aborted || !deps.isLive() || deps.generation() !== session.generation) {
      throw new UserFacingError("STOPPED");
    }
    let response: Awaited<ReturnType<ReturnType<PluginHandlerContext["paseo"]["agents"]["ref"]>["refresh"]>>;
    try {
      response = await within(paseo.agents.ref(agentId).refresh(), AGENT_LOOKUP_TIMEOUT_MS, signal);
    } catch (error) {
      if (signal.aborted || !deps.isLive() || deps.generation() !== session.generation || deps.isStopping()) {
        throw new UserFacingError("STOPPED");
      }
      if (isConnectionError(error)) throw new UserFacingError("PASEO_UNAVAILABLE");
      throw error;
    }
    if (signal.aborted || !deps.isLive() || deps.generation() !== session.generation || deps.isStopping()) {
      throw new UserFacingError("STOPPED");
    }
    const agent = response?.agent;
    if (!agent || agent.archivedAt) throw new UserFacingError("AGENT_GONE");
    return agent.title ?? "";
  }

  function onSessionReset() {
    currentStore = null;
    currentAppId = null;
    synced = false;
    storeError = null;
    liveSession = null;
    pendingResume = null;
    stopAbort.abort();
    stopAbort = new AbortController();
  }

  async function onSessionStart(token: number, store: StateStore, rawAppId: string | null, current: () => boolean): Promise<void> {
    const targetAppId = normalizeF6AppId(rawAppId);
    currentStore = store;
    currentAppId = targetAppId;
    storeError = null;
    synced = false;
    pendingResume = null;

    const resumeOp = await recoverStoreOnStart(store, targetAppId, deps.clock.now(), current, deps.fenceWrites);
    if (!current()) return;
    synced = true;
    if (resumeOp) pendingResume = { generation: token, op: resumeOp };
  }

  function onSessionLive(
    token: number,
    store: StateStore,
    channel: GroupCreatePort,
    port: GroupWorkerPort,
    rawAppId: string,
    signal: AbortSignal,
  ) {
    const appId = normalizeF6AppId(rawAppId);
    if (deps.generation() !== token || !deps.isLive() || appId === null || currentStore !== store) return;
    const session: LiveSession = { generation: token, store, channel, port, appId, signal };
    liveSession = session;

    const resume = pendingResume;
    pendingResume = null;
    if (!resume || resume.generation !== token) return;
    const latest = store.get().groupCreations.find(op => op.id === resume.op.id);
    if (!latest || latest.state !== "checking_member" || latest.appId !== appId || latest.external === true) return;
    worker.launch(
      {
        generation: session.generation,
        store: session.store,
        channel: session.channel,
        port: session.port,
        appId: session.appId,
        sessionSignal: session.signal,
        operationId: latest.id,
        revision: latest.revision,
      },
      latest,
      { checkAgentFirst: true },
    );
  }

  async function onCredentialsChanged(root: string, rawAppId: string | null, store?: StateStore): Promise<void> {
    const targetAppId = normalizeF6AppId(rawAppId);
    currentAppId = targetAppId;
    liveSession = null;
    pendingResume = null;
    await syncAppSwitchOnDisk(root, targetAppId, deps.clock.now(), store);
  }

  function stop(): Promise<unknown> {
    liveSession = null;
    pendingResume = null;
    stopAbort.abort();
    return worker.stop();
  }

  function handleInboundIdentity(
    draft: PluginState,
    rawAppId: string,
    message: Pick<NormalizedMessage, "text" | "chatType" | "senderType" | "senderOpenId">,
    now: string,
  ): boolean {
    const appId = normalizeF6AppId(rawAppId);
    if (appId === null) return false;
    const result = attemptIdentityChallenge(draft, appId, message, now, hashIdentityCode);
    if (result.state !== draft) Object.assign(draft, result.state);
    return result.consumed;
  }

  function onF1Paired(draft: PluginState, rawAppId: string, openId: string, now: string) {
    const appId = normalizeF6AppId(rawAppId);
    if (appId === null) return;
    const base = !hasF6Data(draft) ? syncIdentityApp(draft, appId) : draft;
    Object.assign(draft, recordVerifiedIdentity(base, appId, openId, now));
  }

  function onBotRemoved(draft: PluginState, rawAppId: string, chatId: string, now: string): string | null {
    const appId = normalizeF6AppId(rawAppId);
    if (appId === null) return null;
    const active = inFlightGroupCreationForApp(draft, appId);
    if (!active || active.chatId !== chatId || active.state !== "checking_member") return null;
    const review = markGroupCreationForReview(
      draft,
      { operationId: active.id, revision: active.revision },
      "F6_MEMBER_UNCONFIRMED",
      now,
    );
    if (review.kind !== "updated") return null;
    Object.assign(draft, review.state);
    return active.id;
  }

  function cancelOperation(operationId: string) {
    worker.cancel(operationId);
  }

  const api = {
    get(): Omit<Extract<F6GetOutput, { ok: true }>, "ok"> {
      const store = requireLoadedForLocal();
      return projectF6Read(store.get(), currentAppId, canRetryNow(), deps.clock.now());
    },

    async startIdentity(): Promise<Omit<Extract<F6StartIdentityOutput, { ok: true }>, "ok">> {
      const { store, appId } = requireFeishuReady();
      const token = deps.generation();
      const generated = generateIdentityCode(appId);
      const saved = await store.update(draft => {
        assertSessionFeishuReady(store, appId);
        const now = deps.clock.now();
        const base = !hasF6Data(draft) ? syncIdentityApp(draft, appId) : draft;
        Object.assign(draft, issueIdentityChallenge(base, appId, { id: generated.id, codeHash: generated.codeHash }, now));
      }, deps.fenceWrites ? () => { assertSessionFeishuReady(store, appId); if (deps.generation() !== token) throw new UserFacingError("STOPPED"); } : undefined);
      return {
        challengeId: generated.id,
        codeText: generated.codeText,
        expiresAt: saved.feishuIdentityChallenge!.expiresAt,
      };
    },

    async create(
      input: F6CreateChatInput,
      paseo: PluginHandlerContext["paseo"],
      rpcSignal: AbortSignal,
    ): Promise<Omit<Extract<F6CreateChatOutput, { ok: true }>, "ok">> {
      const initialSession = requireReadyForAction();
      const title = await refreshAgentTitle(input.agentId, paseo, initialSession, rpcSignal);
      const session = requireReadyForAction();
      if (session.generation !== initialSession.generation || session.store !== initialSession.store) {
        throw new UserFacingError("STOPPED");
      }

      const operationId = randomUUID();
      let startedOp: GroupCreation | null = null;
      let savedState: PluginState;
      try {
        savedState = await session.store.update(draft => {
          assertSessionActionReady(session);
          const base = !hasF6Data(draft) ? syncIdentityApp(draft, session.appId) : draft;
          const change = startGroupCreation(base, {
            appId: session.appId,
            agentId: input.agentId,
            title,
            operationId,
            previousOperationId: input.previousOperationId,
          }, deps.clock.now());
          if (change.kind === "rejected") throw new UserFacingError(change.code);
          if (change.kind === "existing") throw new ReadOnlyOutcome(change.operation);
          Object.assign(draft, change.state);
          startedOp = change.operation;
        }, deps.fenceWrites ? () => assertSessionActionReady(session) : undefined);
      } catch (error) {
        if (error instanceof ReadOnlyOutcome) {
          return {
            operation: projectOperationView(
              session.store.get(),
              error.operation,
              currentAppId,
              canRetryNow(),
              deps.clock.now(),
            ),
          };
        }
        throw error;
      }

      const op = startedOp!;
      if (
        deps.isLive()
        && !deps.isStopping()
        && deps.generation() === session.generation
        && currentStore === session.store
        && currentAppId === session.appId
      ) {
        worker.launch(
          {
            generation: session.generation,
            store: session.store,
            channel: session.channel,
            port: session.port,
            appId: session.appId,
            sessionSignal: session.signal,
            operationId: op.id,
            revision: op.revision,
          },
          op,
        );
      }

      return {
        operation: projectOperationView(savedState, op, currentAppId, canRetryNow(), deps.clock.now()),
      };
    },

    async retry(input: F6RetryInput): Promise<Omit<Extract<F6RetryOutput, { ok: true }>, "ok">> {
      const session = requireReadyForAction();
      let startedOp: GroupCreation | null = null;
      let savedState: PluginState;
      try {
        savedState = await session.store.update(draft => {
          assertSessionActionReady(session);
          const change = retryGroupCreation(draft, input, deps.clock.now());
          if (change.kind === "rejected") throw new UserFacingError(change.code);
          if (change.kind === "existing") throw new ReadOnlyOutcome(change.operation);
          Object.assign(draft, change.state);
          startedOp = change.operation;
        }, deps.fenceWrites ? () => assertSessionActionReady(session) : undefined);
      } catch (error) {
        if (error instanceof ReadOnlyOutcome) {
          return {
            operation: projectOperationView(
              session.store.get(),
              error.operation,
              currentAppId,
              canRetryNow(),
              deps.clock.now(),
            ),
          };
        }
        throw error;
      }

      const op = startedOp!;
      if (
        deps.isLive()
        && !deps.isStopping()
        && deps.generation() === session.generation
        && currentStore === session.store
        && currentAppId === session.appId
      ) {
        worker.launch(
          {
            generation: session.generation,
            store: session.store,
            channel: session.channel,
            port: session.port,
            appId: session.appId,
            sessionSignal: session.signal,
            operationId: op.id,
            revision: op.revision,
          },
          op,
          { checkAgentFirst: op.state === "checking_member" },
        );
      }

      return {
        operation: projectOperationView(savedState, op, currentAppId, canRetryNow(), deps.clock.now()),
      };
    },

    async abandon(input: F6AbandonInput): Promise<Omit<Extract<F6AbandonOutput, { ok: true }>, "ok">> {
      const store = requireLoadedForLocal();
      const token = deps.generation();
      let updatedOp: GroupCreation | null = null;
      let savedState: PluginState;
      try {
        savedState = await store.update(draft => {
          if (deps.isStopping() || deps.runtimeState() === "stopped" || currentStore !== store) {
            throw new UserFacingError("STOPPED");
          }
          const change = abandonGroupCreation(draft, input, deps.clock.now());
          if (change.kind === "rejected") throw new UserFacingError(change.code);
          if (change.kind === "existing") throw new ReadOnlyOutcome(change.operation);
          Object.assign(draft, change.state);
          updatedOp = change.operation;
        }, deps.fenceWrites ? () => {
          if (deps.isStopping() || deps.runtimeState() === "stopped" || currentStore !== store || deps.generation() !== token) throw new UserFacingError("STOPPED");
        } : undefined);
      } catch (error) {
        if (error instanceof ReadOnlyOutcome) {
          return {
            operation: projectOperationView(
              store.get(),
              error.operation,
              currentAppId,
              canRetryNow(),
              deps.clock.now(),
            ),
          };
        }
        throw error;
      }

      return {
        operation: projectOperationView(savedState, updatedOp!, currentAppId, canRetryNow(), deps.clock.now()),
      };
    },
  };

  return {
    api,
    onSessionReset,
    onSessionStart,
    onSessionLive,
    onCredentialsChanged,
    stop,
    handleInboundIdentity,
    onF1Paired,
    onBotRemoved,
    cancelOperation,
  };
}
