import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NoticeStore } from "../../server/store/event-inbox.ts";

test("M5b-G6-01 notice publication has no asynchronous rename across the stop fence", async t => {
  const root = await mkdtemp(join(tmpdir(), "m5b-notice-fence-"));
  const file = join(root, "notices.json");
  const store = new NoticeStore({ root });
  await store.load();
  const rename = fsPromises.rename;
  let asyncRenames = 0;
  fsPromises.rename = async (from, to) => { if (to === file) asyncRenames++; return rename(from, to); };
  syncBuiltinESMExports();
  t.after(async () => { fsPromises.rename = rename; syncBuiltinESMExports(); await rm(root, {recursive:true,force:true}); });
  await store.update(data => { data.events = []; });
  const before = await readFile(file, "utf8");
  assert.equal(asyncRenames, 0, "publication must be synchronous with the fence check");
  await store.close();
  await assert.rejects(store.update(data => { data.events = []; }));
  assert.equal(await readFile(file, "utf8"), before);
  const reopened = new NoticeStore({ root });
  await reopened.load();
  assert.deepEqual(reopened.get().events, []);
  await reopened.close();
});

test("M5b-G6-02 a stopped notice write cannot publish a prepared temporary file", async t => {
  const root = await mkdtemp(join(tmpdir(), "m5b-notice-stop-"));
  const file = join(root, "notices.json");
  const store = new NoticeStore({ root });
  await store.load();
  await store.update(data => { data.events = []; });
  const before = await readFile(file, "utf8");
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const open = fsPromises.open;
  fsPromises.open = async (path, ...args) => {
    const handle = await open(path, ...args);
    if (String(path).startsWith(file + ".")) {
      const close = handle.close.bind(handle);
      handle.close = async () => { await close(); entered.resolve(); await release.promise; };
    }
    return handle;
  };
  syncBuiltinESMExports();
  t.after(async () => { release.resolve(); fsPromises.open = open; syncBuiltinESMExports(); await rm(root, {recursive:true,force:true}); });
  const writing = store.update(data => { data.events = []; }).then(() => "published", () => "rejected");
  await entered.promise;
  await store.close();
  release.resolve();
  assert.equal(await writing, "rejected");
  assert.equal(await readFile(file, "utf8"), before);
  await store.drain();
});
