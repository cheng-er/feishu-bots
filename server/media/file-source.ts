import { lstat, open, realpath } from "node:fs/promises";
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
  lstat(path: string, options: { bigint: true }): Promise<Stats>;
  realpath(path: string): Promise<string>;
  open(path: string, flags: "r"): Promise<Handle>;
}

const nodeIo: FileIo = {
  lstat: path => lstat(path, { bigint: true }),
  realpath: path => realpath(path),
  open: (path, _flags) => open(path, "r"),
};

export type OutboundRead =
  | { kind: "ok"; bytes: Uint8Array; size: number; fileName: string; mimeType: string; mediaKind: "image" | "file" }
  | { kind: "rejected" };

function sameFile(first: Stats, second: Stats): boolean {
  return first.dev === second.dev && first.ino === second.ino && first.size === second.size;
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

// G1: validates and reads one ordinary file below the host-provided cwd. The
// opened handle must still be the object that was probed, the resolved path
// must stay below the real cwd, and a single handle serves the bounded read.
export async function readOutboundFile(
  root: string,
  relativePath: string,
  maxImageBytes: number,
  maxFileBytes: number,
  io: FileIo = nodeIo,
): Promise<OutboundRead> {
  const checked = validateRelativePath(relativePath);
  if (!checked.ok || !isAbsolute(root)) return { kind: "rejected" };
  let canonicalRoot: string;
  let target: string;
  let before: Stats;
  let name: string;
  let mediaKind: "image" | "file";
  try {
    canonicalRoot = await io.realpath(root);
    const rootStat = await io.lstat(canonicalRoot, { bigint: true });
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return { kind: "rejected" };
    target = resolve(canonicalRoot, checked.normalized);
    if (!inside(canonicalRoot, target)) return { kind: "rejected" };
    before = await io.lstat(target, { bigint: true });
    if (before.isSymbolicLink() || !before.isFile()) return { kind: "rejected" };
    const canonicalTarget = await io.realpath(target);
    if (!inside(canonicalRoot, canonicalTarget)) return { kind: "rejected" };
    name = basename(target);
    mediaKind = mediaKindForName(name);
    const limit = mediaKind === "image" ? maxImageBytes : maxFileBytes;
    if (before.size <= 0n || before.size > BigInt(limit)) return { kind: "rejected" };
  } catch {
    return { kind: "rejected" };
  }

  const limit = mediaKind === "image" ? maxImageBytes : maxFileBytes;
  let handle: Handle | undefined;
  try {
    handle = await io.open(target, "r");
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !sameFile(opened, before)) return { kind: "rejected" };
    const afterOpen = await io.realpath(target);
    if (!inside(canonicalRoot, afterOpen)) return { kind: "rejected" };

    const buffer = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (offset !== buffer.length || !sameFile(after, before)) return { kind: "rejected" };
    const bytes = new Uint8Array(buffer);
    if (mediaKind === "image" && !imageBytesMatchName(name, bytes).ok) return { kind: "rejected" };
    return { kind: "ok", bytes, size: offset, fileName: name, mimeType: mimeTypeForName(name), mediaKind };
  } catch {
    return { kind: "rejected" };
  } finally {
    await handle?.close().catch(() => {});
  }
}

// Exposed for the boundary tests: the canonical extension and MIME pair used
// for an outbound image.
export function outboundImageType(name: string): { extension: string; mimeType: string } {
  return { extension: fileExtension(name), mimeType: mimeTypeForName(name) };
}
