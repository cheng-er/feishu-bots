import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { readOutboundFile, type FileIo } from "../../../server/media/file-source.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]);

async function workspace(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "feishu-g1-files-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

function stats(size: number, ino = 1n, file = true) {
  return {
    isFile: () => file, isDirectory: () => !file, isSymbolicLink: () => false,
    size: BigInt(size), dev: 1n, ino,
  };
}

test("G1-04b outbound reads only ordinary files below the host cwd", async t => {
  const home = await workspace(t);
  await writeFile(join(home, "note.txt"), "hello");
  await mkdir(join(home, "sub"));
  await writeFile(join(home, "sub", "data.bin"), new Uint8Array([1, 2, 3]));
  await writeFile(join(home, "photo.png"), PNG);
  const outside = await mkdtemp(join(tmpdir(), "feishu-g1-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, "secret.txt"), "secret");

  const note = await readOutboundFile(home, "note.txt", 10, 30);
  assert.equal(note.kind, "ok");
  assert.equal(note.kind === "ok" ? Buffer.from(note.bytes).toString("utf8") : "", "hello");
  assert.equal(note.kind === "ok" ? note.fileName : "", "note.txt");
  assert.equal(note.kind === "ok" ? note.mimeType : "", "text/plain");

  const image = await readOutboundFile(home, "photo.png", 100, 30);
  assert.equal(image.kind, "ok");
  assert.equal(image.kind === "ok" ? image.mediaKind : "", "image");

  for (const path of ["../secret.txt", "sub/../../secret.txt", "sub//data.bin", "C:/Windows/win.ini",
    "note.txt:stream", "CON", "dir/NUL.txt", "\\\\server\\share\\x"]) {
    assert.deepEqual(await readOutboundFile(home, path, 10, 30), { kind: "rejected", reason: "unsafe_path" }, path);
  }
});

test("G1-04c file and image limits accept exactly the ceiling and reject one byte more", async t => {
  const home = await workspace(t);
  await writeFile(join(home, "exact.txt"), new Uint8Array(16));
  await writeFile(join(home, "over.txt"), new Uint8Array(17));
  await writeFile(join(home, "empty.txt"), new Uint8Array(0));
  await writeFile(join(home, "exact.png"), PNG);
  await writeFile(join(home, "over.png"), new Uint8Array([...PNG, 1]));
  assert.equal((await readOutboundFile(home, "exact.txt", 16, 16)).kind, "ok");
  assert.deepEqual(await readOutboundFile(home, "over.txt", 16, 16), { kind: "rejected", reason: "too_large" });
  assert.deepEqual(await readOutboundFile(home, "empty.txt", 16, 16), { kind: "rejected", reason: "empty" });
  assert.equal((await readOutboundFile(home, "exact.png", 16, 16)).kind, "ok");
  assert.deepEqual(await readOutboundFile(home, "over.png", 16, 16), { kind: "rejected", reason: "too_large" });
  await writeFile(join(home, "wrong.png"), new Uint8Array(16).fill(65));
  assert.deepEqual(await readOutboundFile(home, "wrong.png", 16, 16), { kind: "rejected", reason: "invalid_type" });
});

test("G1-04d a symlinked file or a junction escape is rejected", async t => {
  const home = await workspace(t);
  const outside = await mkdtemp(join(tmpdir(), "feishu-g1-escape-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, "secret.txt"), "secret");
  let linkAttempted = false;
  try {
    await symlink(join(outside, "secret.txt"), join(home, "link.txt"), "file");
    linkAttempted = true;
  } catch (error) {
    t.diagnostic("file symlink unavailable: " + String(error));
  }
  if (linkAttempted) {
    assert.deepEqual(await readOutboundFile(home, "link.txt", 10, 100), { kind: "rejected", reason: "unsafe_path" });
  }
  let junction = false;
  try {
    await symlink(outside, join(home, "escape"), "junction");
    junction = true;
  } catch (error) {
    t.diagnostic("junction unavailable: " + String(error));
  }
  if (junction) {
    assert.deepEqual(await readOutboundFile(home, "escape/secret.txt", 10, 100), { kind: "rejected", reason: "unsafe_path" });
  }
});

test("G1-04g2 the platform file ceiling is 30 MB in both directions", async t => {
  const home = await workspace(t);
  await writeFile(join(home, "exact.bin"), new Uint8Array([1]));
  await truncate(join(home, "exact.bin"), 30 * 1024 * 1024);
  const exact = await readOutboundFile(home, "exact.bin", 10 * 1024 * 1024, 30 * 1024 * 1024);
  assert.equal(exact.kind, "ok");
  assert.equal(exact.kind === "ok" ? exact.size : 0, 30 * 1024 * 1024);
  await writeFile(join(home, "over.bin"), new Uint8Array([1]));
  await truncate(join(home, "over.bin"), 30 * 1024 * 1024 + 1);
  assert.deepEqual(await readOutboundFile(home, "over.bin", 10 * 1024 * 1024, 30 * 1024 * 1024),
    { kind: "rejected", reason: "too_large" });
});

test("G1-04h2 an opened object that differs from the probed one is rejected", async t => {
  const home = await workspace(t);
  await writeFile(join(home, "note.txt"), "hello");
  const io: FileIo = {
    lstat: async path => path.endsWith("note.txt") ? stats(5, 1n) : stats(0, 1n, false),
    realpath: async path => path,
    open: async () => ({
      stat: async () => stats(5, 2n),
      read: async () => ({ bytesRead: 0 }),
      close: async () => {},
    }),
  };
  assert.deepEqual(await readOutboundFile(home, "note.txt", 10, 30, io), { kind: "rejected", reason: "unsafe_path" });
});
