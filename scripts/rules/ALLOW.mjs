import path from "node:path";
import { readJson } from "../project.mjs";

const ledger = "scripts/check-allow.json";
export const keyOf = (rule, file) => rule + ":" + file;

function validFile(file) {
  if (typeof file !== "string" || !file || file.includes("\\") || path.posix.isAbsolute(file) || /^[A-Za-z]:/.test(file)) return false;
  return file.split("/").every(part => part && part !== "." && part !== "..");
}

export function readLedger(ctx, ids) {
  ctx.cover(ledger);
  const result = new Map();
  if (!ctx.files.includes(ledger)) {
    ctx.issue(ledger, 1, "Missing exception ledger");
    return result;
  }
  const data = readJson(ctx.root, ledger);
  if (data?.version !== 1 || !Array.isArray(data.items)) {
    ctx.issue(ledger, 1, "Expected exception ledger version 1 and items array");
    return result;
  }
  for (const item of data.items) {
    if (!ids.includes(item?.rule) || item.rule === "ALLOW" || !validFile(item.file) || typeof item.reason !== "string" || !item.reason.trim()) {
      ctx.issue(ledger, 1, "Expected a rule, exact relative file and reason");
      continue;
    }
    const key = keyOf(item.rule, item.file);
    if (result.has(key)) ctx.issue(ledger, 1, "Duplicate exception: " + key);
    result.set(key, item);
  }
  return result;
}

export function reconcile(ctx, ledgerItems, checked, matched) {
  for (const [key, item] of ledgerItems) {
    if (checked.has(item.rule) && !matched.has(key)) ctx.issue(item.file, 1, "STALE_ALLOW");
  }
}
