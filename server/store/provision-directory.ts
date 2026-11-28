import { createHash } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";

const marker = ".feishu-bot-operation";
function same(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}
function canonicalSyntax(path: string): void {
  if (!isAbsolute(path) || path.includes("\0") || !same(resolve(path), path)) throw new Error("Directory path must be absolute and canonical");
}
async function existingDirectory(path: string): Promise<string> {
  canonicalSyntax(path);
  const root = parse(path).root;
  let current = root;
  const prefixes: string[] = [];
  for (const segment of path.slice(root.length).split(/[\\/]/).filter(Boolean)) {
    current = join(current, segment);
    prefixes.push(current);
  }
  const [prefixStats, targetStat, actual] = await Promise.all([
    Promise.all(prefixes.map(prefix => lstat(prefix))),
    stat(path),
    realpath(path),
  ]);
  if (prefixStats.some(info => info.isSymbolicLink())) throw new Error("Directory alias is not allowed");
  if (!targetStat.isDirectory()) throw new Error("Path is not a directory");
  if (!same(actual, path)) throw new Error("Directory alias is not allowed");
  return actual;
}
export async function validatePresetDirectory(path: string): Promise<string> {
  return existingDirectory(path);
}
function suffix(operationId: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(operationId)) throw new Error("Invalid operation ID");
  return createHash("sha256").update(operationId).digest("hex").slice(0, 32);
}
export async function planAutoDirectory(root: string, role: string, operationId: string): Promise<string> {
  const base = await existingDirectory(root);
  const clean = role.trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/[. ]+$/g, "").slice(0, 64).replace(/[. ]+$/g, "");
  if (!clean || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(clean)) throw new Error("Invalid role directory name");
  return join(base, `${clean}-${suffix(operationId)}`);
}
// The dedicated root must be writable only by this service. Unmarked directories
// are never adopted: interruption between mkdir and marker requires reconciliation.
export async function createAutoDirectory(root: string, path: string, operationId: string, existingOnly = false): Promise<string> {
  const base = await existingDirectory(root);
  canonicalSyntax(path);
  if (!same(dirname(path), base) || !basename(path).endsWith(`-${suffix(operationId)}`) || basename(path).includes(sep)) throw new Error("Path is outside reserved root");
  let created = false;
  if (!existingOnly) {
    try { await mkdir(path, { mode: 0o700 }); created = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  await existingDirectory(path);
  const file = join(path, marker);
  if (created) {
    const handle = await open(file, "wx", 0o600);
    try { await handle.writeFile(operationId, "utf8"); await handle.sync(); } finally { await handle.close(); }
  } else {
    if (!(await lstat(file)).isFile() || (await readFile(file, "utf8")) !== operationId) throw new Error("Directory reservation conflict");
  }
  await existingDirectory(base);
  await existingDirectory(path);
  return path;
}
