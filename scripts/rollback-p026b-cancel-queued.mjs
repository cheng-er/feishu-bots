#!/usr/bin/env node
// Stop the plugin first and use the data directory containing state.json.
// Usage: node scripts/rollback-p026b-cancel-queued.mjs [--dry-run] <plugin data directory>
import { constants, copyFile, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { rollbackDataDirectoryMissing } from "../shared/i18n/zh-CN.ts";

const FILE = "state.json";

function isQueued(job) {
  return job?.dispatch === "pending" && job.after === null && job.reply === null &&
    job.stoppedAt === undefined && job.sendStartedAt === undefined && job.turnEnded === undefined &&
    job.supersededBy === undefined && job.legacyResult === undefined && job.interruptOf === undefined;
}

async function appStatePaths(root) {
  const apps = join(root, "apps");
  let children;
  try { children = await readdir(apps, { withFileTypes: true }); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    children = [];
  }
  return children.filter(entry => entry.isDirectory()).map(entry => join(apps, entry.name, FILE));
}

async function plan(path, now, requiredRoot) {
  let text;
  try { text = await readFile(path, "utf8"); }
  catch (error) {
    if (requiredRoot && ["ENOENT", "ENOTDIR"].includes(error.code)) {
      throw new Error(rollbackDataDirectoryMissing + requiredRoot);
    }
    if (error.code === "ENOENT") return null;
    throw error;
  }
  let state;
  try { state = JSON.parse(text); }
  catch { throw new Error(`${path} is not valid JSON`); }
  if (state?.version !== 1 || !Array.isArray(state.jobs)) throw new Error(`${path} is not a version 1 job state`);
  const queued = state.jobs.filter(isQueued);
  if (!queued.length) return null;
  for (const job of queued) {
    job.dispatch = "failed";
    job.stoppedAt = now;
  }
  return { path, state, count: queued.length };
}

async function replace(path, state) {
  const temp = `${path}.tmp-p026b-${process.pid}`;
  const handle = await open(temp, "wx");
  try {
    try {
      await handle.writeFile(JSON.stringify(state, null, 2) + "\n", "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    for (let attempt = 0; ; attempt++) {
      try { await rename(temp, path); break; }
      catch (error) {
        if (attempt >= 5 || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
        await new Promise(done => setTimeout(done, 100 * (attempt + 1)));
      }
    }
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

async function main(args) {
  const dryRun = args.includes("--dry-run");
  const roots = args.filter(arg => arg !== "--dry-run");
  if (roots.length !== 1 || roots[0].startsWith("-") || args.length > (dryRun ? 2 : 1)) {
    console.error("usage: node scripts/rollback-p026b-cancel-queued.mjs [--dry-run] <plugin data directory>");
    return 1;
  }
  const now = new Date().toISOString();
  const root = resolve(roots[0]);
  const rootChange = await plan(join(root, FILE), now, root);
  const changes = rootChange ? [rootChange] : [];
  for (const path of await appStatePaths(root)) {
    const change = await plan(path, now);
    if (change) changes.push(change);
  }
  if (!changes.length) console.log("no queued jobs to cancel");

  if (dryRun) {
    for (const { path, count } of changes) console.log(`${path}: would cancel ${count} queued job(s)`);
    return 0;
  }

  // Back up every changed state before replacing any of them.
  const stamp = now.replace(/[:.]/g, "-");
  for (const { path } of changes) {
    const backup = `${path}.p026b-backup-${stamp}-${process.pid}`;
    await copyFile(path, backup, constants.COPYFILE_EXCL);
    console.log(`backup: ${backup}`);
  }
  for (const { path, state, count } of changes) {
    await replace(path, state);
    console.log(`${path}: cancelled ${count} queued job(s)`);
  }
  return 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
