import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, renameSync } from "node:fs";
import { lstat, open, readdir, rename, rm, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import {
  GOperationResultSchema,
  GRequestScopeSchema,
  gRequestKey,
  type GOperationResult,
  type GRequestScope,
} from "../../shared/g-common.ts";
import type { Binding } from "../../shared/state.ts";
import { UserFacingError } from "../core/errors.ts";
import { logDiagnostic } from "../diag/log.ts";
import { WriteChain } from "./chain.ts";
import { atomicWrite, readJsonStrict, StoreCorruptError } from "./files.ts";
import { ensureDir } from "./paths.ts";

export const MEDIA_ROOT_NAME = "media";
export const MEDIA_REQUEST_FILE = "outbound.json";
export const MEDIA_REQUEST_MAX_RECORDS = 200;
export const MEDIA_REQUEST_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TEMP_MAX_AGE_MS = 60 * 60 * 1000;
const isoTime = z.string().min(1).max(40);
const savedListeners = new Map<string, Set<() => void>>();

export function onMediaSaved(root: string, listener: () => void): () => void {
  let listeners = savedListeners.get(root);
  if (!listeners) {
    listeners = new Set();
    savedListeners.set(root, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners!.delete(listener);
    if (listeners!.size === 0) savedListeners.delete(root);
  };
}

function notifyMediaSaved(root: string) {
  for (const listener of savedListeners.get(root) ?? []) {
    try {
      listener();
    } catch {
      // A listener must not fail the save it observes.
    }
  }
}

type SaveHandle = {
  writeFile(data: Uint8Array): Promise<unknown>;
  sync(): Promise<unknown>;
  close(): Promise<unknown>;
};

export interface MediaWriteIo {
  open(path: string, flags: "wx"): Promise<SaveHandle>;
  rename(source: string, destination: string): Promise<unknown>;
  rm(path: string, options?: { force?: boolean; recursive?: boolean }): Promise<unknown>;
}

const nodeWriteIo: MediaWriteIo = {
  open: (path, flags) => open(path, flags),
  rename: (source, destination) => rename(source, destination),
  rm: (path, options) => rm(path, options),
};

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// The directory name is derived from the binding generation, never from a
// message or a path a user controls.
export function mediaBindingDir(binding: Pick<Binding, "agentId" | "chatId" | "boundAt">): string {
  return sha256(JSON.stringify([binding.agentId, binding.chatId, binding.boundAt])).slice(0, 32);
}

export type SavedMedia = { path: string; savedAt: string };

export type MediaReadResult =
  | { kind: "ok"; bytes: Uint8Array; size: number }
  | { kind: "too_large" }
  | { kind: "missing" }
  | { kind: "invalid" };

export class MediaFileStore {
  readonly root: string;
  readonly mediaRoot: string;
  private readonly io: MediaWriteIo;

  constructor({ root, io }: { root: string; io?: Partial<MediaWriteIo> }) {
    this.root = root;
    this.mediaRoot = join(root, MEDIA_ROOT_NAME);
    this.io = { ...nodeWriteIo, ...io };
  }

  private resolveInside(path: string): string | null {
    if (typeof path !== "string" || path.length === 0 || isAbsolute(path)) return null;
    const target = join(this.root, path);
    const rel = relative(this.mediaRoot, target);
    if (rel === "" || rel.startsWith(".." + sep) || rel === ".." || isAbsolute(rel)) return null;
    return target;
  }

  // Writes one job's bytes under media/<binding>/ with an internal name. A
  // retry after a crash reuses an identical file instead of accumulating copies.
  save(input: {
    binding: Pick<Binding, "agentId" | "chatId" | "boundAt">;
    jobId: string;
    extension: string;
    bytes: Uint8Array;
    now: string;
  }, beforePublish?: () => void): Promise<SavedMedia> {
    const directory = join(this.mediaRoot, mediaBindingDir(input.binding));
    const fileName = sha256(input.jobId).slice(0, 32) + "." + input.extension;
    const destination = join(directory, fileName);
    return (async () => {
      await ensureDir(directory);
      try {
        const current = await stat(destination);
        if (current.isFile() && current.size === input.bytes.byteLength) {
          notifyMediaSaved(this.root);
          return { path: this.relativePath(destination), savedAt: input.now };
        }
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
      beforePublish?.();
      const temporary = join(directory, "." + fileName + "." + randomUUID() + ".tmp");
      let primary: unknown;
      let failed = false;
      let handle: SaveHandle | undefined;
      try {
        handle = await this.io.open(temporary, "wx");
        await handle.writeFile(input.bytes);
        await handle.sync();
      } catch (error) {
        failed = true;
        primary = error;
      }
      if (handle) {
        try {
          await handle.close();
        } catch (error) {
          if (!failed) {
            failed = true;
            primary = error;
          } else {
            logDiagnostic("INTERNAL", { operation: "media.save.close" });
          }
        }
      }
      if (!failed) {
        try {
          if (beforePublish) {
            beforePublish();
            renameSync(temporary, destination);
          } else {
            await this.io.rm(destination, { force: true });
            await this.io.rename(temporary, destination);
          }
        } catch (error) {
          failed = true;
          primary = error;
        }
      }
      if (failed) {
        try {
          await this.io.rm(temporary, { force: true });
        } catch {
          logDiagnostic("INTERNAL", { operation: "media.save.temp" });
        }
        throw primary;
      }
      notifyMediaSaved(this.root);
      return { path: this.relativePath(destination), savedAt: input.now };
    })();
  }

  private relativePath(path: string): string {
    return relative(this.root, path).split(sep).join("/");
  }

  async read(path: string, maxBytes: number): Promise<MediaReadResult> {
    const target = this.resolveInside(path);
    if (!target) return { kind: "invalid" };
    let handle;
    try {
      handle = await open(target, "r");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return { kind: "missing" };
      return { kind: "invalid" };
    }
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile() || before.size <= 0n) return { kind: "invalid" };
      if (before.size > BigInt(maxBytes)) return { kind: "too_large" };
      const buffer = Buffer.alloc(Number(before.size));
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      const after = await handle.stat({ bigint: true });
      if (offset !== buffer.length || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
        return { kind: "invalid" };
      }
      return { kind: "ok", bytes: new Uint8Array(buffer), size: offset };
    } catch {
      return { kind: "invalid" };
    } finally {
      await handle.close().catch(() => {});
    }
  }

  async remove(path: string): Promise<void> {
    const target = this.resolveInside(path);
    if (!target) return;
    await this.io.rm(target, { force: true });
  }

  async exists(path: string): Promise<boolean> {
    const target = this.resolveInside(path);
    if (!target) return false;
    try {
      return (await lstat(target)).isFile();
    } catch {
      return false;
    }
  }

  async hasFiles(): Promise<boolean> {
    try {
      for (const directory of await readdir(this.mediaRoot, { withFileTypes: true })) {
        if (!directory.isDirectory() || directory.isSymbolicLink()) continue;
        for (const name of await readdir(join(this.mediaRoot, directory.name))) {
          if (name.endsWith(".tmp")) continue;
          try {
            if ((await lstat(join(this.mediaRoot, directory.name, name))).isFile()) return true;
          } catch {
            // Ignore entries removed during the scan.
          }
        }
      }
    } catch {
      return false;
    }
    return false;
  }

  // Deletes files older than the retention window and stale temporaries.
  // Symlinks and junctions are never followed.
  async cleanup(now: string): Promise<number> {
    return (await this.cleanupDetailed(now)).removed;
  }

  async cleanupDetailed(now: string, current = () => true): Promise<{ removed: number; remaining: number }> {
    const nowMs = Date.parse(now);
    if (!Number.isFinite(nowMs)) throw new Error("INVALID_TIME");
    let removed = 0;
    let remainingFiles = 0;
    let directories: string[];
    try {
      directories = (await readdir(this.mediaRoot, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && !entry.isSymbolicLink())
        .map(entry => join(this.mediaRoot, entry.name));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return { removed: 0, remaining: 0 };
      throw error;
    }
    for (const directory of directories) {
      if (!current()) break;
      let names: string[];
      try {
        names = await readdir(directory);
      } catch {
        continue;
      }
      let remaining = 0;
      for (const name of names) {
        if (!current()) break;
        const path = join(directory, name);
        let entry;
        try {
          entry = await lstat(path, { bigint: true });
        } catch {
          continue;
        }
        if (!entry.isFile() || entry.isSymbolicLink()) {
          remaining++;
          remainingFiles++;
          continue;
        }
        const age = nowMs - Number(entry.mtimeMs);
        const staleTemp = name.endsWith(".tmp") && age > TEMP_MAX_AGE_MS;
        const expired = age >= 7 * 24 * 60 * 60 * 1000;
        if (staleTemp || expired) {
          if (!current()) break;
          try {
            await this.io.rm(path, { force: true });
            removed++;
          } catch {
            remaining++;
            remainingFiles++;
            if (current()) logDiagnostic("INTERNAL", { operation: "media.cleanup.file" });
          }
        } else {
          remaining++;
          remainingFiles++;
        }
      }
      if (remaining === 0 && current()) await this.io.rm(directory, { recursive: false, force: true }).catch(() => {});
    }
    return { removed, remaining: remainingFiles };
  }
}

export type MediaStoredStage =
  | { status: "started" }
  | { status: "uploaded"; key: string }
  | { status: "sending"; key: string; uuid: string }
  | GOperationResult;

const MediaStoredStageSchema = z.union([
  z.object({ status: z.literal("started") }).strict(),
  z.object({ status: z.literal("uploaded"), key: z.string().min(1).max(1024) }).strict(),
  z.object({ status: z.literal("sending"), key: z.string().min(1).max(1024), uuid: z.string().min(1).max(64) }).strict(),
  GOperationResultSchema,
]);

const StoredRecordSchema = z
  .object({
    scope: GRequestScopeSchema,
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    state: MediaStoredStageSchema,
    createdAt: isoTime,
    updatedAt: isoTime,
  })
  .strict();

const StoredRequestsSchema = z
  .object({ version: z.literal(2), records: z.array(StoredRecordSchema).max(1000) })
  .strict();

export type MediaAdmission =
  | { kind: "new" }
  | { kind: "reuse"; state: MediaStoredStage }
  | { kind: "conflict" }
  | { kind: "busy" };

type StoredRecord = z.infer<typeof StoredRecordSchema>;

type SharedRequestState = { records: StoredRecord[] | null; chain: WriteChain };
const sharedRequestStates = new Map<string, SharedRequestState>();

function terminal(state: MediaStoredStage): boolean {
  return state.status === "confirmed" || state.status === "rejected" || state.status === "uncertain";
}

// G1 outbound idempotency records live beside the media files. The write chain
// serializes admission and settlement; persisted uploaded/sending stages make
// restart recovery safe without asking Feishu again.
export class MediaRequestStore {
  readonly key: string;
  private readonly path: string;
  private readonly shared: SharedRequestState;
  private readonly now: () => string;
  private readonly maxRecords: number;
  private readonly ttlMs: number;
  private readonly signal?: AbortSignal;

  constructor({ root, now, maxRecords = MEDIA_REQUEST_MAX_RECORDS, ttlMs = MEDIA_REQUEST_TTL_MS, signal }: {
    root: string;
    now?: () => string;
    maxRecords?: number;
    ttlMs?: number;
    signal?: AbortSignal;
  }) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.key = realpathSync.native(root);
    this.path = join(this.key, MEDIA_ROOT_NAME, MEDIA_REQUEST_FILE);
    const existing = sharedRequestStates.get(this.key);
    if (existing) {
      this.shared = existing;
    } else {
      this.shared = { records: null, chain: new WriteChain() };
      sharedRequestStates.set(this.key, this.shared);
    }
    this.now = now ?? (() => new Date().toISOString());
    this.maxRecords = maxRecords;
    this.ttlMs = ttlMs;
    this.signal = signal;
  }

  private get chain(): WriteChain {
    return this.shared.chain;
  }

  private get records(): StoredRecord[] | null {
    return this.shared.records;
  }

  private set records(value: StoredRecord[] | null) {
    this.shared.records = value;
  }

  private async reload(): Promise<void> {
    const stored = await readJsonStrict(this.path, StoredRequestsSchema);
    this.signal?.throwIfAborted();
    this.records = stored?.records ?? [];
  }

  private async ensure(): Promise<StoredRecord[]> {
    if (this.records === null) {
      try {
        await this.reload();
      } catch (error) {
        if (error instanceof StoreCorruptError) throw new UserFacingError("STORE_CORRUPT");
        throw error;
      }
    }
    return this.records!;
  }

  private prune(records: StoredRecord[]): StoredRecord[] {
    const nowMs = Date.parse(this.now());
    if (!Number.isFinite(nowMs)) return records;
    return records.filter(record => {
      const updated = Date.parse(record.updatedAt);
      return Number.isFinite(updated) && nowMs - updated < this.ttlMs;
    });
  }

  private async persist(records: StoredRecord[]): Promise<void> {
    await ensureDir(join(this.key, MEDIA_ROOT_NAME));
    const signal = this.signal;
    signal?.throwIfAborted();
    await atomicWrite(this.path, JSON.stringify({ version: 2, records }), undefined,
      signal && (() => signal.throwIfAborted()));
    this.records = records;
  }

  private find(records: StoredRecord[], key: string): StoredRecord | undefined {
    return records.find(entry => gRequestKey(entry.scope) === key);
  }

  private run<T>(operation: () => Promise<T>): Promise<T> {
    return this.chain.run(() => {
      this.signal?.throwIfAborted();
      return operation();
    });
  }

  load(): Promise<void> {
    // A role may be reacquiring its lease after another process wrote the ledger.
    return this.run(() => this.signal ? this.reload() : this.ensure().then(() => {}));
  }

  lookup(scope: GRequestScope): Promise<MediaStoredStage | undefined> {
    return this.run(async () => this.find(await this.ensure(), gRequestKey(scope))?.state);
  }

  admit(scope: GRequestScope, fingerprint: string): Promise<MediaAdmission> {
    return this.run(async () => {
      const current = this.prune(await this.ensure());
      const key = gRequestKey(scope);
      const record = this.find(current, key);
      if (record) {
        if (record.fingerprint !== fingerprint) return { kind: "conflict" };
        return { kind: "reuse", state: record.state };
      }
      if (current.length >= this.maxRecords) {
        if (current !== this.records) await this.persist(current);
        return { kind: "busy" };
      }
      const now = this.now();
      await this.persist([...current, { scope, fingerprint, state: { status: "started" }, createdAt: now, updatedAt: now }]);
      return { kind: "new" };
    });
  }

  begin(scope: GRequestScope, fingerprint: string): Promise<MediaAdmission> {
    return this.admit(scope, fingerprint);
  }

  markUploaded(scope: GRequestScope, fingerprint: string, key: string): Promise<MediaStoredStage> {
    return this.run(async () => {
      const records = this.prune(await this.ensure());
      const index = records.findIndex(entry => gRequestKey(entry.scope) === gRequestKey(scope));
      if (index < 0) throw new UserFacingError("G_REQUEST_CONFLICT");
      const record = records[index];
      if (record.fingerprint !== fingerprint) throw new UserFacingError("G_REQUEST_CONFLICT");
      if (record.state.status === "started") {
        const next = [...records];
        next[index] = { ...record, state: { status: "uploaded", key }, updatedAt: this.now() };
        await this.persist(next);
        return next[index].state;
      }
      return record.state;
    });
  }

  markSending(scope: GRequestScope, fingerprint: string, key: string, uuid: string): Promise<{ state: MediaStoredStage; claimed: boolean }> {
    return this.run(async () => {
      const records = this.prune(await this.ensure());
      const index = records.findIndex(entry => gRequestKey(entry.scope) === gRequestKey(scope));
      if (index < 0) throw new UserFacingError("G_REQUEST_CONFLICT");
      const record = records[index];
      if (record.fingerprint !== fingerprint) throw new UserFacingError("G_REQUEST_CONFLICT");
      if (record.state.status === "started" || record.state.status === "uploaded") {
        const next = [...records];
        next[index] = { ...record, state: { status: "sending", key, uuid }, updatedAt: this.now() };
        await this.persist(next);
        return { state: next[index].state, claimed: true };
      }
      return { state: record.state, claimed: false };
    });
  }

  settle(scope: GRequestScope, fingerprint: string, result: GOperationResult): Promise<MediaStoredStage> {
    return this.run(async () => {
      const records = this.prune(await this.ensure());
      const index = records.findIndex(entry => gRequestKey(entry.scope) === gRequestKey(scope));
      if (index < 0) {
        const now = this.now();
        const next = [...records, { scope, fingerprint, state: result, createdAt: now, updatedAt: now }];
        await this.persist(next);
        return result;
      }
      const record = records[index];
      if (record.fingerprint !== fingerprint) throw new UserFacingError("G_REQUEST_CONFLICT");
      const current = record.state;
      // Terminal results are monotonic. A late unknown may upgrade to
      // confirmed, but never downgrade a confirmed/rejected result.
      if (current.status === "confirmed") return current;
      if (current.status === "rejected") return current;
      if (current.status === "uncertain" && result.status !== "confirmed") return current;
      if (current.status === "uncertain" && result.status === "confirmed") {
        const next = [...records];
        next[index] = { ...record, state: result, updatedAt: this.now() };
        await this.persist(next);
        return result;
      }
      if (terminal(current) && current.status !== result.status) return current;
      const next = [...records];
      next[index] = { ...record, state: result, updatedAt: this.now() };
      await this.persist(next);
      return result;
    });
  }

  drain(): Promise<void> {
    return this.chain.drain();
  }

  close(): Promise<void> {
    return this.drain();
  }
}
