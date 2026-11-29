import type { JobMedia, Binding } from "../../shared/state.ts";
import type { HostMediaPort, HostUploadResult, MediaAttachment, MediaSourcePort } from "../core/types.ts";
import type { MediaFileStore } from "../store/media-files.ts";
import type { TimerClock } from "../paseo/deadline.ts";
import {
  MEDIA_DOWNLOAD_TIMEOUT_MS,
  MEDIA_RETENTION_MS,
  fileExtension,
  inspectInboundImage,
  mediaLimit,
  mimeTypeForName,
  safeUploadName,
} from "./model.ts";
import { closeMediaStream, readBoundedStream } from "./read.ts";

export function newInboundMedia(attachment: MediaAttachment, appId: string, binding: Binding): JobMedia {
  return {
    kind: attachment.kind,
    fileKey: attachment.fileKey,
    fileName: attachment.fileName,
    appId,
    binding: { chatId: binding.chatId, ownerOpenId: binding.ownerOpenId, agentId: binding.agentId, boundAt: binding.boundAt },
    stage: "queued",
    path: null,
    savedAt: null,
    mimeType: null,
    upload: null,
  };
}

export type InboundRejectionReason = "too_large" | "invalid_type" | "empty" | "save_failed" | "source_rejected";

type SavedInbound = { kind: "saved"; path: string; savedAt: string; mimeType: string; fileName: string };

export type AcquireInboundResult =
  | SavedInbound
  | { kind: "rejected"; reason: InboundRejectionReason }
  | { kind: "cancelled" }
  | { kind: "retry"; retryAfterMs?: number | null };

async function readInbound(
  media: MediaAttachment,
  messageId: string,
  source: MediaSourcePort,
  clock: TimerClock,
  signal?: AbortSignal,
  isCurrent?: () => boolean,
): Promise<Exclude<AcquireInboundResult, SavedInbound> |
  { kind: "ready"; bytes: Uint8Array; extension: string; mimeType: string; fileName: string }> {
  const cancelled = () => signal?.aborted || isCurrent?.() === false;
  if (cancelled()) return { kind: "cancelled" };
  const limit = mediaLimit(media.kind);
  let opened;
  try {
    opened = await source.openResource({ messageId, fileKey: media.fileKey, kind: media.kind }, signal);
  } catch {
    return cancelled() ? { kind: "cancelled" } : { kind: "retry" };
  }
  if (cancelled()) {
    if (opened.kind === "opened") closeMediaStream(opened.stream);
    return { kind: "cancelled" };
  }
  if (opened.kind === "rejected") return { kind: "rejected", reason: "source_rejected" };
  if (opened.kind === "rate_limited") return { kind: "retry", retryAfterMs: opened.retryAfterMs };
  if (opened.kind === "unknown") return { kind: "retry" };
  if (opened.declaredSize !== null && opened.declaredSize > limit) {
    closeMediaStream(opened.stream);
    return { kind: "rejected", reason: "too_large" };
  }

  const read = await readBoundedStream(opened.stream, limit, MEDIA_DOWNLOAD_TIMEOUT_MS, clock, signal);
  if (read.kind === "cancelled") return { kind: "cancelled" };
  if (read.kind === "too_large") return { kind: "rejected", reason: "too_large" };
  if (read.kind === "timeout" || read.kind === "failed") return { kind: "retry" };
  if (cancelled()) return { kind: "cancelled" };
  if (read.bytes.byteLength === 0) return { kind: "rejected", reason: "empty" };

  let extension: string;
  let mimeType: string;
  let fileName: string;
  if (media.kind === "image") {
    const image = inspectInboundImage(read.bytes);
    if (!image) return { kind: "rejected", reason: "invalid_type" };
    extension = image.extension;
    mimeType = image.mimeType;
    fileName = safeUploadName(media.fileName, extension);
  } else {
    extension = fileExtension(media.fileName) || "bin";
    mimeType = mimeTypeForName(media.fileName ?? "");
    fileName = safeUploadName(media.fileName, extension);
  }

  return { kind: "ready", bytes: read.bytes, extension, mimeType, fileName };
}

export async function acquireInbound(
  media: JobMedia,
  jobId: string,
  source: MediaSourcePort,
  files: MediaFileStore,
  clock: TimerClock & { now(): string },
  signal?: AbortSignal,
  isCurrent?: () => boolean,
  commitSaved?: (saved: SavedInbound) => Promise<void>,
): Promise<AcquireInboundResult> {
  const cancelled = () => signal?.aborted || isCurrent?.() === false;
  const read = await readInbound(media, jobId, source, clock, signal, isCurrent);
  if (read.kind !== "ready") return read;
  if (cancelled()) return { kind: "cancelled" };
  const { extension, mimeType, fileName } = read;
  let result: SavedInbound;
  try {
    const saved = await files.save({
      binding: media.binding, jobId, extension, bytes: read.bytes, now: clock.now(),
    }, commitSaved && (() => {
      if (cancelled()) throw new Error("Inbound attachment is no longer current");
    }));
    result = { kind: "saved", ...saved, mimeType, fileName };
  } catch {
    return commitSaved && cancelled() ? { kind: "cancelled" } : { kind: "rejected", reason: "save_failed" };
  }
  // A role must account for a published file even if it retired just after save.
  if (commitSaved) await commitSaved(result);
  return cancelled() ? { kind: "cancelled" } : result;
}

export type UploadInboundResult =
  | { kind: "uploaded"; file: NonNullable<Extract<HostUploadResult, { kind: "uploaded" }>["file"]> }
  | { kind: "expired" }
  | { kind: "rejected" }
  | { kind: "cancelled" }
  | { kind: "retry" };

function validUpload(file: unknown, size: number): file is NonNullable<Extract<HostUploadResult, { kind: "uploaded" }>["file"]> {
  if (typeof file !== "object" || file === null) return false;
  const value = file as Record<string, unknown>;
  return typeof value.id === "string" && value.id.length > 0 && value.id.length <= 128 &&
    typeof value.fileName === "string" && value.fileName.length > 0 && Array.from(value.fileName).length <= 255 &&
    typeof value.mimeType === "string" && value.mimeType.length > 0 && value.mimeType.length <= 128 &&
    Number.isSafeInteger(value.size) && value.size === size &&
    typeof value.path === "string" && value.path.length > 0 && value.path.length <= 4096 && !value.path.includes("\u0000");
}

export async function uploadInbound(
  media: JobMedia,
  jobId: string,
  host: HostMediaPort,
  files: MediaFileStore,
  clock: { now(): string },
  signal?: AbortSignal,
  isCurrent?: () => boolean,
): Promise<UploadInboundResult> {
  const cancelled = () => signal?.aborted || isCurrent?.() === false;
  if (cancelled()) return { kind: "cancelled" };
  if (media.path === null || media.savedAt === null || media.mimeType === null) return { kind: "rejected" };
  const savedAt = Date.parse(media.savedAt);
  if (!Number.isFinite(savedAt) || Date.parse(clock.now()) - savedAt >= MEDIA_RETENTION_MS) return { kind: "expired" };

  const read = await files.read(media.path, mediaLimit(media.kind));
  if (cancelled()) return { kind: "cancelled" };
  if (read.kind === "too_large" || read.kind === "invalid") return { kind: "rejected" };
  if (read.kind === "missing") return { kind: "expired" };
  if (read.bytes.byteLength === 0) return { kind: "rejected" };

  return uploadBytes(host, {
    fileName: media.fileName ?? safeUploadName(null, fileExtension(media.path) || "bin"),
    mimeType: media.mimeType, bytes: read.bytes, requestId: jobId,
  }, signal, cancelled);
}

async function uploadBytes(
  host: HostMediaPort, input: Parameters<HostMediaPort["uploadFile"]>[0],
  signal: AbortSignal | undefined, cancelled: () => boolean,
): Promise<Exclude<UploadInboundResult, { kind: "expired" }>> {
  if (cancelled()) return { kind: "cancelled" };
  let uploaded: HostUploadResult;
  try {
    uploaded = await host.uploadFile(input, signal);
  } catch {
    return cancelled() ? { kind: "cancelled" } : { kind: "retry" };
  }
  if (cancelled()) return { kind: "cancelled" };
  if (!uploaded || uploaded.kind === "unknown") return { kind: "retry" };
  if (uploaded.kind === "failed") return { kind: "rejected" };
  if (!validUpload(uploaded.file, input.bytes.byteLength)) return { kind: "retry" };
  return { kind: "uploaded", file: uploaded.file };
}

/** Group attachments belong to the live queue. Reuse the same limits and host validation without persisting an inbox file. */
export async function uploadGroupInbound(
  media: MediaAttachment, messageId: string, requestId: string, source: MediaSourcePort,
  host: HostMediaPort, clock: TimerClock, signal: AbortSignal, current: () => boolean,
): Promise<Exclude<AcquireInboundResult, SavedInbound> | Extract<UploadInboundResult, { kind: "uploaded" }>> {
  const read = await readInbound(media, messageId, source, clock, signal, current);
  if (read.kind !== "ready") return read;
  const uploaded = await uploadBytes(host, { bytes: read.bytes, fileName: read.fileName, mimeType: read.mimeType, requestId },
    signal, () => signal.aborted || !current());
  return uploaded.kind === "rejected" ? { kind: "rejected", reason: "source_rejected" } : uploaded;
}

export function mediaExpired(media: JobMedia, now: string): boolean {
  if (media.savedAt === null) return false;
  const savedAt = Date.parse(media.savedAt);
  return !Number.isFinite(savedAt) || Date.parse(now) - savedAt >= MEDIA_RETENTION_MS;
}

export function bindingStillMatches(media: JobMedia, bindings: readonly Binding[]): boolean {
  const current = bindings.find(binding => binding.chatId === media.binding.chatId);
  return current !== undefined && current.agentId === media.binding.agentId &&
    current.boundAt === media.binding.boundAt && current.ownerOpenId === media.binding.ownerOpenId;
}
