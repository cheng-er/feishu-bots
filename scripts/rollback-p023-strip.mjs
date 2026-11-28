#!/usr/bin/env node
// Run this before installing a plugin build older than P023 (for example 3902412).
//
// P023 added two optional fields to each record in bot-operations.v1.json: presetName and
// nameCheckedAt. Older builds validate that file strictly; an unknown field makes the whole file
// count as corrupt, and then no role bot starts and the manager menu is unavailable. This script
// removes exactly those two fields and nothing else.
//
// Usage: node scripts/rollback-p023-strip.mjs <plugin data directory>
//   The directory is the one that holds bot-operations.v1.json and bots.v2.json. Stop the plugin
//   first. A missing file, or a file without the fields, is left untouched (exit 0). Otherwise the
//   original is copied to bot-operations.v1.json.p023-backup-<time> and the new content is written
//   to a temporary file and renamed over the original. Exit 1 on a usage error, 2 if the file
//   cannot be read as JSON (it is not touched).
import { copyFile, constants, open, readFile, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

const FIELDS = ["presetName", "nameCheckedAt"];
const FILE = "bot-operations.v1.json";

function report(message) { process.stdout.write(message + "\n"); }
function fail(code, message) { process.stderr.write(message + "\n"); process.exitCode = code; }

async function main(argv) {
  const dir = argv[0];
  if (!dir || argv.length > 1) return fail(1, "usage: node scripts/rollback-p023-strip.mjs <plugin data directory>");
  const path = join(resolve(dir), FILE);
  let text;
  try { text = await readFile(path, "utf8"); }
  catch (error) {
    if (error?.code === "ENOENT") return report(`${FILE} not found; nothing to do`);
    return fail(2, `cannot read ${FILE}: ${error?.code ?? error}`);
  }
  let state;
  try { state = JSON.parse(text); } catch { return fail(2, `${FILE} is not valid JSON; left untouched`); }
  const operations = state && typeof state === "object" && state.operations && typeof state.operations === "object" ? state.operations : null;
  if (!operations) return fail(2, `${FILE} has no operations object; left untouched`);

  let removed = 0, records = 0;
  for (const row of Object.values(operations)) {
    if (!row || typeof row !== "object") continue;
    let touched = false;
    for (const field of FIELDS) if (Object.hasOwn(row, field)) { delete row[field]; removed++; touched = true; }
    if (touched) records++;
  }
  if (!removed) return report(`no ${FIELDS.join("/")} fields in ${FILE}; nothing to do`);

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = `${path}.p023-backup-${stamp}`;
  await copyFile(path, backup, constants.COPYFILE_EXCL);

  const temp = `${path}.tmp-p023-${process.pid}`;
  const handle = await open(temp, "wx");
  try {
    await handle.writeFile(JSON.stringify(state, null, 2) + "\n", "utf8");
    await handle.sync();
  } finally { await handle.close(); }
  try {
    // Windows can briefly refuse the rename while another reader has the file open.
    for (let attempt = 0; ; attempt++) {
      try { await rename(temp, path); break; }
      catch (error) {
        if (attempt >= 5 || !["EPERM", "EACCES", "EBUSY"].includes(error?.code)) throw error;
        await new Promise(done => setTimeout(done, 100 * (attempt + 1)));
      }
    }
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  report(`removed ${removed} field(s) from ${records} record(s); backup: ${backup}`);
}

main(process.argv.slice(2)).catch(error => fail(2, `failed: ${error?.message ?? error}`));
