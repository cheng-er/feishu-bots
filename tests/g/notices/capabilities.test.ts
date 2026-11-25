import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { G_EVENT_INBOX_DIR } from "../../../shared/g-events.ts";
import { createNoticeManager, type NoticeSessionSnapshot } from "../../../server/notices/manager.ts";
import { FakeClock } from "../../fakes/fake-clock.ts";

const appId = "cli_example";
const declaration = (grant: boolean) => JSON.stringify({
  version: 1,
  appId,
  bindings: [{ bindingId: "question", agentId: "agent-q", chatId: "chat-q", boundAt: "2026-01-01T00:00:00.000Z" }],
  roleSlots: [],
  capabilities: grant ? [{ bindingId: "question", capability: "notify" }] :
    [{ bindingId: "question", capability: "transfer" }],
  routes: [],
  producers: [],
});

async function setup(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "feishu-g6-capabilities-"));
  const path = join(home, "extensions", "capabilities.v1.json");
  const install = async (contents: string | null) => {
    if (contents === null) {
      await rm(path, { force: true });
      return;
    }
    await mkdir(join(home, "extensions"), { recursive: true });
    await writeFile(path, contents, "utf8");
  };
  const manager = () => createNoticeManager({
    root: home,
    clock: new FakeClock(),
    readSession: (): NoticeSessionSnapshot => ({
      kind: "ready", appId, generation: 1,
      source: { async sendCard() { return { kind: "sent", messageId: "om" } as const; } },
      bindings: [{ agentId: "agent-q", chatId: "chat-q", ownerOpenId: "owner", boundAt: "2026-01-01T00:00:00.000Z" }],
    }),
    pollMs: 5000,
  });
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
  });
  return { home, path, install, manager };
}

test("G6-01a a missing declaration or one without a notify grant contributes no notify tool and logs nothing", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const f = await setup(t);
  const absent = f.manager();
  await absent.ready();
  assert.equal(absent.approved("agent-q"), false);
  await absent.close();

  await f.install(declaration(false));
  const ungranted = f.manager();
  await ungranted.ready();
  assert.equal(ungranted.approved("agent-q"), false);
  await ungranted.close();
  assert.equal(warn.mock.calls.some(call => call.arguments[1] === "G_CONFIG_INVALID"), false);
});

test("G6-01b a granted binding approves only its own agent and a reload replaces the grant", async t => {
  const f = await setup(t);
  await f.install(declaration(true));
  const first = f.manager();
  await first.ready();
  assert.equal(first.approved("agent-q"), true);
  assert.equal(first.approved("agent-other"), false);
  await first.close();

  await f.install(declaration(false));
  const second = f.manager();
  await second.ready();
  assert.equal(second.approved("agent-q"), false);
  await second.close();

  await f.install(null);
  const third = f.manager();
  await third.ready();
  assert.equal(third.approved("agent-q"), false);
  await third.close();
});

test("G6-02c a malformed or oversized declaration disables delivery and leaves inbox files untouched", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const f = await setup(t);
  await mkdir(join(f.home, G_EVENT_INBOX_DIR), { recursive: true });
  await writeFile(join(f.home, G_EVENT_INBOX_DIR, "reminder.json"), "{}");
  for (const [label, contents] of [
    ["malformed", "{broken"],
    ["oversized", JSON.stringify({ version: 1, padding: "x".repeat(65536) })],
    ["extra", JSON.stringify({ ...JSON.parse(declaration(true)), extra: true })],
  ] as const) {
    await f.install(contents);
    const manager = f.manager();
    await manager.ready();
    assert.equal(manager.approved("agent-q"), false, label);
    await manager.scan();
    assert.deepEqual(await readdir(join(f.home, G_EVENT_INBOX_DIR)), ["reminder.json"], label);
    await manager.close();
  }
  const codes = warn.mock.calls.filter(call => call.arguments[1] === "G_CONFIG_INVALID");
  assert.equal(codes.length, 3);
  for (const call of codes) assert.deepEqual(call.arguments[2], { operation: "loadCapabilities" });
});
