import { lstat, open, readdir, realpath, unlink } from "node:fs/promises";
import { join, relative } from "node:path";
import type { ZodType } from "zod";
import { G_EVENT_MAX_BYTES } from "../../shared/g-common.ts";
import { G_EVENT_FILE_SUFFIX, G_EVENT_INBOX_DIR, G_EVENT_MAX_FILES,
  GNoticeDataSchema, emptyNoticeData, type GNoticeData } from "../../shared/g-events.ts";
import { WriteChain } from "./chain.ts";
import { atomicWrite, readJsonStrict, StateWriteFence } from "./files.ts";
import { ensureDir } from "./paths.ts";

const eventFileName = /^[A-Za-z0-9._-]{1,128}\.json$/;

export function eventInboxDir(root: string): string {
  return join(root, G_EVENT_INBOX_DIR);
}

export async function ensureEventInbox(root: string): Promise<void> {
  await ensureDir(eventInboxDir(root));
}

async function inspect(file: string, kind: "directory" | "file") {
  try {
    const stat = await lstat(file, { bigint: true });
    if (kind === "directory" ? !stat.isDirectory() : !stat.isFile()) return undefined;
    if (stat.isSymbolicLink()) return undefined;
    return stat;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function validName(name: string): boolean {
  return name !== "." && name !== ".." && !name.includes("/") && !name.includes("\\") && eventFileName.test(name);
}

function sameFile(first: { dev: bigint; ino: bigint }, second: { dev: bigint; ino: bigint }) {
  return first.dev === second.dev && first.ino === second.ino;
}

export async function listEventFiles(root: string, signal?: AbortSignal): Promise<string[]> {
  signal?.throwIfAborted();
  const directory = eventInboxDir(root);
  const before = await inspect(directory, "directory");
  if (!before) return [];
  if (relative(directory, await realpath(directory)) !== "") return [];
  const entries = await readdir(directory, { withFileTypes: true });
  signal?.throwIfAborted();
  return entries
    .filter(entry => entry.isFile() && validName(entry.name) && entry.name.endsWith(G_EVENT_FILE_SUFFIX))
    .map(entry => entry.name)
    .sort()
    .slice(0, G_EVENT_MAX_FILES);
}

// Returns null when the named file is absent or is not an ordinary file.
// Oversized files reject instead of being read so the caller can diagnose them.
export async function readEventFile(root: string, name: string, signal?: AbortSignal): Promise<Buffer | null> {
  if (!validName(name)) return null;
  signal?.throwIfAborted();
  const directory = eventInboxDir(root);
  const directoryBefore = await inspect(directory, "directory");
  if (!directoryBefore) return null;
  const path = join(directory, name);
  const fileBefore = await inspect(path, "file");
  if (!fileBefore) return null;
  if (fileBefore.size > BigInt(G_EVENT_MAX_BYTES)) throw new RangeError("Event file exceeds the size limit");

  const handle = await open(path, "r");
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !sameFile(opened, fileBefore)) return null;
    const fileNow = await inspect(path, "file");
    if (!fileNow || !sameFile(fileNow, opened)) return null;
    const buffer = Buffer.alloc(G_EVENT_MAX_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > G_EVENT_MAX_BYTES) throw new RangeError("Event file exceeds the size limit");
    return buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

export async function removeEventFile(root: string, name: string): Promise<void> {
  if (!validName(name)) return;
  try {
    await unlink(join(eventInboxDir(root), name));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
}

// G6 keeps its notification queue beside the plugin state. It never touches
// state.json, so older state files keep loading unchanged.
export class NoticeStore {
  private readonly chain = new WriteChain();
  private readonly fence: StateWriteFence;
  private readonly root: string;
  private readonly path: string;
  private data: GNoticeData | null = null;

  constructor({ root }: { root: string }) {
    this.root = root;
    this.path = join(root, "notices.json");
    this.fence = new StateWriteFence(this.path);
  }

  private async reload(): Promise<void> {
    await this.fence.beforeLoad();
    this.data = await readJsonStrict(this.path, GNoticeDataSchema as ZodType<GNoticeData>) ?? emptyNoticeData();
  }

  load(): Promise<void> {
    return this.chain.run(async () => {
      try {
        await this.reload();
      } catch (error) {
        this.data = null;
        throw error;
      }
    });
  }

  get(): GNoticeData {
    if (!this.data) throw new Error("Notice state has not been loaded");
    return structuredClone(this.data);
  }

  update(mutator: (draft: GNoticeData) => void): Promise<GNoticeData> {
    return this.chain.run(async () => {
      this.fence.assertOpen();
      if (!this.data) await this.reload();
      const draft = this.get();
      mutator(draft);
      const next = GNoticeDataSchema.parse(draft);
      await ensureDir(this.root);
      await atomicWrite(this.path, JSON.stringify(next), this.fence);
      this.fence.assertOpen();
      this.data = next;
      return this.get();
    });
  }

  close(): Promise<void> {
    return this.fence.close();
  }

  drain(): Promise<void> {
    return this.chain.drain();
  }
}
