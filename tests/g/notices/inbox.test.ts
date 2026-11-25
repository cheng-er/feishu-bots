import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { emptyNoticeData, G_EVENT_INBOX_DIR } from "../../../shared/g-events.ts";
import {
  ensureEventInbox,
  listEventFiles,
  NoticeStore,
  readEventFile,
  removeEventFile,
} from "../../../server/store/event-inbox.ts";

async function root(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "feishu-g6-inbox-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

test("G6-02a only complete .json regular files in events/ are listed and read atomically", async t => {
  const home = await root(t);
  await ensureEventInbox(home);
  const dir = join(home, G_EVENT_INBOX_DIR);
  await writeFile(join(dir, "reminder.json"), JSON.stringify({ synthetic: true }));
  await writeFile(join(dir, "reminder.json.tmp"), "partial");
  await writeFile(join(dir, ".hidden.json"), "{}");
  await mkdir(join(dir, "folder.json"));
  assert.deepEqual(await listEventFiles(home), [".hidden.json", "reminder.json"]);
  assert.deepEqual(await readEventFile(home, "reminder.json"), Buffer.from(JSON.stringify({ synthetic: true })));
  assert.equal(await readEventFile(home, "missing.json"), null);
  assert.equal(await readEventFile(home, "reminder.json.tmp"), null);
  await removeEventFile(home, "reminder.json");
  assert.equal(await readEventFile(home, "reminder.json"), null);
  assert.deepEqual(await listEventFiles(home), [".hidden.json"]);
  await removeEventFile(home, "reminder.json");
});

test("G6-02b an event file above 64 KiB is rejected instead of being parsed", async t => {
  const home = await root(t);
  await ensureEventInbox(home);
  const path = join(home, G_EVENT_INBOX_DIR, "oversize.json");
  await writeFile(path, "x".repeat(65537));
  await assert.rejects(readEventFile(home, "oversize.json"), RangeError);
  await writeFile(path, "x".repeat(65536));
  assert.equal((await readEventFile(home, "oversize.json"))!.length, 65536);
});

test("G6-02c a path-bearing or temporary name is never resolved inside the inbox", async t => {
  const home = await root(t);
  await ensureEventInbox(home);
  for (const name of ["../state.json", "..", ".", "events/sub.json", "sub\\file.json", "note.txt", ""]) {
    assert.equal(await readEventFile(home, name), null, name);
  }
});

test("G6-05c notice data survives a write and reload, defaults fill older files and corruption is preserved", async t => {
  const home = await root(t);
  const path = join(home, "notices.json");
  const store = new NoticeStore({ root: home });
  await store.load();
  assert.deepEqual(store.get(), emptyNoticeData());
  await store.update(data => { data.seq = 2; data.events.push("cli_example:scheduler:1"); });
  await store.close();

  const reopened = new NoticeStore({ root: home });
  await reopened.load();
  assert.deepEqual(reopened.get(), {
    ...emptyNoticeData(), seq: 2,
    events: [{
      key: "cli_example:scheduler:1", expiresAt: "9999-12-31T23:59:59.999Z",
      status: "settled", startedAt: "1970-01-01T00:00:00.000Z",
    }],
  });
  await reopened.close();
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
    version: 1, seq: 2, items: [], requests: [], events: [{
      key: "cli_example:scheduler:1", expiresAt: "9999-12-31T23:59:59.999Z",
      status: "settled", startedAt: "1970-01-01T00:00:00.000Z",
    }],
  });

  await writeFile(path, JSON.stringify({ version: 1 }));
  const minimal = new NoticeStore({ root: home });
  await minimal.load();
  assert.deepEqual(minimal.get(), emptyNoticeData());
  await minimal.close();

  const corrupt = "{broken";
  await writeFile(path, corrupt);
  const broken = new NoticeStore({ root: home });
  await assert.rejects(broken.load(), { code: "STORE_CORRUPT" });
  assert.equal(await readFile(path, "utf8"), corrupt);
  assert.equal((await stat(path)).isFile(), true);
});
