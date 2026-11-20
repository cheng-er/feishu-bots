import assert from "node:assert/strict";
import test from "node:test";
import contribute from "../../index.server.ts";
import { status } from "../../shared/contracts.ts";

test("status registers a strict contract and cleanup stops the handler", () => {
  let handler: () => unknown;
  const cleanup = contribute({ handle(contract, callback) {
    assert.equal(contract, status);
    handler = callback;
  } } as Parameters<typeof contribute>[0]);
  assert.equal(status.input.safeParse({ extra: true }).success, false);
  assert.deepEqual(status.output.parse(handler!()), { ok: true, connected: false });
  cleanup();
  assert.deepEqual(status.output.parse(handler!()), { ok: false, code: "STOPPED" });
});
