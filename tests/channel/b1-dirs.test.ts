import { test } from "node:test";
import assert from "node:assert/strict";
import * as provision from "../../shared/provision.ts";
const { BotDirsConfigSchema } = provision;

test("B1 directory configuration accepts absolute paths and rejects duplicate keys", () => {
  const entry = { key: "work", name: "Work", path: "C:\\Work" };
  assert.equal(BotDirsConfigSchema.safeParse({ version: 1, directories: [entry] }).success, true);
  assert.equal(BotDirsConfigSchema.safeParse({ version: 1, directories: [entry, entry] }).success, false);
  assert.equal(BotDirsConfigSchema.safeParse({ version: 1, directories: [{ ...entry, path: "relative" }] }).success, false);
});

test("B1-01 directory config reader rejects malformed or unsafe definitions", () => {
  const read = (provision as Record<string, any>).parseBotDirsConfig;
  assert.equal(typeof read, "function");
  assert.deepEqual(read('{"version":1,"directories":[{"key":"work","name":"Work","path":"C:\\\\Work"}]}'),
    { version: 1, directories: [{ key: "work", name: "Work", path: "C:\\Work" }] });
  assert.throws(() => read("{"));
  for (const path of ["C:relative", "\\rooted", "C:\\x\u0000y", "relative"]) {
    assert.throws(() => read(JSON.stringify({ version: 1, directories: [{ key: "work", name: "Work", path }] })));
  }
  assert.throws(() => read(JSON.stringify({ version: 1, directories: [{ key: "__auto__", name: "Work", path: "/work" }] })));
});

test("B1-08 injected config reader uses the fixed filename and propagates failures", async () => {
  const read = (provision as Record<string, any>).readBotDirsConfig;
  assert.equal(typeof read, "function");
  const calls: string[] = [];
  const config = await read({ readText: async (name: string) => { calls.push(name); return '{"version":1,"directories":[]}'; } });
  assert.deepEqual(calls, ["bot-dirs.v1.json"]);
  assert.deepEqual(config, { version: 1, directories: [] });
  await assert.rejects(read({ readText: async () => { throw new Error("unreadable"); } }), /unreadable/);
  await assert.rejects(read({ readText: async () => "{" }));
});
