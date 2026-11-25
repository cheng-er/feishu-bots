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
import type { MediaChannelPort } from "../core/types.ts";
import type { MediaRequestStore } from "../store/media-files.ts";
import type { MediaApproval, MediaCapabilitySource } from "./capabilities.ts";
import { readOutboundFile } from "./file-source.ts";
import {
  MEDIA_FILE_MAX_BYTES,
  MEDIA_IMAGE_MAX_BYTES,
  fileExtension,
  mediaKindForName,
  mimeTypeForName,
  safeUploadName,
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

export interface MediaOutbound {
  send(call: MediaSendCall): Promise<GOperationResult>;
  authorized(agentId: string): boolean;
}

export interface MediaOutboundDeps {
  readSession(): MediaSessionSnapshot;
  capabilities: MediaCapabilitySource;
  requests: MediaRequestStore;
  now(): string;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

type RejectionCode = Extract<GOperationResult, { status: "rejected" }>["code"];

function rejected(code: RejectionCode, retryAfterMs: number | null = null): GOperationResult {
  return { status: "rejected", code, retryAfterMs };
}

function uncertain(): GOperationResult {
  return { status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null };
}

function confirmed(): GOperationResult {
  return { status: "confirmed" };
}

function sameBinding(first: Binding, second: Binding): boolean {
  return first.agentId === second.agentId && first.chatId === second.chatId &&
    first.boundAt === second.boundAt && first.ownerOpenId === second.ownerOpenId;
}

// G1 outbound: one approved interactive agent sends one ordinary file below its
// host-provided cwd to its current binding group. Every external step rechecks
// the session, app and binding snapshot.
export function createMediaOutbound(deps: MediaOutboundDeps): MediaOutbound {
  function sessionFailure(session: MediaSessionSnapshot): GOperationResult | null {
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

  async function settle(scope: GRequestScope, fingerprint: string, result: GOperationResult): Promise<GOperationResult> {
    try {
      await deps.requests.settle(scope, fingerprint, result);
    } catch (error) {
      logDiagnostic(error instanceof Error && "code" in error && error.code === "STORE_CORRUPT" ? "STORE_CORRUPT" : "INTERNAL",
        { operation: "media.settle" });
      return rejected("INTERNAL");
    }
    return result;
  }

  async function send(call: MediaSendCall): Promise<GOperationResult> {
    if (call.signal?.aborted) return rejected("STOPPED");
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

    const scope: GRequestScope = {
      appId: ready.appId, agentId: binding.agentId, chatId: binding.chatId, boundAt: binding.boundAt,
      operation: "send_file", requestId: input.requestId,
    };
    const fingerprint = gInputFingerprint("send_file", input, sha256);

    let admission;
    try {
      admission = await deps.requests.begin(scope, fingerprint);
    } catch {
      return rejected("INTERNAL");
    }
    if (admission.kind === "busy") return rejected("G_BUSY");
    if (admission.kind === "conflict") return rejected("G_REQUEST_CONFLICT");
    if (admission.kind === "reuse" && admission.state.status !== "started") {
      return admission.state;
    }

    const mediaKind = mediaKindForName(input.relativePath);
    const read = await readOutboundFile(snapshot.cwd, input.relativePath, MEDIA_IMAGE_MAX_BYTES, MEDIA_FILE_MAX_BYTES);
    if (read.kind === "rejected") {
      return settle(scope, fingerprint, rejected("G_INVALID_DATA"));
    }
    if (read.bytes.byteLength === 0 || read.bytes.byteLength > (mediaKind === "image" ? MEDIA_IMAGE_MAX_BYTES : MEDIA_FILE_MAX_BYTES)) {
      return settle(scope, fingerprint, rejected("G_INVALID_DATA"));
    }
    const fileName = safeUploadName(read.fileName, fileExtension(read.fileName) || (mediaKind === "image" ? "png" : "bin"));
    const mimeType = mediaKind === "image" ? mimeTypeForName(fileName) : mimeTypeForName(read.fileName);

    let externalStarted = false;
    try {
      let upload;
      try {
        upload = await ready.source.uploadMedia({ kind: mediaKind, fileName, bytes: read.bytes }, call.signal);
      } catch {
        upload = { kind: "unknown" as const };
      }
      if (call.signal?.aborted) {
        return settle(scope, fingerprint, rejected("STOPPED"));
      }
      if (upload.kind === "rejected") {
        return settle(scope, fingerprint, rejected("FEISHU_REJECTED"));
      }
      if (upload.kind === "rate_limited") {
        return settle(scope, fingerprint, rejected("FEISHU_RATE_LIMIT", sanitizeRetry(upload.retryAfterMs)));
      }
      if (upload.kind === "unknown") {
        return settle(scope, fingerprint, uncertain());
      }
      externalStarted = true;

      // The binding and session are rechecked with no await before the POST.
      let current: MediaSessionSnapshot;
      try {
        current = deps.readSession();
      } catch {
        current = { kind: "stopped" };
      }
      if (current.kind !== "ready") {
        return settle(scope, fingerprint, rejected("STOPPED"));
      }
      const currentApproval = approvalFor(current, call.agentId);
      const bindingChanged = !currentApproval || !sameBinding(currentApproval.binding, binding) ||
        currentApproval.declarationBinding.bindingId !== approval.declarationBinding.bindingId;
      if (current.appId !== ready.appId || current.generation !== ready.generation || current.source !== ready.source) {
        return settle(scope, fingerprint, rejected(bindingChanged ? "G_NOT_AUTHORIZED" : "STOPPED"));
      }
      if (bindingChanged) {
        return settle(scope, fingerprint, rejected("G_NOT_AUTHORIZED"));
      }

      const uuid = "media:" + sha256(gRequestKey(scope)).slice(0, 40);
      let sent;
      try {
        sent = await current.source.sendMediaMessage(binding.chatId, mediaKind, upload.key, uuid, call.signal);
      } catch {
        sent = { kind: "unknown" as const };
      }
      if (call.signal?.aborted) {
        // The POST may already be in flight; report uncertainty instead of a
        // definite rejection so the caller checks the group first.
        return settle(scope, fingerprint, uncertain());
      }
      if (sent.kind === "sent" && typeof sent.messageId === "string" && sent.messageId.length > 0) {
        return settle(scope, fingerprint, confirmed());
      }
      if (sent.kind === "rejected") {
        return settle(scope, fingerprint, rejected("FEISHU_REJECTED"));
      }
      if (sent.kind === "rate_limited") {
        return settle(scope, fingerprint, rejected("FEISHU_RATE_LIMIT", sanitizeRetry(sent.retryAfterMs)));
      }
      return settle(scope, fingerprint, uncertain());
    } catch {
      logDiagnostic("INTERNAL", { operation: "media.outbound" });
      return settle(scope, fingerprint, externalStarted ? uncertain() : rejected("INTERNAL"));
    }
  }

  return { send, authorized(agentId: string) {
    try {
      const session = deps.readSession();
      if (session.kind !== "ready") return false;
      return approvalFor(session, agentId) !== null;
    } catch {
      return false;
    }
  } };
}

function sanitizeRetry(value: number | null): number | null {
  return value !== null && Number.isFinite(value) ? Math.max(0, Math.ceil(value)) : null;
}
