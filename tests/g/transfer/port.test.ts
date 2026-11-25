import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createAgentPort } from "../../../server/paseo/agents.ts";
import { REQUEST_ID } from "./fakes.ts";

test("G3-02g the Paseo port hands an agent-sourced prompt to the host queue without activeTurnBehavior", async () => {
  const { FakePaseo } = await import("../../fakes/fake-paseo.ts");
  const fake = new FakePaseo();
  const port = createAgentPort({ api: fake.api, receiptsSupported: () => true });
  assert.equal(typeof port.transfer, "function");
  const key = "g3:" + REQUEST_ID;
  assert.equal(await port.transfer!("agent-coding", "请处理", key, "agent-assistant", () => true), "accepted");
  assert.deepEqual(fake.calls, [{
    id: "agent-coding", text: "请处理", messageId: key, sourceAgentId: "agent-assistant",
  }]);
  assert.equal("activeTurnBehavior" in fake.calls[0], false);
  assert.equal(fake.history.get("agent-coding")?.[0].item.type, "user_message");
  assert.equal(fake.history.get("agent-coding")?.[0].item.clientMessageId, key);
  assert.equal(fake.history.get("agent-coding")?.[0].turnId, key);

  assert.equal(await port.transfer!("agent-coding", "请处理", key, "agent-assistant", () => true), "accepted");
  assert.equal(await port.transfer!("agent-coding", "不一样", key, "agent-assistant", () => true), "duplicate");
  fake.errors.push(Error("fixture send failure"));
  assert.equal(await port.transfer!("agent-coding", "请处理", "g3:another", "agent-assistant", () => true), "uncertain");
});

test("G3-R1f the port guard runs synchronously before the SDK send and blocks every pre-dispatch cancel", async () => {
  const { FakePaseo } = await import("../../fakes/fake-paseo.ts");
  const fake = new FakePaseo();
  const port = createAgentPort({ api: fake.api, receiptsSupported: () => true });
  const calls: number[] = [];
  assert.equal(await port.transfer!("agent-coding", "text", "g3:a", "agent-assistant",
    () => { calls.push(1); return false; }), "cancelled_before_send");
  assert.deepEqual(calls, [1]);
  assert.deepEqual(fake.calls, []);
  assert.equal(await port.transfer!("agent-coding", "text", "g3:b", "agent-assistant",
    () => true, AbortSignal.abort()), "cancelled_before_send");
  assert.deepEqual(fake.calls, []);
});

test("G3-R5c the port reports the lockfile's definite refusal without treating it as transport loss", async () => {
  const { FakePaseo } = await import("../../fakes/fake-paseo.ts");
  const fake = new FakePaseo();
  const port = createAgentPort({ api: fake.api, receiptsSupported: () => true });
  fake.errors.push(Error("sendAgentMessage rejected"));
  assert.equal(await port.transfer!("agent-coding", "text", "g3:c", "agent-assistant", () => true), "rejected");
  for (const error of [Error("DAEMON_CONNECTION_LOST"), Error("Timeout waiting for message"), "boom"]) {
    fake.errors.push(error as Error);
    assert.equal(await port.transfer!("agent-coding", "text", "g3:d" + Math.random(), "agent-assistant", () => true),
      "uncertain");
  }
});

test("G3-08e the project still locks Paseo 0.16.2 and its public send options omit a required turn behavior", async () => {
  const lock = JSON.parse(await readFile(new URL("../../../npm-shrinkwrap.json", import.meta.url), "utf8"));
  assert.equal(lock.packages["node_modules/@getpaseo/client"].version, "0.16.2");
  assert.equal(lock.packages["node_modules/@getpaseo/plugin"].version, "0.16.2");
  const options = await readFile(new URL("../../../node_modules/@getpaseo/client/dist/daemon-client.d.ts", import.meta.url), "utf8");
  assert.match(options, /sourceAgentId\?: string;/);
  assert.match(options, /messageId\?: string;/);
  assert.match(options, /activeTurnBehavior\?: ActiveTurnBehavior;/);
  const client = await readFile(new URL("../../../node_modules/@getpaseo/client/dist/daemon-client.js", import.meta.url), "utf8");
  assert.match(client, /throw new Error\(payload\.error \?\? "sendAgentMessage rejected"\);/);
});
