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
import { readBoundedStream } from "./read.ts";

export function newInboundMedia(attachment: MediaAttachment, appId: string, binding: Binding): JobMedia {
  return {
    kind: attachment.kind,
    fileKey: attachment.fileKey,
    fileName: attachment.fileName,
    appId,
    binding: { ...binding },
    stage: "queued",
    path: null,
    savedAt: null,
    mimeType: null,
    upload: null,
  };
}

export type AcquireInboundResult =
  | { kind: "saved"; path: string; savedAt: string; mimeType: string; fileName: string }
  | { kind: "rejected" }
  | { kind: "retry"; retryAfterMs?: number | null };

export async function acquireInbound(
  media: JobMedia,
  jobId: string,
  source: MediaSourcePort,
  files: MediaFileStore,
  clock: TimerClock & { now(): string },
  signal?: AbortSignal,
): Promise<AcquireInboundResult> {
  const limit = mediaLimit(media.kind);
  let opened;
  try {
    opened = await source.openResource({ messageId: jobId, fileKey: media.fileKey, kind: media.kind }, signal);
  } catch {
    return { kind: "retry" };
  }
  if (opened.kind === "rejected") return { kind: "rejected" };
  if (opened.kind === "rate_limited") return { kind: "retry", retryAfterMs: opened.retryAfterMs };
  if (opened.kind === "unknown") return { kind: "retry" };
  if (opened.declaredSize !== null && opened.declaredSize > limit) return { kind: "rejected" };

  const read = await readBoundedStream(opened.stream, limit, MEDIA_DOWNLOAD_TIMEOUT_MS, clock);
  if (read.kind === "too_large") return { kind: "rejected" };
  if (read.kind !== "ok") return { kind: "retry" };
  if (read.bytes.byteLength === 0) return { kind: "rejected" };

  let extension: string;
  let mimeType: string;
  let fileName: string;
  if (media.kind === "image") {
    const image = inspectInboundImage(read.bytes);
    if (!image) return { kind: "rejected" };
    extension = image.extension;
    mimeType = image.mimeType;
    fileName = safeUploadName(media.fileName, extension);
  } else {
    extension = fileExtension(media.fileName) || "bin";
    mimeType = mimeTypeForName(media.fileName ?? "");
    fileName = safeUploadName(media.fileName, extension);
  }

  try {
    const saved = await files.save({
      binding: media.binding, jobId, extension, bytes: read.bytes, now: clock.now(),
    });
    return { kind: "saved", ...saved, mimeType, fileName };
  } catch {
    return { kind: "rejected" };
  }
}

export type UploadInboundResult =
  | { kind: "uploaded"; file: NonNullable<Extract<HostUploadResult, { kind: "uploaded" }>["file"]> }
  | { kind: "expired" }
  | { kind: "rejected" }
  | { kind: "retry" };

function validUpload(file: Extract<HostUploadResult, { kind: "uploaded" }>["file"], size: number): boolean {
  return typeof file.id === "string" && file.id.length > 0 && file.id.length <= 128 &&
    typeof file.fileName === "string" && file.fileName.length > 0 && Array.from(file.fileName).length <= 255 &&
    typeof file.mimeType === "string" && file.mimeType.length > 0 && file.mimeType.length <= 128 &&
    Number.isSafeInteger(file.size) && file.size === size &&
    typeof file.path === "string" && file.path.length > 0 && file.path.length <= 4096 && !file.path.includes("\u0000");
}

export async function uploadInbound(
  media: JobMedia,
  jobId: string,
  host: HostMediaPort,
  files: MediaFileStore,
  clock: { now(): string },
  signal?: AbortSignal,
): Promise<UploadInboundResult> {
  if (media.path === null || media.savedAt === null || media.mimeType === null) return { kind: "rejected" };
  const savedAt = Date.parse(media.savedAt);
  if (!Number.isFinite(savedAt) || Date.parse(clock.now()) - savedAt >= MEDIA_RETENTION_MS) return { kind: "expired" };

  const read = await files.read(media.path, mediaLimit(media.kind));
  if (read.kind === "too_large") return { kind: "rejected" };
  if (read.kind === "invalid") return { kind: "rejected" };
  if (read.kind === "missing") return { kind: "expired" };
  if (read.bytes.byteLength === 0) return { kind: "rejected" };

  let uploaded;
  try {
    uploaded = await host.uploadFile({
      fileName: media.fileName ?? safeUploadName(null, fileExtension(media.path) || "bin"),
      mimeType: media.mimeType,
      bytes: read.bytes,
      requestId: jobId,
    }, signal);
  } catch {
    return { kind: "retry" };
  }
  if (uploaded.kind === "unknown") return { kind: "retry" };
  if (uploaded.kind === "failed") return { kind: "retry" };
  if (!validUpload(uploaded.file, read.bytes.byteLength)) return { kind: "retry" };
  return { kind: "uploaded", file: uploaded.file };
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
