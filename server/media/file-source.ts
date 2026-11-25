import { lstat, open, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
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
  lstat(path: string, options: { bigint: true }): Promise<Stats>;
}

const nodeIo: FileIo = {
  open: path => open(path, "r"),
  realpath: path => realpath(path),
  lstat: (path, options) => lstat(path, options),
};

export type OutboundRejectReason = "unsafe_path" | "too_large" | "empty" | "invalid_type";

export type OutboundRead =
  | { kind: "ok"; bytes: Uint8Array; size: number; fileName: string; mimeType: string; mediaKind: "image" | "file" }
  | { kind: "rejected"; reason: OutboundRejectReason };

function sameFile(first: Stats, second: Stats): boolean {
  return first.dev === second.dev && first.ino === second.ino && first.size === second.size;
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

// G1: checks every component below the real cwd for symbolic links, junctions
// and reparse points, then proves the opened fd is the same object that was
// checked and reads only from that fd. The short window between the final
// lstat and open is a documented limitation (same trust boundary as the agent
// process, which can already read the user's files).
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
  let targetStat: Stats | undefined;
  try {
    canonicalRoot = await io.realpath(root);
    const rootStat = await io.lstat(canonicalRoot, { bigint: true });
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return { kind: "rejected", reason: "unsafe_path" };
    target = resolve(canonicalRoot, checked.normalized);
    if (!inside(canonicalRoot, target)) return { kind: "rejected", reason: "unsafe_path" };
    name = basename(target);
    mediaKind = mediaKindForName(name);
    limit = mediaKind === "image" ? maxImageBytes : maxFileBytes;

    const parts = relative(canonicalRoot, target).split(sep);
    let current = canonicalRoot;
    for (let index = 0; index < parts.length; index++) {
      current = join(current, parts[index]);
      const stat = await io.lstat(current, { bigint: true });
      if (stat.isSymbolicLink()) return { kind: "rejected", reason: "unsafe_path" };
      if (index === parts.length - 1) {
        if (!stat.isFile()) return { kind: "rejected", reason: "unsafe_path" };
        targetStat = stat;
      } else if (!stat.isDirectory()) {
        return { kind: "rejected", reason: "unsafe_path" };
      }
    }
  } catch {
    return { kind: "rejected", reason: "unsafe_path" };
  }

  if (!targetStat) return { kind: "rejected", reason: "unsafe_path" };
  if (targetStat.size <= 0n) return { kind: "rejected", reason: "empty" };
  if (targetStat.size > BigInt(limit)) return { kind: "rejected", reason: "too_large" };

  let handle: Handle | undefined;
  try {
    handle = await io.open(target, "r");
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !sameFile(opened, targetStat)) return { kind: "rejected", reason: "unsafe_path" };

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
