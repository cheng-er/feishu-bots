import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgentPort } from "../../server/paseo/agents.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";

test("F5c-01 normalizes only the tool permission fields", async () => {
  const fake = new FakePaseo();
  fake.pendingPermissions = [{
    id: "r1", provider: "claude", name: "Bash", kind: "tool", title: "Run", description: "d",
    detail: { type: "shell", command: "ls" }, suggestions: [], extra: 1,
  }];
  assert.deepEqual(await fake.permissions("a"), [{
    requestId: "r1", kind: "tool", name: "Bash", title: "Run", description: "d",
    detail: "ls", detailType: "shell", command: "ls", toolName: "Bash", planText: null, actions: [], questions: [],
  }]);
});

test("F5c-02 extracts the plan text and valid actions", async () => {
  const fake = new FakePaseo();
  fake.pendingPermissions = [{
    id: "r1", kind: "plan", metadata: { planText: "P" },
    actions: [
      { id: "reject", label: "Reject", behavior: "deny", variant: "danger" },
      { id: "bad", label: 1, behavior: "allow" },
      { id: "maybe", label: "Maybe", behavior: "maybe" },
      { id: "implement", label: "Implement", behavior: "allow", intent: "implement" },
    ],
  }];
  assert.deepEqual(await fake.permissions("a"), [{
    requestId: "r1", kind: "plan", name: "", title: null, description: null, detail: null,
    detailType: null, toolName: null, planText: "P", actions: [
      { id: "reject", label: "Reject", behavior: "deny" },
      { id: "implement", label: "Implement", behavior: "allow" },
    ], questions: [],
  }]);
});

test("F5c-03 extracts questions and options in order", async () => {
  const fake = new FakePaseo();
  fake.pendingPermissions = [{
    id: "r1", kind: "question", input: { questions: [
      { question: "Q1", header: "H", options: [{ label: "A" }, { label: "B" }], multiSelect: false, allowOther: true },
      { question: "", header: "x" },
      { question: "Q3", options: ["C"], multiSelect: true },
      { question: "Q4", multiSelect: "yes" },
    ] },
  }];
  const [request] = await fake.permissions("a");
  assert.equal(request.kind, "question");
  assert.deepEqual(request.questions, [
    { header: "H", question: "Q1", options: ["A", "B"], multiSelect: false },
    { header: null, question: "Q3", options: ["C"], multiSelect: true },
    { header: null, question: "Q4", options: [], multiSelect: false },
  ]);
});

test("F5c-04 folds unknown kinds and skips malformed requests", async () => {
  const fake = new FakePaseo();
  fake.pendingPermissions = [
    { id: "r1", kind: "mode", name: 1, title: "", description: 2, metadata: { planText: [] }, actions: "x" },
    { id: "r2", kind: "other" }, {}, { id: "" }, { id: 1 }, null, "x", { id: "r3", kind: "weird" },
  ];
  const requests = await fake.permissions("a");
  assert.deepEqual(requests.map(({ requestId, kind }) => [requestId, kind]), [
    ["r1", "other"], ["r2", "other"], ["r3", "other"],
  ]);
  assert.deepEqual(requests[0], {
    requestId: "r1", kind: "other", name: "", title: null, description: null,
    detail: null, detailType: null, toolName: null, planText: null, actions: [], questions: [],
  });

  fake.pendingPermissions = "x";
  assert.deepEqual(await fake.permissions("a"), []);
  fake.pendingPermissions = [{ id: "r1" }];
  fake.missing = true;
  assert.deepEqual(await fake.permissions("a"), []);
});

test("F5c-05 extracts SDK detail text and caps serialized input", async () => {
  const fake = new FakePaseo();
  const circular: { self?: unknown } = {};
  circular.self = circular;
  fake.pendingPermissions = [
    { detail: { type: "shell", command: "ls" }, input: { ignore: true } },
    { detail: { type: "read", filePath: "read.txt" } },
    { detail: { type: "edit", filePath: "edit.txt" } },
    { detail: { type: "write", filePath: "write.txt" } },
    { detail: { type: "search", query: "needle" } },
    { detail: { type: "fetch", url: "https://example.test/" } },
    { detail: { type: "plain_text", text: "message" } },
    { detail: { type: "unknown" }, input: { a: 1 } },
    { detail: { type: "read", filePath: 123 }, input: { a: "x".repeat(1992) } },
    { input: circular },
  ].map((request, index) => ({ id: String(index), ...request }));
  assert.deepEqual((await fake.permissions("a")).map(request => request.detail), [
    "ls", "read.txt", "edit.txt", "write.txt", "needle", "https://example.test/", "message",
    '{"a":1}', '{"a":"' + "x".repeat(1494), null,
  ]);
});

test("F5c-06 resolves the wait response and removes its pending request", async () => {
  const fake = new FakePaseo();
  fake.pendingPermissions = [{ id: "r1" }];
  fake.pendingPermissionsByAgent.set("a", [{ id: "r1" }, { id: "r2" }]);
  fake.respondResults = [{ accepted: true }];
  assert.deepEqual(await fake.respondPermission("a", "r1", { behavior: "allow" }), { kind: "resolved" });
  assert.deepEqual(fake.responds, [{ agentId: "a", requestId: "r1", response: { behavior: "allow" }, via: "wait" }]);
  assert.deepEqual(fake.respondResults, []);
  assert.deepEqual((await fake.permissions("a")).map(request => request.requestId), ["r2"]);
  assert.deepEqual((await fake.permissions("b")).map(request => request.requestId), ["r1"]);
});

test("F5c-07 classifies daemon errors without removing pending requests", async () => {
  const fake = new FakePaseo();
  fake.pendingPermissions = [{ id: "r1" }];
  fake.respondResults = [
    Error("Request failed: No pending permission request with id 'r1'"),
    Error("question_answer_required"),
    Error("A response to this permission request is already being submitted"),
    Error("boom"),
  ];
  for (const kind of ["gone", "invalid", "busy", "uncertain"]) {
    assert.deepEqual(await fake.respondPermission("a", "r1", { behavior: "allow" }), { kind });
  }
  assert.deepEqual((await fake.permissions("a")).map(request => request.requestId), ["r1"]);
});

test("F5c-08 returns uncertain on timeout and abort", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fake = new FakePaseo();
  const timeouts: number[] = [];
  const port = createAgentPort({
    api: fake.api,
    receiptsSupported: () => true,
    respondAndWait(_agentId, _requestId, _reply, timeoutMs) {
      timeouts.push(timeoutMs);
      return new Promise(() => {});
    },
  }, { callTimeoutMs: 20 });

  let settled = false;
  const timed = port.respondPermission("a", "r1", { behavior: "allow" }).then(result => {
    settled = true;
    return result;
  });
  t.mock.timers.tick(15019);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  assert.deepEqual(await timed, { kind: "uncertain" });

  const abort = new AbortController();
  const stopped = port.respondPermission("a", "r1", { behavior: "allow" }, abort.signal);
  abort.abort();
  assert.deepEqual(await stopped, { kind: "uncertain" });
  assert.deepEqual(timeouts, [15000, 15000]);
});

test("F5c-09 falls back to the public API after disabling wait", async () => {
  const fake = new FakePaseo();
  fake.waitSupported = false;
  fake.pendingPermissions = [{ id: "r1" }];
  fake.respondResults = [Error("No pending permission request")];
  assert.deepEqual(await fake.respondPermission("a", "r1", { behavior: "deny" }), { kind: "gone" });
  assert.deepEqual((await fake.permissions("a")).map(request => request.requestId), ["r1"]);
  assert.deepEqual(await fake.respondPermission("a", "r1", { behavior: "allow" }), { kind: "uncertain" });
  assert.deepEqual(fake.responds, [
    { agentId: "a", requestId: "r1", response: { behavior: "deny" }, via: "api" },
    { agentId: "a", requestId: "r1", response: { behavior: "allow" }, via: "api" },
  ]);
  assert.deepEqual(await fake.permissions("a"), []);

  const ref = fake.api.agents.ref;
  const api = { agents: { ...fake.api.agents, ref: (id: string) => ({
    ...ref(id),
    respondToPermission: () => new Promise<void>(() => {}),
  }) } };
  const port = createAgentPort({ api, receiptsSupported: () => true }, { callTimeoutMs: 20 });
  const watchdog = Promise.withResolvers<string>();
  const timer = setTimeout(() => watchdog.resolve("response still pending"), 1000);
  try {
    assert.deepEqual(await Promise.race([
      port.respondPermission("a", "r1", { behavior: "allow" }),
      watchdog.promise,
    ]), { kind: "uncertain" });
  } finally {
    clearTimeout(timer);
  }
});

test("F5c-10 propagates refresh failure and timeout", async () => {
  const fake = new FakePaseo();
  fake.online = false;
  await assert.rejects(() => fake.permissions("a"), { message: "DAEMON_CONNECTION_LOST" });

  fake.online = true;
  fake.refreshGate = new Promise(() => {});
  const port = createAgentPort({ api: fake.api, receiptsSupported: () => true }, { callTimeoutMs: 20 });
  await assert.rejects(() => port.permissions("a"), { message: "PASEO_UNAVAILABLE" });
});

test("F5c-11 forwards the daemon permission response with the original arguments", async t => {
  const home = await mkdtemp(join(tmpdir(), "feishu-permission-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const calls: unknown[][] = [];
  const result = { accepted: true };
  const key = Symbol.for("feishu.test.permission-client");
  const client = {
    connect: async () => {},
    close: async () => {},
    async respondToPermissionAndWait(...args: unknown[]) {
      calls.push(args);
      return result;
    },
  };
  Reflect.set(globalThis, key, {
    createHostClient: () => client,
    createPaseoApi: () => ({ dispose: async () => {} }),
  });
  const hooks = registerHooks({ resolve(name, context, next) {
    if (name !== "@getpaseo/client" && name !== "@getpaseo/client/node") return next(name, context);
    const code = 'export const { createPaseoApi, createHostClient } = globalThis[Symbol.for("feishu.test.permission-client")]';
    return { url: "data:text/javascript," + encodeURIComponent(code), shortCircuit: true };
  } });
  t.after(() => { hooks.deregister(); Reflect.deleteProperty(globalThis, key); });
  const { connectLocalDaemon } = await import("../../server/paseo/daemon.ts");
  await writeFile(join(home, "paseo.pid"), JSON.stringify({ pid: 2, listen: "localhost:42" }));
  await writeFile(join(home, "local-credential"), "x".repeat(43));
  const conn = await connectLocalDaemon(home);
  t.after(() => conn.close());

  const reply = { behavior: "allow" as const, selectedActionId: "implement", updatedInput: { answers: { Q1: "A" } } };
  assert.equal(await conn.respondAndWait("a", "r1", reply, 15000), result);
  assert.deepEqual(calls, [["a", "r1", reply, 15000]]);
});

test("F5c-13 isolates property reads that throw", async t => {
  await t.test("skips the failing item and keeps the next request", async () => {
    const fake = new FakePaseo();
    fake.pendingPermissions = [
      { id: "r1", get title() { throw Error("title getter"); } },
      { id: "r2", title: "Ready" },
    ];
    assert.deepEqual((await fake.permissions("a")).map(request => request.requestId), ["r2"]);
  });

  await t.test("returns an empty list when pendingPermissions cannot be read", async () => {
    const fake = new FakePaseo();
    const ref = fake.api.agents.ref;
    const api = { agents: { ...fake.api.agents, ref: (id: string) => ({
      ...ref(id),
      refresh: async () => ({ agent: {
        get pendingPermissions() { throw Error("pendingPermissions getter"); },
      } }),
    }) } } as typeof fake.api;
    const port = createAgentPort({ api, receiptsSupported: () => true });
    assert.deepEqual(await port.permissions("a"), []);
  });

  await t.test("returns uncertain when the error message cannot be read", async () => {
    const fake = new FakePaseo();
    const port = createAgentPort({
      api: fake.api,
      receiptsSupported: () => true,
      async respondAndWait() { throw { get message() { throw Error("message getter"); } }; },
    });
    assert.deepEqual(await port.respondPermission("a", "r1", { behavior: "allow" }), { kind: "uncertain" });
  });
});

test("F5c-14 uses object input when detail text is empty", async () => {
  const fake = new FakePaseo();
  fake.pendingPermissions = [{ id: "r1", detail: { type: "shell", command: "" }, input: { a: 1 } }];
  const [request] = await fake.permissions("a");
  assert.equal(request.detail, '{"a":1}');
});

test("F5c-15 does not serialize array input as detail", async () => {
  const fake = new FakePaseo();
  fake.pendingPermissions = [{ id: "r1", input: [1] }];
  const [request] = await fake.permissions("a");
  assert.equal(request.detail, null);
});
