import { lstat, open, opendir, realpath, rename, unlink, type FileHandle } from "node:fs/promises";
import { join, relative } from "node:path";
import type { ZodType } from "zod";
import { G_EVENT_MAX_BYTES } from "../../shared/g-common.ts";
import { G_EVENT_BATCH, G_EVENT_FILE_SUFFIX, G_EVENT_INBOX_DIR, G_EVENT_PROCESSING_DIR,
  GNoticeDataSchema, emptyNoticeData, type GNoticeData } from "../../shared/g-events.ts";
import { logDiagnostic } from "../diag/log.ts";
import { WriteChain } from "./chain.ts";
import { atomicWrite, readJsonStrict, StateWriteFence } from "./files.ts";
import { ensureDir } from "./paths.ts";

const eventFileName = /^[A-Za-z0-9._-]{1,128}\.json$/;

export class InboxPathError extends Error {}
export class InboxIdentityError extends Error {}

export function eventInboxDir(root: string): string {
  return join(root, G_EVENT_INBOX_DIR);
}

export function eventProcessingDir(root: string): string {
  return join(root, G_EVENT_PROCESSING_DIR);
}

type DirectoryState = "ok" | "missing" | "invalid";

async function inspectDirectory(path: string): Promise<DirectoryState> {
  try {
    const stat = await lstat(path, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isDirectory()) return "invalid";
    if (relative(path, await realpath(path)) !== "") return "invalid";
    return "ok";
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "missing";
    throw error;
  }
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

async function assertDirs(root: string): Promise<void> {
  const inbox = await inspectDirectory(eventInboxDir(root));
  const processing = await inspectDirectory(eventProcessingDir(root));
  if (inbox !== "ok" || processing !== "ok") throw new InboxPathError("Unsafe inbox path");
}

export async function ensureEventInbox(root: string): Promise<void> {
  await ensureDir(eventInboxDir(root));
  await ensureDir(eventProcessingDir(root));
  await assertDirs(root);
}

export async function listEventFiles(root: string, signal?: AbortSignal, after: string | null = null):
  Promise<string[]> {
  if (signal?.aborted) return [];
  if (await inspectDirectory(eventInboxDir(root)) !== "ok") return [];
  async function collect(startAfter: string | null): Promise<{ names: string[]; found: boolean }> {
    const directory = await opendir(eventInboxDir(root));
    const names: string[] = [];
    let skipped = startAfter === null;
    let found = startAfter === null;
    try {
      for await (const entry of directory) {
        if (signal?.aborted) return { names: [], found: true };
        if (!entry.isFile() || !validName(entry.name) || !entry.name.endsWith(G_EVENT_FILE_SUFFIX)) continue;
        if (!skipped) {
          if (entry.name === startAfter) {
            skipped = true;
            found = true;
          }
          continue;
        }
        names.push(entry.name);
        if (names.length >= G_EVENT_BATCH) break;
      }
    } finally {
      try {
        await directory.close();
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ERR_DIR_CLOSED")) {
          logDiagnostic("INTERNAL", { operation: "notices.inbox.close" });
        }
      }
    }
    return { names, found };
  }
  const first = await collect(after);
  if (after !== null && !first.found) {
    const wrapped = await collect(null);
    return wrapped.names.sort();
  }
  return first.names.sort();
}

export async function listClaimedFiles(root: string, signal?: AbortSignal): Promise<string[]> {
  if (signal?.aborted) return [];
  if (await inspectDirectory(eventProcessingDir(root)) !== "ok") return [];
  const directory = await opendir(eventProcessingDir(root));
  const names: string[] = [];
  try {
    for await (const entry of directory) {
      if (signal?.aborted) return [];
      if (entry.isFile() && entry.name.endsWith(".claim") && !entry.name.includes("/") &&
          !entry.name.includes("\\") && entry.name.length <= 200) {
        names.push(entry.name);
        if (names.length >= G_EVENT_BATCH) break;
      }
    }
  } finally {
    try {
      await directory.close();
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ERR_DIR_CLOSED")) {
        logDiagnostic("INTERNAL", { operation: "notices.inbox.close" });
      }
    }
  }
  return names.sort();
}

// Returns null when the named file is absent, is not an ordinary file, or the
// reader was aborted at any point. Oversized files reject instead so the caller
// can diagnose them.
export async function readEventFile(root: string, name: string, signal?: AbortSignal): Promise<Buffer | null> {
  if (!validName(name) || signal?.aborted) return null;
  const directory = eventInboxDir(root);
  if (await inspectDirectory(directory) !== "ok") return null;
  const path = join(directory, name);
  const fileBefore = await inspect(path, "file");
  if (!fileBefore) return null;
  if (fileBefore.size > BigInt(G_EVENT_MAX_BYTES)) throw new RangeError("Event file exceeds the size limit");

  const handle = await open(path, "r");
  let primaryError: unknown;
  let finished = false;
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !sameFile(opened, fileBefore)) return null;
    const fileNow = await inspect(path, "file");
    if (!fileNow || !sameFile(fileNow, opened)) return null;
    const buffer = Buffer.alloc(G_EVENT_MAX_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      if (signal?.aborted) return null;
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > G_EVENT_MAX_BYTES) throw new RangeError("Event file exceeds the size limit");
    finished = true;
    if (signal?.aborted) return null;
    return buffer.subarray(0, offset);
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      await handle.close();
    } catch (error) {
      if (primaryError !== undefined || !finished) {
        logDiagnostic("INTERNAL", { operation: "notices.inbox.close" });
      } else {
        throw error;
      }
    }
  }
}

export async function removeEventFile(root: string, name: string): Promise<void> {
  if (!validName(name)) return;
  if (await inspectDirectory(eventInboxDir(root)) !== "ok") return;
  const path = join(eventInboxDir(root), name);
  if (!await inspect(path, "file")) return;
  try {
    await unlink(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
}

export type ClaimedEvent = {
  name: string;
  path: string;
  bytes: Buffer;
  remove(): Promise<boolean>;
  abandon(): Promise<boolean>;
  release(): Promise<void>;
};

// Claims one inbox file by renaming it into the plugin-owned processing
// directory. The returned object owns the only open handle; callers must
// release() it. remove() re-checks the handle identity against lstat and refuses
// to unlink a replaced file or a file outside the processing directory.
function originalName(claimName: string): string {
  const match = /^(.+\.json)\.[0-9a-f]{32}\.claim$/.exec(claimName);
  if (match) return match[1];
  const base = claimName.replace(/\.claim$/, "").replace(/\.json$/, "").slice(0, 60);
  return base + ".restored.json";
}

function alternateName(name: string, random: () => string): string {
  const base = name.replace(/\.json$/, "").slice(0, 60);
  const suffix = random().replace(/[^a-z0-9]/gi, "").slice(0, 16) || "restored";
  return base + "." + suffix + ".restored.json";
}

async function restoreClaim(root: string, path: string, name: string, handle: FileHandle, opened: { dev: bigint; ino: bigint },
  random: () => string): Promise<boolean> {
  if (await inspectDirectory(eventProcessingDir(root)) !== "ok" ||
      await inspectDirectory(eventInboxDir(root)) !== "ok") {
    logDiagnostic("G_INVALID_DATA", { operation: "notices.inbox.identity" });
    return false;
  }
  const named = await inspect(path, "file");
  if (!named) return true;
  const current = await handle.stat({ bigint: true });
  if (!sameFile(current, named) || !sameFile(current, opened)) {
    logDiagnostic("G_INVALID_DATA", { operation: "notices.inbox.identity" });
    return false;
  }
  const inbox = eventInboxDir(root);
  let destination = join(inbox, name);
  if (await inspect(destination, "file")) destination = join(inbox, alternateName(name, random));
  for (let attempt = 0; attempt < 3; attempt++) {
    const target = attempt === 0 ? destination : join(inbox, alternateName(name, random));
    if (attempt > 0 && await inspect(target, "file")) continue;
    try {
      await rename(path, target);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "EEXIST" && code !== "EPERM" && code !== "EBUSY") break;
    }
  }
  logDiagnostic("G_INVALID_DATA", { operation: "notices.inbox.identity" });
  return false;
}

function claimedObject(root: string, path: string, name: string, handle: FileHandle,
  opened: { dev: bigint; ino: bigint }, bytes: Buffer, random: () => string): ClaimedEvent {
  return {
    name,
    path,
    bytes,
    async remove() {
      let current: { dev: bigint; ino: bigint };
      try {
        current = await handle.stat({ bigint: true });
      } catch {
        logDiagnostic("G_INVALID_DATA", { operation: "notices.inbox.identity" });
        return false;
      }
      if (await inspectDirectory(eventProcessingDir(root)) !== "ok") {
        logDiagnostic("G_INVALID_DATA", { operation: "notices.inbox.identity" });
        return false;
      }
      const named = await inspect(path, "file");
      if (!named) return true;
      if (!sameFile(current, named) || !sameFile(current, opened)) {
        logDiagnostic("G_INVALID_DATA", { operation: "notices.inbox.identity" });
        return false;
      }
      try {
        await unlink(path);
        return true;
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return true;
        throw error;
      }
    },
    async abandon() {
      return await restoreClaim(root, path, name, handle, opened, random);
    },
    async release() {
      try {
        await handle.close();
      } catch {
        logDiagnostic("INTERNAL", { operation: "notices.inbox.close" });
      }
    },
  };
}

async function openClaim(root: string, path: string, name: string, signal?: AbortSignal,
  random: () => string = () => "restored"): Promise<ClaimedEvent | null> {
  const before = await inspect(path, "file");
  if (!before) return null;
  const handle = await open(path, "r");
  let owned = false;
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !sameFile(opened, before)) {
      throw new InboxIdentityError("Claimed file identity changed");
    }
    if (opened.size > BigInt(G_EVENT_MAX_BYTES)) {
      await handle.close().catch(() => {});
      owned = true;
      const named = await inspect(path, "file");
      if (named && sameFile(named, opened) &&
          await inspectDirectory(eventProcessingDir(root)) === "ok") {
        await unlink(path).catch(() => {});
      }
      throw new RangeError("Event file exceeds the size limit");
    }
    const buffer = Buffer.alloc(G_EVENT_MAX_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      if (signal?.aborted) {
        await restoreClaim(root, path, name, handle, opened, random);
        await handle.close().catch(() => logDiagnostic("INTERNAL", { operation: "notices.inbox.close" }));
        owned = true;
        return null;
      }
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > G_EVENT_MAX_BYTES) {
      await handle.close().catch(() => {});
      owned = true;
      const named = await inspect(path, "file");
      if (named && sameFile(named, opened) &&
          await inspectDirectory(eventProcessingDir(root)) === "ok") {
        await unlink(path).catch(() => {});
      }
      throw new RangeError("Event file exceeds the size limit");
    }
    if (signal?.aborted) {
      await restoreClaim(root, path, name, handle, opened, random);
      await handle.close().catch(() => logDiagnostic("INTERNAL", { operation: "notices.inbox.close" }));
      owned = true;
      return null;
    }
    owned = true;
    return claimedObject(root, path, name, handle, opened, buffer.subarray(0, offset), random);
  } finally {
    if (!owned) {
      try {
        await handle.close();
      } catch {
        logDiagnostic("INTERNAL", { operation: "notices.inbox.close" });
      }
    }
  }
}

// Claims one inbox file by renaming it into the plugin-owned processing
// directory. The returned object owns the only open handle; callers must
// release() it. remove() re-checks every level below the data root immediately
// before unlink and refuses a replaced file or a replaced directory.
export async function claimEventFile(
  root: string,
  name: string,
  random: () => string,
  signal?: AbortSignal,
): Promise<ClaimedEvent | null> {
  if (!validName(name) || signal?.aborted) return null;
  await assertDirs(root);
  const source = join(eventInboxDir(root), name);
  const before = await inspect(source, "file");
  if (!before) return null;
  if (signal?.aborted) return null;
  const claimedPath = join(eventProcessingDir(root), name + "." + random() + ".claim");
  try {
    await rename(source, claimedPath);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  const after = await inspect(claimedPath, "file");
  if (!after) throw new InboxIdentityError("Claimed file is not an ordinary file");
  return await openClaim(root, claimedPath, name, signal, random);
}

export async function adoptClaimedFile(root: string, name: string, signal?: AbortSignal,
  random: () => string = () => "restored"): Promise<ClaimedEvent | null> {
  if (!name.endsWith(".claim") || name.includes("/") || name.includes("\\") || name.length > 200) return null;
  await assertDirs(root);
  return await openClaim(root, join(eventProcessingDir(root), name), originalName(name), signal, random);
}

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
