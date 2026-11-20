import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import path from "node:path";
import { readJson } from "../project.mjs";

const definitions = [
  ["windows-user-path", /[a-z]:[\\/]+Users[\\/]+[\p{L}\p{N}_.-]+/iu],
  ["mac-user-path", /\/Users\/[\p{L}\p{N}_.-]+/u],
  ["linux-user-path", /\/home\/[\p{L}\p{N}_.-]+/u],
  ["secret-key", /\bsk-[a-zA-Z0-9_-]{12,}/],
  ["bearer-token", /\bBearer\s+[A-Za-z0-9_.~+/=-]{12,}/i],
  ["github-token", /\bgh[pousr]_[a-zA-Z0-9]{20,}/],
  ["app-secret", /["']?app[_-]?secret["']?\s*[:=]\s*["']?[a-zA-Z0-9_-]{16,}/i],
];

function tracked(ctx) {
  const result = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "."], { cwd: ctx.root, encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status === 0) return result.stdout.split("\0").filter(Boolean);
  if (result.status === 128 && result.stderr.includes("not a git repository")) return ctx.files;
  throw new Error("PERSONAL: git ls-files failed");
}

export function localPatterns(root) {
  const patterns = [];
  const config = ".local/personal-patterns.json";
  if (existsSync(path.join(root, config))) {
    const data = readJson(root, config);
    if (data?.version !== 1 || !Array.isArray(data.patterns)) throw new Error("Invalid PERSONAL pattern list");
    for (const item of data.patterns) {
      if (!item || typeof item.name !== "string" || !item.name.trim() || typeof item.regex !== "string" || !item.regex) throw new Error("Invalid PERSONAL pattern entry");
      try { patterns.push([item.name, new RegExp(item.regex, "u")]); }
      catch { throw new Error("Invalid PERSONAL regular expression"); }
    }
    return patterns;
  }
  return null;
}

export default function personal(ctx) {
  if (!ctx.local) ctx.notice("NO_LOCAL_PATTERNS");
  const patterns = [...definitions, ...(ctx.local ?? [])];
  for (const file of tracked(ctx)) {
    const full = path.join(ctx.root, file);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isDirectory()) continue;
    for (const [name, regex] of patterns) if (regex.test(file)) ctx.issue(file, 1, name);
    const bytes = stat.isSymbolicLink() ? Buffer.from(readlinkSync(full)) : readFileSync(full);
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf16le" : "utf8";
    ctx.cover(file);
    for (const [index, line] of bytes.toString(encoding).split(/\r?\n/).entries()) {
      for (const [name, regex] of patterns) if (regex.test(line)) ctx.issue(file, index + 1, name);
    }
  }
}
