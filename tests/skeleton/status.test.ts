import { FakeSettings } from "../fakes/fake-settings.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import contribute from "../../index.server.ts";
import { status } from "../../shared/contracts.ts";

test("D3-status registers a strict contract and cleanup stops the handler", async t => {
  const temp = await mkdtemp(join(tmpdir(), "feishu-entry-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = temp;
  t.after(async () => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(temp, {recursive:true,force:true});
  });
  let handler: () => unknown;
  const cleanup = contribute({ registerSettings: new FakeSettings().registerSettings, handle(contract, callback) {
    if (contract === status) handler = callback;
  } } as Parameters<typeof contribute>[0]);
  assert.equal(status.input.safeParse({ extra: true }).success, false);
  assert.deepEqual(status.output.parse(handler!()), { ok: true, state: "starting", code: null, bindings: 0, pendingJobs: 0 });
  await cleanup();
  assert.deepEqual(status.output.parse(handler!()), { ok: false, code: "STOPPED" });
});
