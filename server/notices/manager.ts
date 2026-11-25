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
  G_NOTICE_EVENT_LIMIT,
  G_NOTICE_EVENT_TYPE,
  G_NOTICE_MAX_PENDING,
  G_NOTICE_RETRY_BUDGET,
  GNoticePayloadSchema,
  emptyNoticeData,
  type GEventBindingTarget,
  type GEventConsumer,
  type GEventDelivery,
  type GNoticeData,
  type GNoticeQueueItem,
  type GSlotBindingResolver,
} from "../../shared/g-events.ts";
import type { Binding } from "../../shared/state.ts";
import type { SendResult } from "../core/types.ts";
import { backoff } from "../core/backoff.ts";
import { renderReply } from "../core/render.ts";
import { logDiagnostic } from "../diag/log.ts";
import { ensureEventInbox, listEventFiles, NoticeStore, readEventFile, removeEventFile } from "../store/event-inbox.ts";
import { enqueueNotice, findRequest, pruneRequests, type NoticeScope } from "./queue.ts";

export interface GNoticeChannelPort {
  sendCard(chatId: string, card: object, uuid: string): Promise<SendResult>;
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
  close(): Promise<void>;
  scan(): Promise<void>;
  counts(): { items: number; requests: number; events: number };
}

export interface NoticeManagerDeps {
  root: string;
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

function hasGrant(declaration: GCapabilitiesV1, agentId: string): boolean {
  for (const binding of declaration.bindings) {
    if (binding.agentId !== agentId) continue;
    if (declaration.capabilities.some(grant =>
      grant.bindingId === binding.bindingId && grant.capability === "notify")) return true;
  }
  return false;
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
  return value;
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
  let suspended = true;
  let closed = false;
  let broken = false;
  let loop: Promise<void> | null = null;
  let scanning: Promise<void> | null = null;
  let pollTimer: unknown;
  let wakeTimer: unknown;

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
    return current !== null && hasGrant(current, agentId);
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

  async function recover() {
    if (!store) return;
    const data = store.get();
    const sending = data.items.filter(item => item.status === "sending");
    if (sending.length === 0) return;
    let recovered = 0;
    await store.update(draft => {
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
    logDiagnostic("SEND_UNCERTAIN", { operation: "notices.recover", count: recovered });
  }

  function authorize(item: GNoticeQueueItem, session: Extract<NoticeSessionSnapshot, { kind: "ready" }>):
    ErrorCode | null {
    if (item.appId !== session.appId) return "G_NOT_AUTHORIZED";
    if (!exactBinding(session.bindings, item)) return "G_NOT_AUTHORIZED";
    if (item.origin === "event") return null;
    const current = declaration();
    if (!current || current.appId !== session.appId) return "G_NOT_AUTHORIZED";
    const binding = current.bindings.find(entry =>
      entry.agentId === item.agentId && entry.chatId === item.chatId && entry.boundAt === item.boundAt);
    if (!binding) return "G_NOT_AUTHORIZED";
    if (!current.capabilities.some(grant =>
      grant.bindingId === binding.bindingId && grant.capability === "notify")) return "G_NOT_AUTHORIZED";
    return null;
  }

  async function claim(id: string): Promise<GNoticeQueueItem | null> {
    if (!store) return null;
    let claimed: GNoticeQueueItem | null = null;
    try {
      await store.update(draft => {
        const item = draft.items.find(row => row.id === id && row.status === "pending");
        if (!item) return;
        item.status = "sending";
        claimed = { ...item };
      });
    } catch {
      return null;
    }
    return claimed;
  }

  async function settle(item: GNoticeQueueItem, result: DeliveryResult) {
    if (!store || closed) return;
    try {
      await store.update(draft => {
        draft.items = draft.items.filter(row => row.id !== item.id);
        if (item.origin !== "tool") return;
        const request = findRequest(draft, item, item.originId);
        if (!request) return;
        request.result = result.result;
        request.code = result.code;
        request.retryAfterMs = result.retryAfterMs;
      });
    } catch {
      if (!closed) logDiagnostic("INTERNAL", { operation: "notices.settle" });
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

  async function sendOnce(item: GNoticeQueueItem, session: Extract<NoticeSessionSnapshot, { kind: "ready" }>,
    failure: ErrorCode | null): Promise<DeliveryOutcome> {
    if (failure) return { kind: "done", result: { result: "rejected", code: failure, retryAfterMs: null } };
    if (closed || suspended) return { kind: "wait", delayMs: 0 };
    let raw: SendResult;
    try {
      raw = await session.source.sendCard(item.chatId, renderReply(item.text)[0], noticeUuid(item));
    } catch {
      raw = { kind: "unknown" };
    }
    if (suspended || closed) {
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
      const delayMs = raw.retryAfterMs ?? backoff(item.attempts);
      return { kind: "retry", delayMs: Math.max(0, delayMs), attempts };
    }
    return { kind: "done", result: { result: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null } };
  }

  async function runLoop() {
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
        await settle(item, { result: "rejected", code: failure, retryAfterMs: null });
        continue;
      }
      const claimed = await claim(item.id);
      if (!claimed) continue;
      const outcome = await sendOnce(claimed, session, authorize(claimed, session));
      if (outcome.kind === "done") {
        await settle(claimed, outcome.result);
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
    if (resolved && resolved.agentId !== slot.agentId) return null;
    const binding = resolved ? exactBinding(session.bindings, resolved) : undefined;
    return {
      target: { kind: "slot", slotId: slot.slotId },
      binding: binding ? { bindingId: resolved!.bindingId, agentId: binding.agentId, chatId: binding.chatId,
        boundAt: binding.boundAt } : null,
    };
  }

  async function rememberEvent(key: string): Promise<boolean> {
    if (!store) return false;
    let fresh = false;
    try {
      await store.update(draft => {
        if (draft.events.includes(key)) return;
        fresh = true;
        draft.events.push(key);
        if (draft.events.length > G_NOTICE_EVENT_LIMIT) {
          draft.events.splice(0, draft.events.length - G_NOTICE_EVENT_LIMIT);
        }
      });
    } catch {
      return false;
    }
    return fresh;
  }

  async function enqueueEventNotice(item: Omit<GNoticeQueueItem, "seq">) {
    if (!store) return;
    const state: { queued: boolean; evicted: GNoticeQueueItem | null } = { queued: false, evicted: null };
    try {
      await store.update(draft => {
        const enqueued = enqueueNotice(draft, item, maxPending);
        if (!enqueued.ok) return;
        state.queued = true;
        state.evicted = enqueued.evicted;
      });
    } catch {
      logDiagnostic("INTERNAL", { operation: "notices.event" });
      return;
    }
    if (state.evicted) logDiagnostic("G_BUSY", { operation: "notices.evict" });
    if (state.queued) kick();
  }

  async function processEvent(bytes: Buffer, declaration: GCapabilitiesV1,
    session: Extract<NoticeSessionSnapshot, { kind: "ready" }>) {
    const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(json);
    } catch {
      logDiagnostic("G_INVALID_DATA", { operation: "notices.inbox" });
      return;
    }
    const probe = GEventProbeSchema.safeParse(parsedJson);
    if (!probe.success) {
      logDiagnostic("G_INVALID_DATA", { operation: "notices.inbox" });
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
      return;
    }
    const parsed = parseGEvent(json, schema);
    if (!parsed.ok) {
      logDiagnostic("G_INVALID_DATA", { operation: "notices.inbox" });
      return;
    }
    const event = parsed.event;
    if (Date.parse(event.expiresAt) <= nowMs()) {
      logDiagnostic("G_INVALID_DATA", { operation: "notices.expired" });
      return;
    }
    const key = JSON.stringify([session.appId, event.producerId, event.eventId]);
    if (!await rememberEvent(key)) return;
    const resolved = resolveTarget(declaration, event, session);
    if (!resolved) {
      logDiagnostic("G_NOT_AUTHORIZED", { operation: "notices.event" });
      return;
    }
    const notice = probe.data.type === G_NOTICE_EVENT_TYPE;
    if (notice ? !resolved.binding : false) {
      logDiagnostic("G_NOT_AUTHORIZED", { operation: "notices.event" });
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
      payload: event.payload,
    };
    if (probe.data.type === G_NOTICE_EVENT_TYPE) {
      const binding = resolved.binding!;
      await enqueueEventNotice({
        id: random(),
        appId: session.appId,
        agentId: binding.agentId,
        chatId: binding.chatId,
        boundAt: binding.boundAt,
        origin: "event",
        originId: event.producerId + ":" + event.eventId,
        text: (event.payload as { text: string }).text,
        status: "pending",
        attempts: 0,
        nextAt: clock.now(),
        createdAt: clock.now(),
      });
      return;
    }
    try {
      const consume = consumer!.consume as (event: GEventDelivery) => void | Promise<void>;
      await consume(delivery);
    } catch {
      logDiagnostic("INTERNAL", { operation: "notices.event" });
    }
  }

  async function runScan(): Promise<void> {
    const current = declaration();
    if (!current || closed || suspended) return;
    const session = deps.readSession();
    if (session.kind !== "ready" || session.appId !== current.appId) return;
    try {
      await ensureEventInbox(deps.root);
    } catch {
      logDiagnostic("INTERNAL", { operation: "notices.inbox" });
      return;
    }
    let files: string[];
    try {
      files = await listEventFiles(deps.root, declarationLoader.signal);
    } catch {
      logDiagnostic("INTERNAL", { operation: "notices.inbox" });
      return;
    }
    for (const name of files) {
      if (closed || suspended) return;
      let bytes: Buffer | null = null;
      try {
        bytes = await readEventFile(deps.root, name, declarationLoader.signal);
      } catch {
        logDiagnostic("G_INVALID_DATA", { operation: "notices.inbox" });
      }
      if (bytes) {
        try {
          await processEvent(bytes, current, session);
        } catch {
          logDiagnostic("G_INVALID_DATA", { operation: "notices.inbox" });
        }
      }
      try {
        await removeEventFile(deps.root, name);
      } catch {
        logDiagnostic("INTERNAL", { operation: "notices.inbox" });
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
    if (call.background) {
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
    const fingerprint = gInputFingerprint("notify", parsed.data, sha256);
    const box: { outcome: GOperationResult; evicted: GNoticeQueueItem | null; queued: boolean } = {
      outcome: INTERNAL, evicted: null, queued: false,
    };
    try {
      await store.update(draft => {
        const existing = findRequest(draft, scope, parsed.data.requestId);
        if (existing) {
          box.outcome = existing.fingerprint === fingerprint ? requestResult(existing) :
            { status: "rejected", code: "G_REQUEST_CONFLICT", retryAfterMs: null };
          return;
        }
        if (!pruneRequests(draft)) {
          box.outcome = BUSY;
          return;
        }
        const enqueued = enqueueNotice(draft, {
          id: random(),
          ...scope,
          origin: "tool",
          originId: parsed.data.requestId,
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
        if (enqueued.evicted?.origin === "tool") {
          const dropped = findRequest(draft, enqueued.evicted, enqueued.evicted.originId);
          if (dropped) {
            dropped.result = "rejected";
            dropped.code = "G_BUSY";
            dropped.retryAfterMs = null;
          }
        }
        box.evicted = enqueued.evicted;
        draft.requests.push({
          ...scope,
          requestId: parsed.data.requestId,
          fingerprint,
          result: "queued",
          code: null,
          retryAfterMs: null,
        });
        box.outcome = { status: "queued" };
        box.queued = true;
      });
    } catch {
      return INTERNAL;
    }
    if (box.evicted) logDiagnostic("G_BUSY", { operation: "notices.evict" });    if (box.queued) kick();
    return box.outcome;
  }

  async function resume() {
    if (closed) return;
    await ensureDeclaration();
    if (closed) return;
    if (!store) store = new NoticeStore({ root: deps.root });
    try {
      await store.load();
    } catch {
      logDiagnostic("STORE_CORRUPT", { operation: "notices.store" });
      store = null;
      broken = true;
      return;
    }
    broken = false;
    suspended = false;
    resumed = true;
    try {
      await recover();
    } catch {
      logDiagnostic("INTERNAL", { operation: "notices.recover" });
    }
    if (declaration()) {
      try {
        await ensureEventInbox(deps.root);
      } catch {
        logDiagnostic("INTERNAL", { operation: "notices.inbox" });
      }
      schedulePoll();
    }
    if (store && store.get().items.some(item => item.status === "pending")) kick();
  }

  async function suspend() {
    if (suspended) return;
    suspended = true;
    clearPoll();
    clearWake();
    const current = loop;
    if (current) await current.catch(() => {});
  }

  async function close() {
    if (closed) return;
    await suspend();
    closed = true;
    declarationLoader.abort();
    clearPoll();
    clearWake();
    const current = loop;
    if (current) await current.catch(() => {});
    const currentStore = store;
    store = null;
    if (currentStore) await currentStore.close().catch(() => {});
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
    scan,
    counts,
  };
}
