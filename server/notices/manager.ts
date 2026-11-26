import { createHash, randomBytes } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
  G_CAPABILITIES_MAX_BYTES,
  G_CAPABILITIES_PATH,
  gEventSchema,
  gInputFingerprint,
  GNotifyInputSchema,
  parseGCapabilities,
  parseGEvent,
  type GCapabilitiesV1,
  type GNotifyInput,
  type GOperationResult,
} from "../../shared/g-common.ts";
import type { ErrorCode } from "../../shared/errors.ts";
import {
  GEventProbeSchema,
  G_NOTICE_CLAIM_RETRIES,
  G_NOTICE_CLOSE_BUDGET_MS,
  G_NOTICE_EVENT_TYPE,
  G_NOTICE_MAX_PENDING,
  G_NOTICE_MAX_RETRY_MS,
  G_NOTICE_RETENTION_MS,
  G_NOTICE_RETRY_BUDGET,
  GNoticePayloadSchema,
  emptyNoticeData,
  type GEventBindingTarget,
  type GEventConsumption,
  type GEventConsumer,
  type GEventDelivery,
  type GNoticeData,
  type GNoticeQueueItem,
  type GSlotBindingResolver,
} from "../../shared/g-events.ts";
import type { Binding } from "../../shared/state.ts";
import type { SendResult } from "../core/types.ts";
import { backoff } from "../core/backoff.ts";
import { UserFacingError } from "../core/errors.ts";
import { renderReply } from "../core/render.ts";
import { logDiagnostic } from "../diag/log.ts";
import { adoptClaimedFile, ensureEventInbox, claimEventFile, hasRetryClaim, listClaimedFiles, listEventFiles, NoticeStore,
  type ClaimedEvent } from "../store/event-inbox.ts";
import { enqueueNotice, findEventJournal, findRequest, pruneEventJournal, pruneRequests, settleEvicted,
  type NoticeScope } from "./queue.ts";

export interface GNoticeChannelPort {
  sendCard(chatId: string, card: object, uuid: string): Promise<SendResult>;
  // The Feishu channel exposes F7's request-level guard. G6 reuses it so the
  // final App/binding/group/cancellation check runs in the same synchronous
  // segment as the wire dispatch.
  sendF7Card?(chatId: string, card: object, uuid: string, beforePost: () => boolean): Promise<
    | { kind: "cancelled_before_post" }
    | { kind: "not_dispatched"; result: SendResult }
    | { kind: "dispatched"; result: SendResult }
  >;
}

export type NoticeSessionSnapshot =
  | { kind: "stopped" }
  | { kind: "not_configured" }
  | { kind: "unavailable" }
  | { kind: "ready"; appId: string; generation: number; source: GNoticeChannelPort; bindings: readonly Binding[] };

export type NoticeToolCall = {
  agentId: string;
  background: boolean;
  input: GNotifyInput;
  signal?: AbortSignal;
};

export interface NoticeManager {
  approved(agentId: string): boolean;
  ready(): Promise<void>;
  submitTool(call: NoticeToolCall): Promise<GOperationResult>;
  kick(): void;
  resume(): Promise<void>;
  suspend(): Promise<void>;
  close(budgetMs?: number): Promise<void>;
  closeAndDrain(): Promise<void>;
  scan(): Promise<void>;
  counts(): { items: number; requests: number; events: number };
}

export interface NoticeManagerDeps {
  root: string;
  /** Fixed role agents run in the background; legacy agents retain the foreground rule. */
  allowBackground?: boolean;
  /** Role stores retain their application lease until guarded writes settle. */
  fenceWrites?: boolean;
  clock: { now(): string; setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
  readSession(): NoticeSessionSnapshot;
  store?: NoticeStore;
  random?: () => string;
  consumers?: readonly GEventConsumer[];
  resolveSlot?: GSlotBindingResolver;
  declaration?: () => GCapabilitiesV1 | null;
  pollMs?: number;
  maxPending?: number;
  retryBudget?: number;
}

type Rejected = Extract<GOperationResult, { status: "rejected" }>;
type DeliveryResult = { result: "confirmed" | "rejected" | "uncertain"; code: ErrorCode | null; retryAfterMs: number | null };
type DeliveryOutcome =
  | { kind: "done"; result: DeliveryResult }
  | { kind: "retry"; delayMs: number; attempts: number }
  | { kind: "wait"; delayMs: number };

const STOPPED = { status: "rejected", code: "STOPPED", retryAfterMs: null } as const;
const INTERNAL = { status: "rejected", code: "INTERNAL", retryAfterMs: null } as const;
const UNAUTHORIZED = { status: "rejected", code: "G_NOT_AUTHORIZED", retryAfterMs: null } as const;
const UNAVAILABLE = { status: "rejected", code: "FEISHU_UNAVAILABLE", retryAfterMs: null } as const;
const BUSY = { status: "rejected", code: "G_BUSY", retryAfterMs: null } as const;
const INVALID = { status: "rejected", code: "G_INVALID_DATA", retryAfterMs: null } as const;

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function rejected(code: ErrorCode): Rejected {
  return { status: "rejected", code: code as Rejected["code"], retryAfterMs: null };
}

function requestResult(request: { result: "queued" | "confirmed" | "rejected" | "uncertain"; code: ErrorCode | null;
  retryAfterMs: number | null }): GOperationResult {
  switch (request.result) {
    case "queued": return { status: "queued" };
    case "confirmed": return { status: "confirmed" };
    case "uncertain": return { status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null };
    case "rejected": return {
      status: "rejected", code: (request.code ?? "INTERNAL") as Rejected["code"], retryAfterMs: request.retryAfterMs,
    };
  }
}

function exactBinding(bindings: readonly Binding[], expected: { agentId: string; chatId: string; boundAt: string }):
  Binding | undefined {
  return bindings.find(binding => binding.agentId === expected.agentId && binding.chatId === expected.chatId &&
    binding.boundAt === expected.boundAt);
}

function validTarget(value: GEventBindingTarget | null): GEventBindingTarget | null {
  if (!value) return null;
  const fields = [value.agentId, value.chatId, value.boundAt];
  if (!fields.every(field => typeof field === "string" && field.length > 0 && field.length <= 128)) return null;
  if (value.bindingId !== null && (typeof value.bindingId !== "string" || value.bindingId.length > 24)) return null;
  if (value.appId !== undefined && !/^cli_[A-Za-z0-9]{1,60}$/.test(value.appId)) return null;
  if (value.revision !== undefined && (!Number.isInteger(value.revision) || value.revision < 0)) return null;
  return value;
}

type ResolvedTarget = { target: GEventDelivery["target"]; binding: GEventBindingTarget | null };

function sameResolved(expected: ResolvedTarget, current: ResolvedTarget): boolean {
  if (expected.target.kind !== current.target.kind) return false;
  if (expected.target.kind === "binding" && current.target.kind === "binding" &&
      expected.target.bindingId !== current.target.bindingId) return false;
  if (expected.target.kind === "slot" && current.target.kind === "slot" &&
      expected.target.slotId !== current.target.slotId) return false;
  const left = expected.binding;
  const right = current.binding;
  if (!left || !right) return left === right;
  if (left.agentId !== right.agentId || left.chatId !== right.chatId || left.boundAt !== right.boundAt) return false;
  if (left.revision !== undefined && left.revision !== right.revision) return false;
  if (left.appId !== undefined && left.appId !== right.appId) return false;
  return true;
}

function expectedResolved(item: GNoticeQueueItem, declaration: GCapabilitiesV1): ResolvedTarget | null {
  const meta = item.event!;
  let target: GEventDelivery["target"] | null = null;
  if (meta.slotId) {
    target = { kind: "slot", slotId: meta.slotId };
  } else {
    const producer = declaration.producers.find(entry => entry.producerId === meta.producerId);
    const destination = producer?.destinations.find(entry =>
      entry.destinationAlias === meta.destinationAlias && entry.type === meta.type);
    if (destination && "bindingId" in destination.target) {
      target = { kind: "binding", bindingId: destination.target.bindingId };
    }
  }
  if (!target) return null;
  return {
    target,
    binding: {
      bindingId: null,
      agentId: item.agentId,
      chatId: item.chatId,
      boundAt: item.boundAt,
      ...(meta.revision === undefined ? {} : { revision: meta.revision }),
      ...(meta.targetAppId === undefined ? {} : { appId: meta.targetAppId }),
    },
  };
}

async function readDeclaration(root: string, signal: AbortSignal) {
  if (!isAbsolute(root)) return { status: "invalid" as const };
  const path = join(root, ...G_CAPABILITIES_PATH.split("/"));
  try {
    const before = await lstat(path, { bigint: true });
    if (signal.aborted || !before.isFile() || before.isSymbolicLink() ||
        before.size > BigInt(G_CAPABILITIES_MAX_BYTES)) {
      return { status: "invalid" as const };
    }
    const raw = await readFile(path, "utf8");
    if (signal.aborted) return { status: "invalid" as const };
    return parseGCapabilities(raw);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { status: "disabled" as const };
    throw error;
  }
}

function noticeUuid(item: GNoticeQueueItem): string {
  return "g6:" + sha256(JSON.stringify([item.appId, item.agentId, item.chatId, item.boundAt, item.origin,
    item.originId])).slice(0, 40);
}

function eventKeyDigest(key: string): string {
  if (!key.trimStart().startsWith("[")) return key;
  try {
    const parts = JSON.parse(key);
    if (Array.isArray(parts) && parts.length === 3 && parts.every(value => typeof value === "string")) {
      return sha256(JSON.stringify(parts));
    }
  } catch {
    // Unrecognized legacy keys still retain their journal entry.
  }
  return key;
}

function findJournal(data: GNoticeData, key: string) {
  return findEventJournal(data, key) ?? data.events.find(entry => eventKeyDigest(entry.key) === key);
}

export function createNoticeManager(deps: NoticeManagerDeps): NoticeManager {
  const clock = deps.clock;
  const random = deps.random ?? (() => randomBytes(16).toString("hex"));
  const pollMs = deps.pollMs ?? 5000;
  const maxPending = deps.maxPending ?? G_NOTICE_MAX_PENDING;
  const retryBudget = deps.retryBudget ?? G_NOTICE_RETRY_BUDGET;
  const consumers = deps.consumers ?? [];
  const declarationLoader = new AbortController();

  let store: NoticeStore | null = deps.store ?? null;
  let declared: GCapabilitiesV1 | null = null;
  let loadPromise: Promise<void> | null = null;
  let resumed = false;
  let resumeGeneration = 0;
  let suspended = true;
  let closed = false;
  let broken = false;
  let loop: Promise<void> | null = null;
  let scanning: Promise<void> | null = null;
  let retiringStore: NoticeStore | null = null;
  let draining: Promise<void> | null = null;
  let pollTimer: unknown;
  let wakeTimer: unknown;
  let scanCursor: string | null = null;
  let claimCursor: string | null = null;

  function declaration(): GCapabilitiesV1 | null {
    return deps.declaration ? deps.declaration() : declared;
  }

  async function loadDeclaration() {
    if (deps.declaration) {
      declared = deps.declaration();
      return;
    }
    try {
      const result = await readDeclaration(deps.root, declarationLoader.signal);
      if (declarationLoader.signal.aborted) return;
      if (result.status === "loaded") declared = result.declaration;
      else if (result.status === "invalid") logDiagnostic("G_CONFIG_INVALID", { operation: "loadCapabilities" });
    } catch {
      if (!declarationLoader.signal.aborted) logDiagnostic("G_CONFIG_INVALID", { operation: "loadCapabilities" });
    } finally {
      if (resumed && declaration()) {
        schedulePoll();
        kick();
      }
    }
  }
  function ensureDeclaration(): Promise<void> {
    if (!loadPromise) loadPromise = loadDeclaration();
    return loadPromise;
  }

  function approved(agentId: string): boolean {
    void ensureDeclaration();
    const current = declaration();
    const session = deps.readSession();
    if (!current || session.kind !== "ready") return false;
    if (current.appId !== session.appId) return false;
    for (const binding of current.bindings) {
      if (binding.agentId !== agentId) continue;
      if (!current.capabilities.some(grant =>
        grant.bindingId === binding.bindingId && grant.capability === "notify")) continue;
      if (exactBinding(session.bindings, binding)) return true;
    }
    return false;
  }

  function nowMs(): number {
    return Date.parse(clock.now());
  }

  function isoAfter(delayMs: number): string {
    return new Date(nowMs() + delayMs).toISOString();
  }

  function clearTimer(handle: unknown) {
    if (handle !== undefined) clock.clearTimeout(handle);
  }

  function clearPoll() {
    clearTimer(pollTimer);
    pollTimer = undefined;
  }

  function clearWake() {
    clearTimer(wakeTimer);
    wakeTimer = undefined;
  }

  function schedulePoll() {
    if (closed || suspended || pollTimer !== undefined || !declaration()) return;
    pollTimer = clock.setTimeout(() => {
      pollTimer = undefined;
      void scan().finally(() => schedulePoll());
    }, pollMs);
  }

  function scheduleWake(delayMs: number) {
    if (closed || suspended) return;
    clearWake();
    wakeTimer = clock.setTimeout(() => {
      wakeTimer = undefined;
      kick();
    }, Math.max(0, delayMs));
  }

  function scheduleNext(data: GNoticeData) {
    const now = nowMs();
    const pending = data.items.filter(item => item.status === "pending");
    if (pending.length === 0) return;
    const next = Math.min(...pending.map(item => Date.parse(item.nextAt)));
    scheduleWake(Math.max(0, next - now));
  }

  async function migrateLegacyEventKeys(): Promise<boolean> {
    if (!store) return false;
    const generation = resumeGeneration;
    const current = () => generation === resumeGeneration && !closed && !suspended;
    let snapshot: GNoticeData;
    try {
      snapshot = store.get();
    } catch {
      logDiagnostic("INTERNAL", { operation: "notices.migrate" });
      return false;
    }
    if (!snapshot.events.some(entry => eventKeyDigest(entry.key) !== entry.key)) return true;
    try {
      await store.update(draft => {
        if (!current()) throw new UserFacingError("STOPPED");
        const migrated = new Map(draft.events.filter(entry => eventKeyDigest(entry.key) === entry.key)
          .map(entry => [entry.key, entry]));
        for (const entry of draft.events) {
          const key = eventKeyDigest(entry.key);
          if (!migrated.has(key)) migrated.set(key, { ...entry, key });
        }
        draft.events = [...migrated.values()];
      });
    } catch {
      if (current()) logDiagnostic("INTERNAL", { operation: "notices.migrate" });
    }
    return current();
  }

  async function recover(current: () => boolean) {
    if (!store) return;
    const data = store.get();
    const sending = data.items.filter(item => item.status === "sending");
    if (sending.length === 0) return;
    let recovered = 0;
    await store.update(draft => {
      if (!current()) throw new UserFacingError("STOPPED");
      const lost = draft.items.filter(item => item.status === "sending");
      recovered = lost.length;
      draft.items = draft.items.filter(item => item.status !== "sending");
      for (const item of lost) {
        if (item.origin !== "tool") continue;
        const request = findRequest(draft, item, item.originId);
        if (!request) continue;
        request.result = "uncertain";
        request.code = "SEND_UNCERTAIN";
        request.retryAfterMs = null;
      }
    });
    if (current()) logDiagnostic("SEND_UNCERTAIN", { operation: "notices.recover", count: recovered });
  }

  function eventTargetDeclared(current: GCapabilitiesV1, item: GNoticeQueueItem): boolean {
    const meta = item.event;
    if (!meta) return false;
    const producer = current.producers.find(entry => entry.producerId === meta.producerId);
    const destination = producer?.destinations.find(entry =>
      entry.destinationAlias === meta.destinationAlias && entry.type === meta.type);
    if (!destination) return false;
    const target = destination.target;
    if ("bindingId" in target) {
      const binding = current.bindings.find(entry => entry.bindingId === target.bindingId);
      return !!binding && binding.agentId === item.agentId && binding.chatId === item.chatId &&
        binding.boundAt === item.boundAt;
    }
    return current.roleSlots.some(entry => entry.slotId === target.slotId);
  }

  function authorize(item: GNoticeQueueItem, session: Extract<NoticeSessionSnapshot, { kind: "ready" }>):
    ErrorCode | null {
    if (item.appId !== session.appId) return "G_NOT_AUTHORIZED";
    if (!exactBinding(session.bindings, item)) return "G_NOT_AUTHORIZED";
    const current = declaration();
    if (item.origin === "event") {
      if (!item.event || Date.parse(item.event.expiresAt) <= nowMs()) return "G_INVALID_DATA";
      if (!current || current.appId !== session.appId) return "G_NOT_AUTHORIZED";
      if (!eventTargetDeclared(current, item)) return "G_NOT_AUTHORIZED";
      const expected = expectedResolved(item, current);
      const resolved = expected ? resolveTarget(current, item.event, session) : null;
      if (!expected || !resolved || !sameResolved(expected, resolved)) return "G_NOT_AUTHORIZED";
      return null;
    }
    if (!current || current.appId !== session.appId) return "G_NOT_AUTHORIZED";
    const binding = current.bindings.find(entry =>
      entry.agentId === item.agentId && entry.chatId === item.chatId && entry.boundAt === item.boundAt);
    if (!binding) return "G_NOT_AUTHORIZED";
    if (!current.capabilities.some(grant =>
      grant.bindingId === binding.bindingId && grant.capability === "notify")) return "G_NOT_AUTHORIZED";
    return null;
  }

  type ClaimAttempt =
    | { kind: "claimed"; item: GNoticeQueueItem }
    | { kind: "missing" }
    | { kind: "error" };

  async function claim(id: string): Promise<ClaimAttempt> {
    if (!store) return { kind: "missing" };
    let claimed: GNoticeQueueItem | null = null;
    try {
      await store.update(draft => {
        const item = draft.items.find(row => row.id === id && row.status === "pending");
        if (!item) return;
        item.status = "sending";
        claimed = { ...item };
      });
    } catch {
      return { kind: "error" };
    }
    return claimed ? { kind: "claimed", item: claimed } : { kind: "missing" };
  }

  async function settle(item: GNoticeQueueItem, result: DeliveryResult): Promise<boolean> {
    if (!store || closed) return false;
    try {
      await store.update(draft => {
        draft.items = draft.items.filter(row => row.id !== item.id);
        if (item.origin !== "tool") return;
        const request = findRequest(draft, item, item.originId);
        if (!request) return;
        request.result = result.result;
        request.code = result.code;
        request.retryAfterMs = result.retryAfterMs;
        request.expiresAt = isoAfter(G_NOTICE_RETENTION_MS);
      });
      return true;
    } catch {
      if (!closed) logDiagnostic("INTERNAL", { operation: "notices.settle" });
      return false;
    }
  }

  async function reschedule(item: GNoticeQueueItem, delayMs: number, attempts: number) {
    if (!store) return;
    try {
      await store.update(draft => {
        const row = draft.items.find(entry => entry.id === item.id);
        if (!row) return;
        row.status = "pending";
        row.attempts = attempts;
        row.nextAt = isoAfter(delayMs);
      });
      scheduleWake(delayMs);
    } catch {
      if (!closed) logDiagnostic("INTERNAL", { operation: "notices.retry" });
    }
  }

  function prePostFailure(item: GNoticeQueueItem,
    pinned: Extract<NoticeSessionSnapshot, { kind: "ready" }>): ErrorCode | null {
    if (closed || suspended) return "STOPPED";
    const current = deps.readSession();
    if (current.kind === "stopped") return "STOPPED";
    if (current.kind === "not_configured") return "NOT_CONFIGURED";
    if (current.kind === "unavailable") return "FEISHU_UNAVAILABLE";
    if (current.generation !== pinned.generation) return "G_NOT_AUTHORIZED";
    if (current.appId !== item.appId) return "G_NOT_AUTHORIZED";
    if (!exactBinding(current.bindings, item)) return "G_NOT_AUTHORIZED";
    return authorize(item, current);
  }

  function retryDelay(item: GNoticeQueueItem, requested: number | null): number {
    if (requested !== null && Number.isFinite(requested) && requested >= 0) {
      return Math.min(Math.ceil(requested), G_NOTICE_MAX_RETRY_MS);
    }
    return backoff(item.attempts);
  }

  async function sendOnce(item: GNoticeQueueItem, session: Extract<NoticeSessionSnapshot, { kind: "ready" }>,
    failure: ErrorCode | null): Promise<DeliveryOutcome> {
    if (failure) return { kind: "done", result: { result: "rejected", code: failure, retryAfterMs: null } };
    if (closed || suspended) return { kind: "wait", delayMs: 0 };
    const card = renderReply(item.text)[0];
    const uuid = noticeUuid(item);
    let raw: SendResult;
    let guardFailure: ErrorCode | null = null;
    try {
      if (typeof session.source.sendF7Card === "function") {
        const wire = await session.source.sendF7Card(item.chatId, card, uuid, () => {
          guardFailure = prePostFailure(item, session);
          return guardFailure === null;
        });
        if (wire.kind === "cancelled_before_post") {
          return { kind: "done", result: {
            result: "rejected", code: guardFailure ?? "STOPPED", retryAfterMs: null,
          } };
        }
        raw = wire.result;
      } else {
        const guard = prePostFailure(item, session);
        if (guard) return { kind: "done", result: { result: "rejected", code: guard, retryAfterMs: null } };
        raw = await session.source.sendCard(item.chatId, card, uuid);
      }
    } catch {
      raw = { kind: "unknown" };
    }
    if (closed || suspended) {
      return { kind: "done", result: { result: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null } };
    }
    const after = deps.readSession();
    if (after.kind !== "ready" || after.appId !== session.appId || after.generation !== session.generation) {
      return { kind: "done", result: { result: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null } };
    }
    if (raw.kind === "sent") {
      return { kind: "done", result: { result: "confirmed", code: null, retryAfterMs: null } };
    }
    if (raw.kind === "rejected") {
      return { kind: "done", result: { result: "rejected", code: "FEISHU_REJECTED", retryAfterMs: null } };
    }
    if (raw.kind === "rate_limited") {
      const attempts = item.attempts + 1;
      if (attempts >= retryBudget) {
        return { kind: "done", result: { result: "rejected", code: "FEISHU_RATE_LIMIT", retryAfterMs: null } };
      }
      return { kind: "retry", delayMs: retryDelay(item, raw.retryAfterMs), attempts };
    }
    return { kind: "done", result: { result: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null } };
  }

  async function runLoop() {
    let claimFailures = 0;
    while (!closed && !suspended) {
      if (!store) return;
      const session = deps.readSession();
      const now = nowMs();
      const data = store.get();
      const item = data.items
        .filter(row => row.status === "pending" && Date.parse(row.nextAt) <= now)
        .sort((left, right) => left.seq - right.seq)[0];
      if (!item) {
        scheduleNext(data);
        return;
      }
      if (session.kind !== "ready") {
        scheduleWake(pollMs);
        return;
      }
      const failure = authorize(item, session);
      if (failure) {
        if (!await settle(item, { result: "rejected", code: failure, retryAfterMs: null })) {
          scheduleWake(backoff(claimFailures));
          return;
        }
        continue;
      }
      const attempt = await claim(item.id);
      if (attempt.kind === "error") {
        claimFailures++;
        logDiagnostic("INTERNAL", { operation: "notices.claim" });
        if (claimFailures >= G_NOTICE_CLAIM_RETRIES) {
          scheduleWake(backoff(0));
          return;
        }
        continue;
      }
      claimFailures = 0;
      if (attempt.kind === "missing") continue;
      const claimed = attempt.item;
      const outcome = await sendOnce(claimed, session, authorize(claimed, session));
      if (outcome.kind === "done") {
        if (!await settle(claimed, outcome.result)) {
          scheduleWake(backoff(0));
          return;
        }
      } else if (outcome.kind === "retry") {
        await reschedule(claimed, outcome.delayMs, outcome.attempts);
      } else {
        await reschedule(claimed, outcome.delayMs, claimed.attempts);
      }
    }
  }

  function kick() {
    if (closed || suspended || loop) return;
    loop = runLoop().catch(() => {
      if (!closed) logDiagnostic("INTERNAL", { operation: "notices.send" });
    }).finally(() => { loop = null; });
  }

  function resolveTarget(declaration: GCapabilitiesV1, event: {
    producerId: string; destinationAlias: string; type: string;
  }, session: Extract<NoticeSessionSnapshot, { kind: "ready" }>):
    { target: GEventDelivery["target"]; binding: GEventBindingTarget | null } | null {
    const producer = declaration.producers.find(entry => entry.producerId === event.producerId);
    const destination = producer?.destinations.find(entry =>
      entry.destinationAlias === event.destinationAlias && entry.type === event.type);
    if (!destination) return null;
    const target = destination.target;
    if ("bindingId" in target) {
      const declaredBinding = declaration.bindings.find(entry => entry.bindingId === target.bindingId);
      if (!declaredBinding) return null;
      const binding = exactBinding(session.bindings, declaredBinding);
      if (!binding) return null;
      return {
        target: { kind: "binding", bindingId: declaredBinding.bindingId },
        binding: { bindingId: declaredBinding.bindingId, agentId: binding.agentId, chatId: binding.chatId,
          boundAt: binding.boundAt },
      };
    }
    const slot = declaration.roleSlots.find(entry => entry.slotId === target.slotId);
    if (!slot) return null;
    const resolved = validTarget(deps.resolveSlot?.(slot.slotId) ?? null);
    if (resolved?.appId !== undefined && resolved.appId !== session.appId) return null;
    const binding = resolved ? exactBinding(session.bindings, resolved) : undefined;
    return {
      target: { kind: "slot", slotId: slot.slotId },
      binding: binding ? { bindingId: resolved!.bindingId, agentId: binding.agentId, chatId: binding.chatId,
        boundAt: binding.boundAt,
        ...(resolved!.appId === undefined ? {} : { appId: resolved!.appId }),
        ...(resolved!.revision === undefined ? {} : { revision: resolved!.revision }) } : null,
    };
  }

  async function commitEventNotice(key: string, expiresAt: string, item: Omit<GNoticeQueueItem, "seq">):
    Promise<"queued" | "duplicate" | "busy" | "error"> {
    if (!store) return "error";
    const box: { outcome: "queued" | "duplicate" | "busy"; evicted: GNoticeQueueItem | null } = {
      outcome: "busy", evicted: null,
    };
    try {
      await store.update(draft => {
        if (closed || suspended) {
          box.outcome = "busy";
          return;
        }
        if (findJournal(draft, key)) {
          box.outcome = "duplicate";
          return;
        }
        if (!pruneEventJournal(draft, nowMs())) return;
        const enqueued = enqueueNotice(draft, item, maxPending);
        if (!enqueued.ok) return;
        settleEvicted(draft, enqueued.evicted);
        box.evicted = enqueued.evicted;
        draft.events.push({ key, expiresAt, status: "settled", startedAt: clock.now() });
        box.outcome = "queued";
      });
    } catch {
      return "error";
    }
    if (box.evicted) logDiagnostic("G_BUSY", { operation: "notices.evict" });
    if (box.outcome === "queued") kick();
    return box.outcome;
  }

  async function reserveJournal(key: string, expiresAt: string, claimName: string):
    Promise<"reserved" | "duplicate" | "busy" | "error"> {
    if (!store) return "error";
    const box: { outcome: "reserved" | "duplicate" | "busy" } = { outcome: "busy" };
    try {
      await store.update(draft => {
        if (closed || suspended) {
          box.outcome = "busy";
          return;
        }
        if (findJournal(draft, key)) {
          box.outcome = "duplicate";
          return;
        }
        if (!pruneEventJournal(draft, nowMs())) return;
        draft.events.push({ key, expiresAt, status: "processing", startedAt: clock.now(), claimName });
        box.outcome = "reserved";
      });
    } catch {
      return "error";
    }
    return box.outcome;
  }

  async function settleJournal(key: string): Promise<boolean> {
    if (!store) return false;
    try {
      await store.update(draft => {
        const entry = findJournal(draft, key);
        if (entry) {
          entry.status = "settled";
          delete entry.claimName;
        }
      });
      return true;
    } catch {
      return false;
    }
  }

  async function releaseJournal(key: string, claimName: string): Promise<boolean> {
    if (!store) return false;
    try {
      const entry = findJournal(store.get(), key);
      if (entry?.status !== "processing" || entry.claimName !== claimName) return true;
      await store.update(draft => {
        const current = findJournal(draft, key);
        if (current?.status === "processing" && current.claimName === claimName) {
          draft.events = draft.events.filter(entry => entry !== current);
        }
      });
      return true;
    } catch {
      logDiagnostic("INTERNAL", { operation: "notices.event" });
      return false;
    }
  }

  async function returnForRetry(key: string, claimed: ClaimedEvent) {
    // The claim rename makes the retry recoverable even when the journal write fails.
    try {
      await claimed.markRetry();
    } catch {
      logDiagnostic("INTERNAL", { operation: "notices.event" });
    }
    if (await releaseJournal(key, claimed.claimName)) await claimed.abandon();
  }

  function freshEventFailure(event: { producerId: string; destinationAlias: string; type: string;
    expiresAt: string }, session: Extract<NoticeSessionSnapshot, { kind: "ready" }>,
    expected?: ResolvedTarget): ErrorCode | null {
    if (closed || suspended) return "STOPPED";
    const currentSession = deps.readSession();
    if (currentSession.kind !== "ready") return "G_NOT_AUTHORIZED";
    if (currentSession.appId !== session.appId || currentSession.generation !== session.generation) {
      return "G_NOT_AUTHORIZED";
    }
    const current = declaration();
    if (!current || current.appId !== currentSession.appId) return "G_NOT_AUTHORIZED";
    const producer = current.producers.find(entry => entry.producerId === event.producerId);
    const destination = producer?.destinations.find(entry =>
      entry.destinationAlias === event.destinationAlias && entry.type === event.type);
    if (!destination) return "G_NOT_AUTHORIZED";
    if (expected) {
      const resolved = resolveTarget(current, event, currentSession);
      if (!resolved || !sameResolved(expected, resolved)) return "G_NOT_AUTHORIZED";
    }
    if (Date.parse(event.expiresAt) <= nowMs()) return "G_INVALID_DATA";
    return null;
  }

  async function processClaimed(claimed: ClaimedEvent, declaration: GCapabilitiesV1,
    session: Extract<NoticeSessionSnapshot, { kind: "ready" }>) {
    if (closed || suspended) {
      if (!claimed.retryPending) await claimed.abandon();
      return;
    }
    const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(claimed.bytes);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(json);
    } catch {
      logDiagnostic("G_INVALID_DATA", { operation: "notices.inbox" });
      await claimed.remove();
      return;
    }
    const probe = GEventProbeSchema.safeParse(parsedJson);
    if (!probe.success) {
      logDiagnostic("G_INVALID_DATA", { operation: "notices.inbox" });
      await claimed.remove();
      return;
    }
    const consumer = consumers.find(entry => entry.type === probe.data.type);
    const schema = probe.data.type === G_NOTICE_EVENT_TYPE
      ? gEventSchema(declaration, G_NOTICE_EVENT_TYPE, GNoticePayloadSchema)
      : consumer
      ? gEventSchema(declaration, consumer.type, consumer.payload)
      : null;
    if (!schema) {
      logDiagnostic("G_INVALID_DATA", { operation: "notices.inbox" });
      await claimed.remove();
      return;
    }
    const parsed = parseGEvent(json, schema);
    if (!parsed.ok) {
      logDiagnostic("G_INVALID_DATA", { operation: "notices.inbox" });
      await claimed.remove();
      return;
    }
    const event = parsed.event;
    if (Date.parse(event.expiresAt) <= nowMs()) {
      logDiagnostic("G_INVALID_DATA", { operation: "notices.expired" });
      await claimed.remove();
      return;
    }
    const resolved = resolveTarget(declaration, event, session);
    if (!resolved) {
      logDiagnostic("G_NOT_AUTHORIZED", { operation: "notices.event" });
      await claimed.remove();
      return;
    }
    const key = sha256(JSON.stringify([session.appId, event.producerId, event.eventId]));
    if (claimed.retryPending) {
      if (await releaseJournal(key, claimed.claimName)) await claimed.abandon();
      return;
    }
    const notice = probe.data.type === G_NOTICE_EVENT_TYPE;
    if (notice) {
      if (!resolved.binding) {
        logDiagnostic("G_NOT_AUTHORIZED", { operation: "notices.event" });
        await claimed.remove();
        return;
      }
      const disposition = await commitEventNotice(key, event.expiresAt, {
        id: random(), appId: session.appId,
        agentId: resolved.binding.agentId, chatId: resolved.binding.chatId, boundAt: resolved.binding.boundAt,
        origin: "event", originId: event.producerId + ":" + event.eventId,
        event: { producerId: event.producerId, type: event.type, destinationAlias: event.destinationAlias,
          version: event.version, expiresAt: event.expiresAt,
          ...(resolved.target.kind === "slot" ? {
            slotId: resolved.target.slotId,
            ...(resolved.binding.revision === undefined ? {} : { revision: resolved.binding.revision }),
            ...(resolved.binding.appId === undefined ? {} : { targetAppId: resolved.binding.appId }),
          } : {}) },
        text: (event.payload as { text: string }).text,
        status: "pending", attempts: 0, nextAt: clock.now(), createdAt: clock.now(),
      });
      if (disposition === "queued" || disposition === "duplicate") {
        await claimed.remove();
      } else {
        if (disposition === "busy") logDiagnostic("G_BUSY", { operation: "notices.event" });
        else logDiagnostic("INTERNAL", { operation: "notices.event" });
        await claimed.abandon();
      }
      return;
    }
    if (!store) return;
    const existing = findJournal(store.get(), key);
    if (existing) {
      if (existing.status === "processing") {
        if (existing.claimName && await hasRetryClaim(deps.root, existing.claimName)) {
          await claimed.abandon();
          return;
        }
        if (!await settleJournal(key)) {
          logDiagnostic("INTERNAL", { operation: "notices.event" });
          return;
        }
      }
      await claimed.remove();
      return;
    }
    const reserved = await reserveJournal(key, event.expiresAt, claimed.claimName);
    if (reserved === "duplicate") {
      await claimed.remove();
      return;
    }
    if (reserved !== "reserved") {
      if (reserved === "busy") logDiagnostic("G_BUSY", { operation: "notices.event" });
      else logDiagnostic("INTERNAL", { operation: "notices.event" });
      await claimed.abandon();
      return;
    }
    const failure = freshEventFailure(event, session, resolved);
    if (failure) {
      await returnForRetry(key, claimed);
      logDiagnostic(failure, { operation: "notices.event" });
      return;
    }
    const delivery: GEventDelivery = {
      appId: session.appId,
      producerId: event.producerId,
      eventId: event.eventId,
      type: event.type,
      version: event.version,
      expiresAt: event.expiresAt,
      receivedAt: clock.now(),
      destinationAlias: event.destinationAlias,
      target: resolved.target,
      binding: resolved.binding,
      session: {
        appId: session.appId,
        generation: session.generation,
        check: () => freshEventFailure(event, session, resolved),
      },
      payload: event.payload,
    };
    let consumption: GEventConsumption | void;
    try {
      const consume = consumer!.consume as (value: GEventDelivery) =>
        GEventConsumption | void | Promise<GEventConsumption | void>;
      consumption = await consume(delivery);
    } catch {
      await returnForRetry(key, claimed);
      logDiagnostic("INTERNAL", { operation: "notices.event" });
      return;
    }
    if (consumption === "retry") {
      await returnForRetry(key, claimed);
      return;
    }
    if (!await settleJournal(key)) {
      logDiagnostic("INTERNAL", { operation: "notices.event" });
      return;
    }
    await claimed.remove();
  }

  async function runScan(): Promise<void> {
    const current = declaration();
    if (!current || !store || closed || suspended) return;
    const session = deps.readSession();
    if (session.kind !== "ready" || session.appId !== current.appId) return;
    if (!await migrateLegacyEventKeys() || !store || closed || suspended) return;
    try {
      await ensureEventInbox(deps.root);
    } catch {
      logDiagnostic("INTERNAL", { operation: "notices.inbox" });
      return;
    }
    let files: string[];
    try {
      files = await listEventFiles(deps.root, declarationLoader.signal, scanCursor);
    } catch {
      logDiagnostic("INTERNAL", { operation: "notices.inbox" });
      return;
    }
    for (const name of files) {
      if (closed || suspended) return;
      scanCursor = name;
      let claimed: ClaimedEvent | null = null;
      try {
        claimed = await claimEventFile(deps.root, name, random, declarationLoader.signal);
      } catch {
        logDiagnostic("G_INVALID_DATA", { operation: "notices.inbox" });
      }
      if (!claimed) continue;
      try {
        await processClaimed(claimed, current, session);
      } catch {
        logDiagnostic("G_INVALID_DATA", { operation: "notices.inbox" });
        if (!claimed.retryPending) await claimed.abandon();
      } finally {
        await claimed.release();
      }
    }
    let claims: string[];
    try {
      claims = await listClaimedFiles(deps.root, declarationLoader.signal, claimCursor);
    } catch {
      logDiagnostic("INTERNAL", { operation: "notices.inbox" });
      return;
    }
    for (const claimName of claims) {
      if (closed || suspended) return;
      claimCursor = claimName;
      let claimed: ClaimedEvent | null = null;
      try {
        claimed = await adoptClaimedFile(deps.root, claimName, declarationLoader.signal, random);
      } catch {
        logDiagnostic("G_INVALID_DATA", { operation: "notices.inbox" });
      }
      if (!claimed) continue;
      try {
        await processClaimed(claimed, current, session);
      } catch {
        logDiagnostic("G_INVALID_DATA", { operation: "notices.inbox" });
        if (!claimed.retryPending) await claimed.abandon();
      } finally {
        await claimed.release();
      }
    }
  }

  function scan(): Promise<void> {
    if (closed || suspended || !declaration()) return Promise.resolve();
    if (scanning) return scanning;
    scanning = runScan().finally(() => { scanning = null; });
    return scanning;
  }

  async function submitTool(call: NoticeToolCall): Promise<GOperationResult> {
    if (broken) return INTERNAL;
    if (closed || suspended || !store) return STOPPED;
    if (call.signal?.aborted) return STOPPED;
    const parsed = GNotifyInputSchema.safeParse(call.input);
    if (!parsed.success) return INVALID;
    if (call.background && !deps.allowBackground) {
      logDiagnostic("G_NOT_AUTHORIZED", { operation: "notices.tool" });
      return UNAUTHORIZED;
    }
    const session = deps.readSession();
    if (session.kind === "stopped") return STOPPED;
    if (session.kind === "not_configured") return rejected("NOT_CONFIGURED");
    if (session.kind === "unavailable") return UNAVAILABLE;
    const current = declaration();
    if (!current || current.appId !== session.appId) return UNAUTHORIZED;
    const declaredBinding = current.bindings.find(entry =>
      entry.agentId === call.agentId &&
      current.capabilities.some(grant => grant.bindingId === entry.bindingId && grant.capability === "notify") &&
      exactBinding(session.bindings, entry));
    if (!declaredBinding) return UNAUTHORIZED;
    const binding = exactBinding(session.bindings, declaredBinding)!;
    const scope: NoticeScope = {
      appId: session.appId, agentId: binding.agentId, chatId: binding.chatId, boundAt: binding.boundAt,
    };
    const checkAuthorization = () => {
      if (closed || suspended || call.signal?.aborted) throw new UserFacingError("STOPPED");
      const live = deps.readSession();
      const grants = declaration();
      const liveBinding = live.kind === "ready" ? exactBinding(live.bindings, binding) : undefined;
      if (live.kind !== "ready" || live.appId !== session.appId || live.generation !== session.generation ||
          live.source !== session.source || liveBinding?.ownerOpenId !== binding.ownerOpenId || !grants ||
          grants.appId !== session.appId || !grants.bindings.some(entry => entry.bindingId === declaredBinding.bindingId &&
            entry.agentId === binding.agentId && entry.chatId === binding.chatId && entry.boundAt === binding.boundAt) ||
          !grants.capabilities.some(entry => entry.bindingId === declaredBinding.bindingId && entry.capability === "notify")) {
        throw new UserFacingError("G_NOT_AUTHORIZED");
      }
    };
    const fingerprint = gInputFingerprint("notify", parsed.data, sha256);
    const box: { outcome: GOperationResult; evicted: GNoticeQueueItem | null; queued: boolean } = {
      outcome: INTERNAL, evicted: null, queued: false,
    };
    try {
      await store.update(draft => {
        if (closed || suspended || call.signal?.aborted) {
          box.outcome = STOPPED;
          return;
        }
        const existing = findRequest(draft, scope, parsed.data.requestId);
        if (existing) {
          box.outcome = existing.fingerprint === fingerprint ? requestResult(existing) :
            { status: "rejected", code: "G_REQUEST_CONFLICT", retryAfterMs: null };
          return;
        }
        if (!pruneRequests(draft, nowMs())) {
          box.outcome = BUSY;
          return;
        }
        const enqueued = enqueueNotice(draft, {
          id: random(),
          ...scope,
          origin: "tool",
          originId: parsed.data.requestId,
          event: null,
          text: parsed.data.text,
          status: "pending",
          attempts: 0,
          nextAt: clock.now(),
          createdAt: clock.now(),
        }, maxPending);
        if (!enqueued.ok) {
          box.outcome = BUSY;
          return;
        }
        settleEvicted(draft, enqueued.evicted);
        box.evicted = enqueued.evicted;
        draft.requests.push({
          ...scope,
          requestId: parsed.data.requestId,
          fingerprint,
          result: "queued",
          code: null,
          retryAfterMs: null,
          expiresAt: isoAfter(G_NOTICE_RETENTION_MS),
        });
        box.outcome = { status: "queued" };
        box.queued = true;
      }, deps.fenceWrites ? checkAuthorization : undefined);
    } catch (error) {
      if (error instanceof UserFacingError && error.code === "STOPPED") return STOPPED;
      if (error instanceof UserFacingError && error.code === "G_NOT_AUTHORIZED") return UNAUTHORIZED;
      return INTERNAL;
    }
    if (box.evicted) logDiagnostic("G_BUSY", { operation: "notices.evict" });
    if (box.queued) kick();
    return box.outcome;
  }

  async function resume() {
    if (closed) return;
    const generation = ++resumeGeneration;
    const current = () => generation === resumeGeneration && !closed;
    await ensureDeclaration();
    if (!current()) return;
    if (!store) store = new NoticeStore({ root: deps.root, fencePublication: deps.fenceWrites === true });
    try {
      await store.load();
    } catch {
      if (!current()) return;
      logDiagnostic("STORE_CORRUPT", { operation: "notices.store" });
      store = null;
      broken = true;
      return;
    }
    if (!current()) return;
    broken = false;
    suspended = false;
    resumed = true;
    await migrateLegacyEventKeys();
    if (!current()) return;
    try {
      await recover(current);
    } catch {
      if (current()) logDiagnostic("INTERNAL", { operation: "notices.recover" });
    }
    if (!current()) return;
    if (declaration()) {
      try {
        await ensureEventInbox(deps.root);
      } catch {
        if (current()) logDiagnostic("INTERNAL", { operation: "notices.inbox" });
      }
      if (!current()) return;
      schedulePoll();
    }
    if (store && store.get().items.some(item => item.status === "pending")) kick();
  }

  function bounded(promise: Promise<unknown>, ms: number): Promise<void> {
    return new Promise<void>(resolve => {
      const timer = setTimeout(resolve, Math.max(0, ms));
      promise.then(() => {
        clearTimeout(timer);
        resolve();
      }, () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  async function suspend() {
    resumeGeneration++;
    if (suspended) return;
    suspended = true;
    clearPoll();
    clearWake();
    const current = loop;
    if (current) await bounded(current, G_NOTICE_CLOSE_BUDGET_MS);
  }

  async function close(budgetMs = G_NOTICE_CLOSE_BUDGET_MS) {
    if (closed) return;
    closed = true;
    suspended = true;
    declarationLoader.abort();
    clearPoll();
    clearWake();
    const deadline = performance.now() + budgetMs;
    const current = loop;
    if (current) await bounded(current, budgetMs);
    const currentStore = store;
    store = null;
    if (currentStore) {
      const remaining = Math.max(0, deadline - performance.now());
      await bounded(currentStore.close(), remaining);
    }
  }

  function closeAndDrain(): Promise<void> {
    if (draining) return draining;
    closed = true;
    suspended = true;
    resumeGeneration++;
    declarationLoader.abort();
    clearPoll();
    clearWake();
    retiringStore ??= store;
    const retired = retiringStore;
    const currentLoop = loop;
    const currentScan = scanning;
    // Close the fence before yielding, and keep the caller's lease until all
    // old work and its serialized writes have finished.
    const fence = retired?.close();
    draining = (async () => {
      await fence;
      await Promise.allSettled([currentLoop, currentScan, loadPromise]);
      await retired?.drain();
      if (store === retired) store = null;
      retiringStore = null;
    })().catch(error => { draining = null; throw error; });
    return draining;
  }

  function counts() {
    const data = store?.get() ?? emptyNoticeData();
    return { items: data.items.length, requests: data.requests.length, events: data.events.length };
  }

  return {
    approved,
    ready: () => ensureDeclaration(),
    submitTool,
    kick,
    resume,
    suspend,
    close,
    closeAndDrain,
    scan,
    counts,
  };
}
