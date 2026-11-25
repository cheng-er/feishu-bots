import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import {
  CardTemplateRegistryV1Schema,
  F7_REGISTRY_MAX_BYTES,
  type CardTemplateRegistryV1,
  type CardTemplateV1,
} from "../../shared/f7-cards.ts";
import { logDiagnostic } from "../diag/log.ts";

export type CardRegistrySnapshot = Readonly<{
  version: 1;
  cards: readonly Readonly<CardTemplateV1>[];
}>;

export const EMPTY_CARD_REGISTRY: CardRegistrySnapshot = Object.freeze({
  version: 1,
  cards: Object.freeze([]),
});

async function ifPresent<T>(operation: Promise<T>): Promise<T | undefined> {
  try {
    return await operation;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
}

async function inspectPath(path: string, kind: "directory" | "file") {
  const stat = await ifPresent(lstat(path, { bigint: true }));
  if (!stat) return;
  const expectedType = kind === "directory" ? stat.isDirectory() : stat.isFile();
  if (!expectedType || stat.isSymbolicLink() || relative(path, await realpath(path)) !== "") {
    throw new Error("Unexpected registry path");
  }
  return stat;
}

function sameFile(first: { dev: bigint; ino: bigint }, second: { dev: bigint; ino: bigint }) {
  return first.dev === second.dev && first.ino === second.ino;
}

async function readBoundedRegistryFile(
  root: string,
  fileName: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array | undefined> {
  if (!/^[a-z0-9.-]{1,64}$/.test(fileName)) throw new Error("Unexpected registry file name");
  if (!isAbsolute(root) || (process.platform === "win32" && !/^(?:\\\\\?\\)?[a-z]:[\\/]/i.test(root))) {
    throw new Error("Registry root must be absolute");
  }
  const canonicalRoot = await ifPresent(realpath(root));
  if (!canonicalRoot) return;
  if (!(await lstat(canonicalRoot)).isDirectory()) throw new Error("Registry root must be a directory");
  const directory = join(canonicalRoot, "extensions");
  const directoryBefore = await inspectPath(directory, "directory");
  if (!directoryBefore) return;
  const path = join(directory, fileName);
  const fileBefore = await inspectPath(path, "file");
  if (!fileBefore) return;
  if (fileBefore.size > BigInt(maxBytes)) throw new Error("Registry exceeds size limit");

  signal?.throwIfAborted();
  const handle = await open(path, "r");
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.size > BigInt(maxBytes) || !sameFile(opened, fileBefore)) {
      throw new Error("Unexpected opened registry file");
    }

    // Recheck the named paths before reading through the opened handle.
    const directoryNow = await inspectPath(directory, "directory");
    const fileNow = await inspectPath(path, "file");
    if (!directoryNow || !sameFile(directoryNow, directoryBefore) || !fileNow || !sameFile(fileNow, opened)) {
      throw new Error("Registry path changed during open");
    }

    const buffer = Buffer.alloc(maxBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) throw new Error("Registry exceeds size limit");
    return buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

/** Reads one bounded registry file from `<root>/extensions` with the same path checks as the F7 registry. */
export async function readRegistryFile(
  root: string,
  fileName: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array | undefined> {
  return readBoundedRegistryFile(root, fileName, maxBytes, signal);
}

async function readRegistry(root: string, signal?: AbortSignal) {
  return readBoundedRegistryFile(root, "cards.v1.json", F7_REGISTRY_MAX_BYTES, signal);
}

export function parseRegistryJson(json: string): unknown {
  const parsed: unknown = JSON.parse(json);
  const objects: Set<string>[] = [];
  // Native parsing checks syntax first. Scan complete string tokens and object
  // boundaries to check decoded names before relying on the parsed object.
  for (const [token, quoted, colon] of json.matchAll(/("(?:[^"\\]|\\.)*")([ \t\r\n]*:)?|[{}]/g)) {
    if (token === "{") {
      objects.push(new Set());
    } else if (token === "}") {
      objects.pop();
    } else {
      const text: string = JSON.parse(quoted);
      if (!text.isWellFormed()) throw new Error("Unpaired JSON surrogate");
      if (colon) {
        const keys = objects.at(-1)!;
        if (keys.has(text)) throw new Error("Duplicate JSON key");
        keys.add(text);
      }
    }
  }
  return parsed;
}

function freezeRegistry(registry: CardTemplateRegistryV1): CardRegistrySnapshot {
  for (const template of registry.cards) {
    Object.freeze(template.binding);
    for (const section of template.sections) Object.freeze(section);
    Object.freeze(template.sections);
    Object.freeze(template);
  }
  Object.freeze(registry.cards);
  return Object.freeze(registry);
}

// Pass the root resolved by store/paths.ts and the contribution's unload signal.
export async function loadRegistry(root: string, signal?: AbortSignal): Promise<CardRegistrySnapshot> {
  if (signal?.aborted) return EMPTY_CARD_REGISTRY;
  try {
    const bytes = await readRegistry(root, signal);
    if (signal?.aborted || !bytes) return EMPTY_CARD_REGISTRY;
    const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const registry = CardTemplateRegistryV1Schema.parse(parseRegistryJson(json));
    return freezeRegistry(registry);
  } catch {
    if (!signal?.aborted) logDiagnostic("F7_CONFIG_INVALID", { operation: "loadRegistry" });
    return EMPTY_CARD_REGISTRY;
  }
}
