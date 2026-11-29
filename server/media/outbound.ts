import { createHash } from "node:crypto";
import {
  GSendFileInputSchema,
  gInputFingerprint,
  gRequestKey,
  type GOperationResult,
  type GRequestScope,
  type GSendFileInput,
} from "../../shared/g-common.ts";
import type { Binding } from "../../shared/state.ts";
import { logDiagnostic } from "../diag/log.ts";
import type { GuardedMediaSend, MediaChannelPort } from "../core/types.ts";
import type { MediaRequestStore, MediaStoredStage } from "../store/media-files.ts";
import type { MediaApproval, MediaCapabilitySource } from "./capabilities.ts";
import { readOutboundFile } from "./file-source.ts";
import {
  MEDIA_FILE_MAX_BYTES,
  MEDIA_IMAGE_MAX_BYTES,
  fileExtension,
  mediaKindForName,
  mimeTypeForName,
  safeUploadName,
  validateRelativePath,
} from "./model.ts";

export type MediaSessionSnapshot =
  | { kind: "stopped" }
  | { kind: "not_configured" }
  | { kind: "unavailable" }
  | {
    kind: "ready";
    appId: string;
    generation: number;
    source: MediaChannelPort;
    bindings: readonly Binding[];
    snapshot(agentId: string, signal?: AbortSignal): Promise<{ archived: boolean; cwd: string | null } | null>;
  };

export type MediaSendCall = { agentId: string; input: GSendFileInput; signal?: AbortSignal };

export type MediaFailureReason = "too_large" | "invalid_type" | "unsafe_path" | "empty" | "host_failed";
export type MediaSendResult = GOperationResult & { reason?: MediaFailureReason };

export interface MediaOutbound {
  send(call: MediaSendCall): Promise<MediaSendResult>;
  authorized(agentId: string): boolean;
}

export interface MediaOutboundDeps {
  readSession(): MediaSessionSnapshot;
  capabilities: MediaCapabilitySource;
  requests: MediaRequestStore;
  now(): string;
  signal?: AbortSignal;
  notifyResult?(source: MediaChannelPort, chatId: string, uuid: string, result: MediaSendResult, current: () => boolean): Promise<void>;
}

type RejectionCode = Extract<GOperationResult, { status: "rejected" }>["code"];

const sharedInFlight = new Map<string, Map<string, { fingerprint: string; promise: Promise<MediaSendResult> }>>();

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function rejected(code: RejectionCode, retryAfterMs: number | null = null, reason?: MediaFailureReason): MediaSendResult {
  return { status: "rejected", code, retryAfterMs, ...(reason ? { reason } : {}) };
}

function uncertain(): MediaSendResult {
  return { status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null };
}

function confirmed(): MediaSendResult {
  return { status: "confirmed" };
}

function sameBinding(first: Binding, second: Binding): boolean {
  return first.agentId === second.agentId && first.chatId === second.chatId &&
    first.boundAt === second.boundAt && first.ownerOpenId === second.ownerOpenId;
}

function terminalResult(state: MediaStoredStage): MediaSendResult | null {
  switch (state.status) {
    case "confirmed": return confirmed();
    case "rejected":
    case "uncertain":
    case "queued": return state;
    case "started":
    case "uploaded":
    case "sending": return null;
  }
}

function persistable(result: MediaSendResult): GOperationResult {
  if (result.status === "rejected") {
    return { status: "rejected", code: result.code, retryAfterMs: result.retryAfterMs };
  }
  if (result.status === "uncertain") {
    return { status: "uncertain", code: result.code, retryAfterMs: result.retryAfterMs };
  }
  if (result.status === "queued") return { status: "queued" };
  return { status: "confirmed" };
}

// G1 outbound: one approved interactive agent sends one ordinary file below its
// host-provided cwd to its current binding group. Same-key calls share one
// in-flight result; persisted uploaded/sending stages prevent blind restarts.
export function createMediaOutbound(deps: MediaOutboundDeps): MediaOutbound {
  function sessionFailure(session: MediaSessionSnapshot): MediaSendResult | null {
    switch (session.kind) {
      case "stopped": return rejected("STOPPED");
      case "not_configured": return rejected("NOT_CONFIGURED");
      case "unavailable": return rejected("FEISHU_UNAVAILABLE");
      case "ready": return null;
    }
  }

  function approvalFor(session: Extract<MediaSessionSnapshot, { kind: "ready" }>, agentId: string): MediaApproval | null {
    const binding = session.bindings.find(entry => entry.agentId === agentId);
    if (!binding) return null;
    return deps.capabilities.approve(binding, session.appId, "send_file");
  }

  function invalidate(
    call: MediaSendCall,
    pinned: Extract<MediaSessionSnapshot, { kind: "ready" }>,
    binding: Binding,
    approval: MediaApproval,
  ): RejectionCode | null {
    if (call.signal?.aborted) return "STOPPED";
    let current: MediaSessionSnapshot;
    try {
      current = deps.readSession();
    } catch {
      return "STOPPED";
    }
    if (current.kind === "stopped") return "STOPPED";
    if (current.kind === "not_configured") return "NOT_CONFIGURED";
    if (current.kind === "unavailable") return "FEISHU_UNAVAILABLE";
    if (current.appId !== pinned.appId || current.generation !== pinned.generation || current.source !== pinned.source) {
      return "STOPPED";
    }
    const currentApproval = approvalFor(current, call.agentId);
    if (!currentApproval || !sameBinding(currentApproval.binding, binding) ||
        currentApproval.declarationBinding.bindingId !== approval.declarationBinding.bindingId) {
      return "G_NOT_AUTHORIZED";
    }
    return null;
  }

  async function settle(scope: GRequestScope, fingerprint: string, result: MediaSendResult): Promise<MediaSendResult> {
    if (deps.signal?.aborted) return result;
    try {
      const stored = await deps.requests.settle(scope, fingerprint, persistable(result));
      const terminal = terminalResult(stored);
      if (terminal) {
        if (terminal.status === "rejected" && result.status === "rejected" && terminal.code === result.code) {
          return result;
        }
        if (terminal.status !== "rejected" && terminal.status === result.status) return result;
        return terminal;
      }
    } catch (error) {
      logDiagnostic(error instanceof Error && "code" in error && error.code === "STORE_CORRUPT" ? "STORE_CORRUPT" : "INTERNAL",
        { operation: "media.settle" });
    }
    return result;
  }

  async function execute(
    call: MediaSendCall,
    input: GSendFileInput,
    ready: Extract<MediaSessionSnapshot, { kind: "ready" }>,
    binding: Binding,
    approval: MediaApproval,
    cwd: string,
    scope: GRequestScope,
    fingerprint: string,
  ): Promise<MediaSendResult> {
    let admission;
    try {
      admission = await deps.requests.admit(scope, fingerprint);
    } catch {
      return rejected("INTERNAL");
    }
    if (admission.kind === "busy") return rejected("G_BUSY");
    if (admission.kind === "conflict") return rejected("G_REQUEST_CONFLICT");

    let key: string | null = null;
    if (admission.kind === "reuse") {
      const terminal = terminalResult(admission.state);
      if (terminal) return terminal;
      if (admission.state.status === "sending") {
        logDiagnostic("SEND_UNCERTAIN", { operation: "media.restart" });
        return uncertain();
      }
      if (admission.state.status === "uploaded") key = admission.state.key;
    }

    const uuid = "media:" + sha256(gRequestKey(scope)).slice(0, 40);
    const current = () => !deps.signal?.aborted && invalidate(call, ready, binding, approval) === null;
    const finish = async (result: MediaSendResult) => {
      const settled = await settle(scope, fingerprint, result);
      if (deps.notifyResult) {
        try {
          if (current()) await deps.notifyResult(ready.source, binding.chatId, uuid + ":ack", settled, current);
        } catch {
          logDiagnostic("INTERNAL", { operation: "media.sendNotice" });
        }
      }
      return settled;
    };

    let externalUpload = key !== null;
    try {
      if (key === null) {
        const failure = invalidate(call, ready, binding, approval);
        if (failure) return finish(rejected(failure));
        if (!validateRelativePath(input.relativePath).ok) {
          return finish(rejected("G_INVALID_DATA", null, "unsafe_path"));
        }
        const read = await readOutboundFile(cwd, input.relativePath, MEDIA_IMAGE_MAX_BYTES, MEDIA_FILE_MAX_BYTES);
        if (read.kind === "rejected") {
          const reason = read.reason === "too_large" ? "too_large"
            : read.reason === "empty" ? "empty"
            : read.reason === "invalid_type" ? "invalid_type"
            : "unsafe_path";
          return finish(rejected("G_INVALID_DATA", null, reason));
        }
        const afterReadFailure = invalidate(call, ready, binding, approval);
        if (afterReadFailure) return finish(rejected(afterReadFailure));
        const fileName = safeUploadName(read.fileName, fileExtension(read.fileName) || (read.mediaKind === "image" ? "png" : "bin"));
        const mimeType = mimeTypeForName(read.fileName);
        let upload;
        try {
          upload = await ready.source.uploadMedia({ kind: read.mediaKind, fileName, bytes: read.bytes }, call.signal);
        } catch {
          upload = { kind: "unknown" as const };
        }
        if (deps.signal?.aborted) return rejected("STOPPED");
        if (call.signal?.aborted) return finish(rejected("STOPPED"));
        if (upload.kind === "rejected") {
          return finish(rejected("FEISHU_REJECTED", null, "host_failed"));
        }
        if (upload.kind === "rate_limited") {
          return finish(rejected("FEISHU_RATE_LIMIT", sanitizeRetry(upload.retryAfterMs)));
        }
        if (upload.kind === "unknown") return finish(uncertain());
        key = upload.key;
        externalUpload = true;
        let marked;
        try {
          marked = await deps.requests.markUploaded(scope, fingerprint, key);
        } catch {
          return rejected("INTERNAL");
        }
        const terminal = terminalResult(marked);
        if (terminal) return terminal;
      }

      let sending;
      try {
        sending = await deps.requests.markSending(scope, fingerprint, key, uuid);
      } catch {
        return rejected("INTERNAL");
      }
      const beforeWire = terminalResult(sending.state);
      if (beforeWire) return beforeWire;
      if (!sending.claimed) {
        logDiagnostic("SEND_UNCERTAIN", { operation: "media.claimed" });
        return uncertain();
      }

      const guard = () => invalidate(call, ready, binding, approval) === null;
      if (!guard()) {
        const failure = invalidate(call, ready, binding, approval);
        return finish(rejected(failure ?? "STOPPED"));
      }

      let sent;
      let wireAttempted = true;
      if (typeof ready.source.sendMediaMessageGuarded === "function") {
        let wire: GuardedMediaSend;
        try {
          wire = await ready.source.sendMediaMessageGuarded(
            binding.chatId, mediaKindForName(input.relativePath), key, uuid, guard, call.signal,
          );
        } catch {
          wire = { kind: "dispatched", result: { kind: "unknown" } };
        }
        if (wire.kind === "cancelled_before_post") {
          wireAttempted = false;
          return finish(rejected("STOPPED"));
        }
        if (wire.kind === "not_dispatched") {
          wireAttempted = false;
          sent = wire.result;
        } else {
          sent = wire.result;
        }
      } else {
        try {
          sent = await ready.source.sendMediaMessage(
            binding.chatId, mediaKindForName(input.relativePath), key, uuid, call.signal,
          );
        } catch {
          sent = { kind: "unknown" as const };
        }
      }
      if (!wireAttempted) {
        if (sent.kind === "rate_limited") {
          return finish(rejected("FEISHU_RATE_LIMIT", sanitizeRetry(sent.retryAfterMs)));
        }
        if (sent.kind === "rejected") return finish(rejected("FEISHU_REJECTED"));
        return finish(rejected("FEISHU_UNAVAILABLE"));
      }
      if (call.signal?.aborted) {
        // The POST may already be in flight; report uncertainty instead of a
        // definite rejection so the caller checks the group first.
        return finish(uncertain());
      }
      if (sent.kind === "sent" && typeof sent.messageId === "string" && sent.messageId.length > 0) {
        return finish(confirmed());
      }
      if (sent.kind === "rejected") return finish(rejected("FEISHU_REJECTED"));
      if (sent.kind === "rate_limited") {
        return finish(rejected("FEISHU_RATE_LIMIT", sanitizeRetry(sent.retryAfterMs)));
      }
      return finish(uncertain());
    } catch {
      logDiagnostic("INTERNAL", { operation: "media.outbound" });
      return finish(externalUpload ? uncertain() : rejected("INTERNAL"));
    }
  }

  const inFlight: typeof sharedInFlight = deps.signal ? new Map() : sharedInFlight;

  async function send(call: MediaSendCall): Promise<MediaSendResult> {
    if (deps.signal?.aborted || call.signal?.aborted) return rejected("STOPPED");
    const parsed = GSendFileInputSchema.safeParse(call.input);
    if (!parsed.success) return rejected("G_INVALID_DATA");
    const input = parsed.data;

    let session: MediaSessionSnapshot;
    try {
      session = deps.readSession();
    } catch {
      return rejected("STOPPED");
    }
    const failure = sessionFailure(session);
    if (failure) return failure;
    const ready = session as Extract<MediaSessionSnapshot, { kind: "ready" }>;
    const approval = approvalFor(ready, call.agentId);
    if (!approval) return rejected("G_NOT_AUTHORIZED");
    const binding = approval.binding;

    let snapshot;
    try {
      snapshot = await ready.snapshot(call.agentId, call.signal);
    } catch {
      return rejected(call.signal?.aborted ? "STOPPED" : "AGENT_GONE");
    }
    if (call.signal?.aborted) return rejected("STOPPED");
    if (!snapshot || snapshot.archived) return rejected("AGENT_GONE");
    if (!snapshot.cwd) return rejected("AGENT_GONE");
    const afterSnapshot = invalidate(call, ready, binding, approval);
    if (afterSnapshot) return rejected(afterSnapshot);

    const scope: GRequestScope = {
      appId: ready.appId, agentId: binding.agentId, chatId: binding.chatId, boundAt: binding.boundAt,
      operation: "send_file", requestId: input.requestId,
    };
    const fingerprint = gInputFingerprint("send_file", input, sha256);
    const key = gRequestKey(scope);

    let map = inFlight.get(deps.requests.key);
    if (!map) {
      map = new Map();
      inFlight.set(deps.requests.key, map);
    }
    const existing = map.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) return rejected("G_REQUEST_CONFLICT");
      return existing.promise;
    }
    const promise = execute(call, input, ready, binding, approval, snapshot.cwd, scope, fingerprint);
    map.set(key, { fingerprint, promise });
    try {
      return await promise;
    } finally {
      if (map.get(key)?.promise === promise) map.delete(key);
    }
  }

  return {
    send,
    authorized(agentId: string) {
      try {
        const session = deps.readSession();
        if (session.kind !== "ready") return false;
        return approvalFor(session, agentId) !== null;
      } catch {
        return false;
      }
    },
  };
}

function sanitizeRetry(value: number | null): number | null {
  return value !== null && Number.isFinite(value) ? Math.max(0, Math.ceil(value)) : null;
}
