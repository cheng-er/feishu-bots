import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, open, readFile, rm, symlink, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { dataRoot } from "../../server/store/paths.ts";

const empty = { version: 1, cards: [] };
const declaration = {
  id: "news.daily",
  appId: "cli_Test123",
  binding: { agentId: "agent-test", chatId: "chat-test", boundAt: "2026-11-24T00:00:00.000Z" },
  title: '资讯早报 %PASEO_HOME% <include src="extra.json">',
  sections: [{ key: "headlines", label: "要闻 🧪", maxItems: 2 }],
};
const installed = { version: 1, cards: [declaration] };
const configInvalid = ["[feishu-bots]", "F7_CONFIG_INVALID", { operation: "loadRegistry" }];

async function fixture(t: TestContext) {
  const { loadRegistry } = await import("../../server/f7/registry.ts");
  const home = await mkdtemp(join(tmpdir(), "f7-registry-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = dataRoot({ PASEO_HOME: home });
  const directory = join(root, "extensions");
  const file = join(directory, "cards.v1.json");
  const warnings = t.mock.method(console, "warn", () => {});
  const diagnostics = () => warnings.mock.calls.map(call => call.arguments);
  return { loadRegistry, home, root, directory, file, diagnostics };
}

async function fileHandlePrototype(file: string): Promise<FileHandle> {
  const handle = await open(file, "r");
  try {
    return Object.getPrototypeOf(handle);
  } finally {
    await handle.close();
  }
}

test("F7a-01 only the fixed path under the existing plugin data root is read", async t => {
  const { loadRegistry, home, root, directory, file, diagnostics } = await fixture(t);
  assert.deepEqual(await loadRegistry(root), empty);
  await mkdir(directory, { recursive: true });
  await writeFile(join(home, "cards.v1.json"), JSON.stringify(installed));
  await writeFile(join(root, "cards.v1.json"), JSON.stringify(installed));
  await writeFile(join(directory, "extra.json"), JSON.stringify(installed));
  assert.deepEqual(await loadRegistry(root), empty);
  await writeFile(file, JSON.stringify(installed));
  assert.deepEqual(await loadRegistry(root), installed);
  await writeFile(file, JSON.stringify({ ...installed, include: "extra.json" }));
  assert.deepEqual(await loadRegistry(root), empty);
  assert.deepEqual(diagnostics(), [configInvalid]);
});

test("F7a-02a rejects a directory at the registry file path or a file at extensions", async t => {
  const { loadRegistry, root, directory, file, diagnostics } = await fixture(t);
  await mkdir(file, { recursive: true });
  assert.deepEqual(await loadRegistry(root), empty);
  await rm(directory, { recursive: true });
  await writeFile(directory, JSON.stringify(installed));
  assert.deepEqual(await loadRegistry(root), empty);
  assert.deepEqual(diagnostics(), [configInvalid, configInvalid]);
});

test("F7a-02b rejects extensions junctions or symlinks to both inside and outside the root", async t => {
  const { loadRegistry, home, root, directory, diagnostics } = await fixture(t);
  for (const destination of [join(root, "inside"), join(home, "outside")]) {
    await mkdir(destination, { recursive: true });
    await writeFile(join(destination, "cards.v1.json"), JSON.stringify(installed));
    await symlink(destination, directory, process.platform === "win32" ? "junction" : "dir");
    assert.deepEqual(await loadRegistry(root), empty);
    await rm(directory);
  }
  assert.deepEqual(diagnostics(), [configInvalid, configInvalid]);
});

test("F7a-02c rejects a file symlink even when its target is inside extensions", async t => {
  const { loadRegistry, root, directory, file, diagnostics } = await fixture(t);
  await mkdir(directory, { recursive: true });
  const target = join(directory, "other.json");
  await writeFile(target, JSON.stringify(installed));
  try {
    await symlink(target, file, "file");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw error;
    t.skip("Windows fs.symlink(target, file, 'file') denied: " + code);
    return;
  }
  assert.deepEqual(await loadRegistry(root), empty);
  assert.deepEqual(diagnostics(), [configInvalid]);
});

test("F7a-02d resolves the plugin data root before checking the fixed descendants", async t => {
  const { loadRegistry, home, root, directory, file } = await fixture(t);
  await mkdir(directory, { recursive: true });
  await writeFile(file, JSON.stringify(installed));
  const rootAlias = join(home, "data-root-alias");
  await symlink(root, rootAlias, process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(await loadRegistry(rootAlias), installed);
});

test("F7a-03a rejects malformed UTF-8, malformed JSON and a partly invalid table with one fixed diagnostic each", async t => {
  const { loadRegistry, root, directory, file, diagnostics } = await fixture(t);
  await mkdir(directory, { recursive: true });
  const json = JSON.stringify({ ...installed, cards: [{ ...declaration, title: "byte-marker" }] });
  const [before, after] = json.split("byte-marker");
  const malformedUtf8 = Buffer.concat([Buffer.from(before), Buffer.from([0xc3, 0x28]), Buffer.from(after)]);
  for (const bad of [
    malformedUtf8,
    "\uFEFF" + JSON.stringify(installed),
    '{"version":1,"cards":[syntax-detail',
    JSON.stringify({ version: 1, cards: [declaration, { ...declaration, id: "bad.card", privateField: "private-detail" }] }),
  ]) {
    await writeFile(file, bad);
    assert.deepEqual(await loadRegistry(root), empty);
  }
  assert.deepEqual(diagnostics(), Array(4).fill(configInvalid));
});

test("F7a-03b accepts 65536 UTF-8 bytes and rejects 65537 before reading", async t => {
  const { loadRegistry, root, directory, file, diagnostics } = await fixture(t);
  await mkdir(directory, { recursive: true });
  const json = JSON.stringify(installed);
  const atLimit = json.padEnd(json.length + 65536 - Buffer.byteLength(json));
  await writeFile(file, atLimit);
  assert.equal((await readFile(file)).length, 65536);
  assert.deepEqual(await loadRegistry(root), installed);
  await appendFile(file, " ");
  const prototype = await fileHandlePrototype(file);
  const read = t.mock.method(prototype, "read", () => assert.fail("over-limit file was read"));
  assert.deepEqual(await loadRegistry(root), empty);
  assert.equal(read.mock.callCount(), 0);
  assert.deepEqual(diagnostics(), [configInvalid]);
});

test("F7a-03c rejects a file that grows after a short read and reads at most 65537 bytes", async t => {
  const { loadRegistry, root, directory, file, diagnostics } = await fixture(t);
  await mkdir(directory, { recursive: true });
  await writeFile(file, JSON.stringify(installed));
  const prototype = await fileHandlePrototype(file);
  const realRead = prototype.read;
  const requests: Array<[number, number]> = [];
  const lengths: number[] = [];
  t.mock.method(prototype, "read", async function (this: FileHandle, buffer: Buffer, offset: number, length: number, position: number) {
    requests.push([offset, length]);
    const first = requests.length === 1;
    const result = await realRead.call(this, buffer, offset, first ? 17 : length, position);
    lengths.push(result.bytesRead);
    if (first) await appendFile(file, " ".repeat(65537));
    return result;
  });
  assert.deepEqual(await loadRegistry(root), empty);
  assert.deepEqual(requests, [[0, 65537], [17, 65520]]);
  assert.deepEqual(lengths, [17, 65520]);
  assert.deepEqual(diagnostics(), [configInvalid]);
});

test("F7a-07a a loaded snapshot is deeply frozen and later loads leave it and state.json alone", async t => {
  const { loadRegistry, root, directory, file, diagnostics } = await fixture(t);
  const statePath = join(root, "state.json");
  const state = '{ "version": 1, "bindings": [] }\n';
  await mkdir(directory, { recursive: true });
  await writeFile(statePath, state);
  await writeFile(file, JSON.stringify(installed));
  const snapshot = await loadRegistry(root);
  assert.deepEqual(snapshot, installed);
  const template = snapshot.cards[0];
  for (const node of [snapshot, snapshot.cards, template, template.binding, template.sections, template.sections[0]]) {
    assert.equal(Object.isFrozen(node), true);
  }
  assert.equal(Reflect.set(template.sections[0], "label", "changed"), false);
  await writeFile(file, "{");
  assert.deepEqual(await loadRegistry(root), empty);
  assert.deepEqual(snapshot, installed);
  assert.equal(await readFile(statePath, "utf8"), state);
  assert.deepEqual(diagnostics(), [configInvalid]);
});

test("F7a-07b discards a successful read if the contribution is aborted before the handle closes", async t => {
  const { loadRegistry, root, directory, file, diagnostics } = await fixture(t);
  await mkdir(directory, { recursive: true });
  await writeFile(file, JSON.stringify(installed));
  const controller = new AbortController();
  const prototype = await fileHandlePrototype(file);
  const realRead = prototype.read;
  const read = t.mock.method(prototype, "read", async function (this: FileHandle, buffer: Buffer, offset: number, length: number, position: number) {
    const result = await realRead.call(this, buffer, offset, length, position);
    if (result.bytesRead === 0) controller.abort();
    return result;
  });
  assert.deepEqual(await loadRegistry(root, controller.signal), empty);
  assert.equal(controller.signal.aborted, true);
  assert.equal(read.mock.callCount(), 2);
  assert.deepEqual(diagnostics(), []);
});

const registryJson = JSON.stringify(installed);
for (const [name, json] of [
  ["version", registryJson.replace('"version":1', '"version":2,"version":1')],
  ["cards", registryJson.replace('"cards":[', '"cards":[{"privateField":"reviewed"}],"cards":[')],
  ["template title", registryJson.replace('"title":', '"title":"earlier title","title":')],
  ["binding chatId", registryJson.replace('"chatId":"chat-test"', '"chatId":"chat-reviewed","chatId":"chat-attacker"')],
  ["escaped binding chatId", registryJson.replace('"chatId":"chat-test"', '"chatId":"chat-reviewed","\\u0063hatId":"chat-attacker"')],
  ["section label", registryJson.replace('"label":', '"label":"earlier label","label":')],
]) {
  test("F7a-03d rejects a duplicate JSON member: " + name, async t => {
    const { loadRegistry, root, directory, file, diagnostics } = await fixture(t);
    await mkdir(directory, { recursive: true });
    await writeFile(file, json);
    assert.deepEqual({ snapshot: await loadRegistry(root), diagnostics: diagnostics() }, {
      snapshot: empty, diagnostics: [configInvalid],
    });
  });
}

test("F7a-03e accepts escaped unique keys, repeated names across objects and punctuation inside strings", async t => {
  const { loadRegistry, root, directory, file, diagnostics } = await fixture(t);
  const first = { ...declaration, title: 'A { "version": [1] } \\ B' };
  const second = { ...declaration, id: "news.other" };
  const registry = { version: 1, cards: [first, second] };
  await mkdir(directory, { recursive: true });
  await writeFile(file, JSON.stringify(registry).replaceAll('"chatId":', '"\\u0063hatId":'));
  assert.deepEqual(await loadRegistry(root), registry);
  assert.deepEqual(diagnostics(), []);
});

test("F7a-01a rejects a relative or empty registry root with a fixed diagnostic", async t => {
  const { loadRegistry, diagnostics } = await fixture(t);
  for (const root of [".", ""]) assert.deepEqual(await loadRegistry(root), empty);
  assert.deepEqual(diagnostics(), [configInvalid, configInvalid]);
});

test("F7a-01b rejects a Windows drive-less root that resolves to an installed registry", {
  skip: process.platform !== "win32",
}, async t => {
  const { loadRegistry, root, directory, file, diagnostics } = await fixture(t);
  await mkdir(directory, { recursive: true });
  await writeFile(file, registryJson);
  const driveLess = root.replace(/^[a-z]:/i, "");
  assert.match(driveLess, /^[\\/](?![\\/])/);
  assert.deepEqual({ snapshot: await loadRegistry(driveLess), diagnostics: diagnostics() }, {
    snapshot: empty, diagnostics: [configInvalid],
  });
});

test("F7a-01c diagnoses a regular file used as the registry root", async t => {
  const { loadRegistry, home, root, diagnostics } = await fixture(t);
  const regularFile = join(home, "not-a-directory");
  await writeFile(regularFile, registryJson);
  assert.deepEqual(await loadRegistry(root), empty);
  assert.deepEqual(diagnostics(), []);
  assert.deepEqual(await loadRegistry(regularFile), empty);
  assert.deepEqual(diagnostics(), [configInvalid]);
});

for (const [name, invalidDeclaration] of [
  ["high in binding", { ...declaration, binding: { ...declaration.binding, chatId: "chat-\uD800" } }],
  ["low in title", { ...declaration, title: "\uDC00!" }],
] as const) {
  test("F7a-03f rejects an escaped lone surrogate in the registry: " + name, async t => {
    const { loadRegistry, root, directory, file, diagnostics } = await fixture(t);
    const json = JSON.stringify({ version: 1, cards: [declaration, { ...invalidDeclaration, id: "news.other" }] });
    await mkdir(directory, { recursive: true });
    await writeFile(file, json);
    assert.deepEqual({ snapshot: await loadRegistry(root), diagnostics: diagnostics() }, {
      snapshot: empty, diagnostics: [configInvalid],
    });
  });
}

test("F7a-03g preserves escaped surrogate pairs and zero-width or BiDi-only text", async t => {
  const { loadRegistry, root, directory, file, diagnostics } = await fixture(t);
  await mkdir(directory, { recursive: true });
  for (const text of ["\u200B", "\u202E", "🧪"]) {
    const registry = { version: 1, cards: [{ ...declaration, title: text }] };
    await writeFile(file, JSON.stringify(registry).replace("🧪", "\\uD83E\\uDDEA"));
    assert.deepEqual(await loadRegistry(root), registry);
  }
  assert.deepEqual(diagnostics(), []);
});
