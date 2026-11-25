import { createHash, randomUUID } from "node:crypto";
import { lstat, open, readdir, rename, rm, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import {
  GRequestRecordSchema,
  gRequestKey,
  matchGRequest,
  type GOperationResult,
  type GRequestRecord,
  type GRequestScope,
} from "../../shared/g-common.ts";
import type { Binding } from "../../shared/state.ts";
import { UserFacingError } from "../core/errors.ts";
import { WriteChain } from "./chain.ts";
import { atomicWrite, readJsonStrict, StoreCorruptError } from "./files.ts";
import { ensureDir } from "./paths.ts";

export const MEDIA_ROOT_NAME = "media";
export const MEDIA_REQUEST_FILE = "outbound.json";
const MAX_REQUEST_RECORDS = 200;
const TEMP_MAX_AGE_MS = 60 * 60 * 1000;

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

  constructor({ root }: { root: string }) {
    this.root = root;
    this.mediaRoot = join(root, MEDIA_ROOT_NAME);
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
  }): Promise<SavedMedia> {
    const directory = join(this.mediaRoot, mediaBindingDir(input.binding));
    const fileName = sha256(input.jobId).slice(0, 32) + "." + input.extension;
    const destination = join(directory, fileName);
    return (async () => {
      await ensureDir(directory);
      try {
        const current = await stat(destination);
        if (current.isFile() && current.size === input.bytes.byteLength) {
          return { path: this.relativePath(destination), savedAt: input.now };
        }
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
      const temporary = join(directory, "." + fileName + "." + randomUUID() + ".tmp");
      const handle = await open(temporary, "wx", 0o600);
      try {
        try {
          await handle.writeFile(input.bytes);
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rm(destination, { force: true });
        await rename(temporary, destination);
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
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
    await rm(target, { force: true });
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

  // Deletes files older than the retention window and stale temporaries.
  // Symlinks and junctions are never followed.
  async cleanup(now: string): Promise<number> {
    const nowMs = Date.parse(now);
    if (!Number.isFinite(nowMs)) throw new Error("INVALID_TIME");
    let removed = 0;
    let directories: string[];
    try {
      directories = (await readdir(this.mediaRoot, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && !entry.isSymbolicLink())
        .map(entry => join(this.mediaRoot, entry.name));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return 0;
      throw error;
    }
    for (const directory of directories) {
      let names: string[];
      try {
        names = await readdir(directory);
      } catch {
        continue;
      }
      let remaining = 0;
      for (const name of names) {
        const path = join(directory, name);
        let entry;
        try {
          entry = await lstat(path, { bigint: true });
        } catch {
          continue;
        }
        if (!entry.isFile() || entry.isSymbolicLink()) {
          remaining++;
          continue;
        }
        const age = nowMs - Number(entry.mtimeMs);
        const staleTemp = name.endsWith(".tmp") && age > TEMP_MAX_AGE_MS;
        const expired = age >= 7 * 24 * 60 * 60 * 1000;
        if (staleTemp || expired) {
          await rm(path, { force: true });
          removed++;
        } else {
          remaining++;
        }
      }
      if (remaining === 0) await rm(directory, { recursive: false, force: true }).catch(() => {});
    }
    return removed;
  }
}

const StoredRequestsSchema = z
  .object({ version: z.literal(1), records: z.array(GRequestRecordSchema).max(MAX_REQUEST_RECORDS) })
  .strict();

export type MediaRequestBegin =
  | { kind: "new" }
  | { kind: "reuse"; state: GRequestRecord["state"] }
  | { kind: "conflict" }
  | { kind: "busy" };

// G1 outbound idempotency records live beside the media files. The write chain
// serializes load, admission and settlement so restarts replay one result.
export class MediaRequestStore {
  private readonly root: string;
  private readonly path: string;
  private readonly chain = new WriteChain();
  private records: GRequestRecord[] | null = null;

  constructor({ root }: { root: string }) {
    this.root = root;
    this.path = join(root, MEDIA_ROOT_NAME, MEDIA_REQUEST_FILE);
  }

  private async reload(): Promise<void> {
    const stored = await readJsonStrict(this.path, StoredRequestsSchema);
    this.records = stored?.records ?? [];
  }

  private async ensure(): Promise<GRequestRecord[]> {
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

  private async persist(records: GRequestRecord[]): Promise<void> {
    await ensureDir(join(this.root, MEDIA_ROOT_NAME));
    await atomicWrite(this.path, JSON.stringify({ version: 1, records }));
    this.records = records;
  }

  load(): Promise<void> {
    return this.chain.run(() => this.ensure().then(() => {}));
  }

  lookup(scope: GRequestScope, fingerprint: string): Promise<MediaRequestBegin> {
    return this.chain.run(async () => {
      const records = await this.ensure();
      const key = gRequestKey(scope);
      const record = records.find(entry => gRequestKey(entry.scope) === key);
      const match = matchGRequest(record, key, fingerprint);
      if (match.status === "new") return { kind: "new" };
      if (match.status === "conflict") return { kind: "conflict" };
      return { kind: "reuse", state: match.state };
    });
  }

  begin(scope: GRequestScope, fingerprint: string): Promise<MediaRequestBegin> {
    return this.chain.run(async () => {
      const records = await this.ensure();
      const key = gRequestKey(scope);
      const record = records.find(entry => gRequestKey(entry.scope) === key);
      const match = matchGRequest(record, key, fingerprint);
      if (match.status === "conflict") return { kind: "conflict" };
      if (match.status === "reuse") return { kind: "reuse", state: match.state };

      const next = [...records];
      if (next.length >= MAX_REQUEST_RECORDS) {
        const evict = next.findIndex(entry => entry.state.status !== "started");
        if (evict < 0) return { kind: "busy" };
        next.splice(evict, 1);
      }
      next.push({ scope, fingerprint, state: { status: "started" } });
      await this.persist(next);
      return { kind: "new" };
    });
  }

  settle(scope: GRequestScope, fingerprint: string, result: GOperationResult): Promise<void> {
    return this.chain.run(async () => {
      const records = await this.ensure();
      const key = gRequestKey(scope);
      const index = records.findIndex(entry => gRequestKey(entry.scope) === key);
      if (index < 0) {
        const next = [...records, { scope, fingerprint, state: result }];
        await this.persist(next);
        return;
      }
      const current = records[index];
      if (current.fingerprint !== fingerprint) throw new UserFacingError("G_REQUEST_CONFLICT");
      const next = [...records];
      next[index] = { ...current, state: result };
      await this.persist(next);
    });
  }

  drain(): Promise<void> {
    return this.chain.drain();
  }

  close(): Promise<void> {
    return this.drain();
  }
}
