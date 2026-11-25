import { open, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { fileExtension, imageBytesMatchName, mediaKindForName, mimeTypeForName, validateRelativePath } from "./model.ts";

type Stats = {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  size: bigint;
  dev: bigint;
  ino: bigint;
};
type Handle = {
  stat(options?: { bigint?: boolean }): Promise<Stats>;
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
};

export interface FileIo {
  open(path: string, flags: "r"): Promise<Handle>;
  realpath(path: string): Promise<string>;
  stat(path: string, options: { bigint: true }): Promise<Stats>;
}

const nodeIo: FileIo = {
  open: path => open(path, "r"),
  realpath: path => realpath(path),
  stat: (path, options) => stat(path, options),
};

export type OutboundRejectReason = "unsafe_path" | "too_large" | "empty" | "invalid_type";

export type OutboundRead =
  | { kind: "ok"; bytes: Uint8Array; size: number; fileName: string; mimeType: string; mediaKind: "image" | "file" }
  | { kind: "rejected"; reason: OutboundRejectReason };

function sameObject(first: Stats, second: Stats): boolean {
  return first.dev === second.dev && first.ino === second.ino;
}

function sameFile(first: Stats, second: Stats): boolean {
  return sameObject(first, second) && first.size === second.size;
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

// G1: opens the ordinary file first, then proves the opened fd and the named
// path are the same object inside the real cwd. A junction or symlink swap
// between the two observations therefore rejects instead of reading outside.
export async function readOutboundFile(
  root: string,
  relativePath: string,
  maxImageBytes: number,
  maxFileBytes: number,
  io: FileIo = nodeIo,
): Promise<OutboundRead> {
  const checked = validateRelativePath(relativePath);
  if (!checked.ok || !isAbsolute(root)) return { kind: "rejected", reason: "unsafe_path" };
  let canonicalRoot: string;
  let target: string;
  let name: string;
  let mediaKind: "image" | "file";
  let limit: number;
  try {
    canonicalRoot = await io.realpath(root);
    const rootStat = await io.stat(canonicalRoot, { bigint: true });
    if (!rootStat.isDirectory()) return { kind: "rejected", reason: "unsafe_path" };
    target = resolve(canonicalRoot, checked.normalized);
    if (!inside(canonicalRoot, target)) return { kind: "rejected", reason: "unsafe_path" };
    name = basename(target);
    mediaKind = mediaKindForName(name);
    limit = mediaKind === "image" ? maxImageBytes : maxFileBytes;
  } catch {
    return { kind: "rejected", reason: "unsafe_path" };
  }

  let handle: Handle | undefined;
  try {
    handle = await io.open(target, "r");
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) return { kind: "rejected", reason: "unsafe_path" };
    if (opened.size <= 0n) return { kind: "rejected", reason: "empty" };
    if (opened.size > BigInt(limit)) return { kind: "rejected", reason: "too_large" };

    // Both observations happen after the handle exists. The named path must
    // still resolve inside cwd and must describe the very object we opened.
    const realTarget = await io.realpath(target);
    if (!inside(canonicalRoot, realTarget)) return { kind: "rejected", reason: "unsafe_path" };
    const realStat = await io.stat(realTarget, { bigint: true });
    if (!realStat.isFile() || !sameFile(opened, realStat)) return { kind: "rejected", reason: "unsafe_path" };

    const buffer = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (offset !== buffer.length || !sameFile(after, opened)) return { kind: "rejected", reason: "unsafe_path" };
    const bytes = new Uint8Array(buffer);
    if (mediaKind === "image" && !imageBytesMatchName(name, bytes).ok) return { kind: "rejected", reason: "invalid_type" };
    return { kind: "ok", bytes, size: offset, fileName: name, mimeType: mimeTypeForName(name), mediaKind };
  } catch {
    return { kind: "rejected", reason: "unsafe_path" };
  } finally {
    await handle?.close().catch(() => {});
  }
}

// Exposed for the boundary tests: the canonical extension and MIME pair used
// for an outbound image.
export function outboundImageType(name: string): { extension: string; mimeType: string } {
  return { extension: fileExtension(name), mimeType: mimeTypeForName(name) };
}
