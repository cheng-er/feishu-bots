import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { z } from "zod";
import { errorCodes } from "../../shared/errors.ts";
import { CardTemplateRegistryV1Schema } from "../../shared/f7-cards.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import { PluginStateSchema } from "../../shared/state.ts";

const binding = { agentId: "agent-question", chatId: "chat-question", boundAt: "2026-11-20T00:00:00Z" };
const declaration = {
  version: 1 as const,
  appId: "cli_example",
  bindings: [{ bindingId: "question", ...binding, followSlotId: "question" }],
  roleSlots: [
    { slotId: "question", agentId: "agent-question", displayName: "问答", allowFollow: true },
    { slotId: "assistant", agentId: "agent-assistant", displayName: "助理", allowFollow: false },
  ],
  capabilities: [
    { bindingId: "question", capability: "transfer" as const, followSlot: true as const },
    { bindingId: "question", capability: "notify" as const },
  ],
  routes: [{ routeId: "to-assistant", sourceBindingId: "question", targetSlotId: "assistant" }],
  producers: [{ producerId: "scheduler", destinations: [
    { destinationAlias: "reminder", type: "notice", target: { bindingId: "question" } },
    { destinationAlias: "appointment", type: "role-follow", target: { slotId: "question" } },
  ] }],
};
const requestId = "12345678-9abc-4def-8abc-123456789abc";
const sendFile = { requestId, relativePath: "notes/示例.png" };
const transfer = { requestId, routeId: "to-assistant", text: "请处理" };
const notify = { requestId, text: "请查看" };
const event = {
  producerId: "scheduler", eventId: "reminder-1", type: "notice", version: 2,
  expiresAt: "2026-11-25T00:00:00Z", destinationAlias: "reminder", payload: { text: "下午开会" },
};

function padJson(value: unknown, bytes: number): string {
  const json = JSON.stringify(value);
  return json + " ".repeat(bytes - Buffer.byteLength(json, "utf8"));
}

test("Gs-01a the declaration is strict and rejects duplicate registrations and invalid references", async () => {
  const { GCapabilitiesV1Schema: schema } = await import("../../shared/g-common.ts");
  const [entry] = declaration.bindings;
  const [slot] = declaration.roleSlots;
  const [route] = declaration.routes;
  const [producer] = declaration.producers;
  const [destination] = producer.destinations;
  const [capability, notice] = declaration.capabilities;
  assert.deepEqual(schema.parse(declaration), declaration);
  for (const invalid of [
    { version: 2 }, { mode: "extra" }, { appId: "another-app" },
    { bindings: [{ ...entry, extra: true }] }, { bindings: [entry, entry] },
    { bindings: [entry, { ...entry, bindingId: "second", chatId: "chat-second" }] },
    { bindings: [entry, { ...entry, bindingId: "second", agentId: "other", followSlotId: undefined }] },
    { bindings: [{ ...entry, followSlotId: "missing" }] },
    { bindings: [{ ...entry, followSlotId: "assistant" }] },
    { roleSlots: [{ ...slot, extra: true }] }, { roleSlots: [...declaration.roleSlots, slot] },
    { roleSlots: [{ ...slot, allowFollow: false }, declaration.roleSlots[1]] },
    { capabilities: [capability, capability] }, { capabilities: [{ ...notice, bindingId: "missing" }] },
    { capabilities: [{ ...notice, capability: "any" }] }, { capabilities: [{ ...notice, extra: true }] },
    { bindings: [{ ...entry, followSlotId: undefined }] },
    { routes: [route, route] }, { routes: [{ ...route, sourceBindingId: "missing" }] },
    { routes: [{ ...route, targetSlotId: "missing" }] }, { routes: [{ ...route, agentId: "manual" }] },
    { producers: [producer, producer] }, { producers: [{ ...producer, extra: true }] },
    { producers: [{ ...producer, destinations: [destination, destination] }] },
    { producers: [{ ...producer, destinations: [{ ...destination, extra: true }] }] },
    { producers: [{ ...producer, destinations: [{ ...destination, target: { bindingId: "missing" } }] }] },
    { producers: [{ ...producer, destinations: [{ ...destination, target: { slotId: "missing" } }] }] },
    { producers: [{ ...producer, destinations: [{ ...destination, target: { ...destination.target, chatId: "manual" } }] }] },
  ]) {
    assert.equal(schema.safeParse({ ...declaration, ...invalid }).success, false, JSON.stringify(invalid));
  }
});

test("Gs-01b declaration and event files accept 64 KiB and reject one more raw UTF-8 byte", async () => {
  const { G_CAPABILITIES_PATH, parseGCapabilities, parseGEvent, gEventSchema } = await import("../../shared/g-common.ts");
  assert.equal(G_CAPABILITIES_PATH, "extensions/capabilities.v1.json");
  assert.deepEqual(parseGCapabilities(padJson(declaration, 65536)), { status: "loaded", declaration });
  assert.deepEqual(parseGCapabilities(padJson(declaration, 65537)), {
    status: "invalid", diagnostic: { operation: "load-capabilities", code: "G_CONFIG_INVALID" },
  });
  const schema = gEventSchema(declaration, "notice", z.object({ text: z.string() }).strict());
  assert.deepEqual(parseGEvent(padJson(event, 65536), schema), { ok: true, event });
  assert.deepEqual(parseGEvent(padJson(event, 65537), schema), { ok: false, code: "G_INVALID_DATA" });
});

test("Gs-01c bounded declaration strings count code points and reject F7 control characters", async () => {
  const { GCapabilitiesV1Schema: schema } = await import("../../shared/g-common.ts");
  const withName = (displayName: string) => ({
    ...declaration, roleSlots: [{ ...declaration.roleSlots[0], displayName }, declaration.roleSlots[1]],
  });
  const max = withName("😀".repeat(60));
  assert.deepEqual(schema.parse(max), max);
  for (const name of ["😀".repeat(61), " ", "a\n", "a\r", "a\t", "a\u0000", "a\u007f", "a\u009f", "a\u2028", "a\u2029"]) {
    assert.equal(schema.safeParse(withName(name)).success, false, JSON.stringify(name));
  }
});

test("Gs-02a tool inputs accept only their own fields and a canonical UUID v4", async () => {
  const { G_TOOL_NAMES, GSendFileInputSchema, gTransferInputSchema, GNotifyInputSchema } = await import("../../shared/g-common.ts");
  assert.deepEqual(G_TOOL_NAMES, {
    sendFile: "feishu_bots_send_file", transfer: "feishu_bots_transfer", notify: "feishu_bots_notify",
  });
  const routeSchema = gTransferInputSchema(["to-assistant"]);
  for (const [schema, input] of [[GSendFileInputSchema, sendFile], [routeSchema, transfer], [GNotifyInputSchema, notify]] as const) {
    assert.deepEqual(schema.parse(input), input);
    for (const field of ["agentId", "sourceAgentId", "targetAgentId", "chatId", "appId", "ownerOpenId", "rootAlias"]) {
      assert.equal(schema.safeParse({ ...input, [field]: "manual" }).success, false, field);
    }
    for (const badId of [requestId.toUpperCase(), requestId.replace("-4def", "-5def"),
      requestId.replace("-8abc", "-7abc"), requestId + "\n"]) {
      assert.equal(schema.safeParse({ ...input, requestId: badId }).success, false, badId);
    }
  }
  assert.equal(routeSchema.safeParse({ ...transfer, routeId: "other-route" }).success, false);
  assert.equal(gTransferInputSchema([]).safeParse(transfer).success, false);
  const pathLimit = { ...sendFile, relativePath: "😀".repeat(4096) };
  assert.deepEqual(GSendFileInputSchema.parse(pathLimit), pathLimit);
  for (const relativePath of [pathLimit.relativePath + "a", "/absolute", "\\absolute", "C:notes.png", "a\nb", " "]) {
    assert.equal(GSendFileInputSchema.safeParse({ ...sendFile, relativePath }).success, false, relativePath.slice(0, 30));
  }
});

test("Gs-02b transfer and notify bound the UTF-8 bytes of text and reject controls", async () => {
  const { gTransferInputSchema, GNotifyInputSchema } = await import("../../shared/g-common.ts");
  for (const [schema, input, bytes] of [
    [gTransferInputSchema(["to-assistant"]), transfer, 16384], [GNotifyInputSchema, notify, 8192],
  ] as const) {
    const text = "😀".repeat(bytes / 4 - 1) + "éxx";
    assert.equal(Buffer.byteLength(text), bytes);
    assert.deepEqual(schema.parse({ ...input, text }), { ...input, text });
    for (const invalid of [text + "x", " ", "a\u0000", "a\u0085", "a\r", "a\u2028", "a\u2029"]) {
      assert.equal(schema.safeParse({ ...input, text: invalid }).success, false);
    }
  }
});

test("Gs-02c events only accept registered producer, destination, type and strict payload", async () => {
  const { gEventSchema, parseGEvent } = await import("../../shared/g-common.ts");
  const schema = gEventSchema(declaration, "notice", z.object({ text: z.string() }).strict());
  assert.deepEqual(schema.parse(event), event);
  for (const invalid of [
    { producerId: "unknown" }, { destinationAlias: "unknown" }, { destinationAlias: "appointment" },
    { type: "role-follow" }, { version: 0 }, { version: 1.5 }, { expiresAt: "tomorrow" },
    { eventId: "" }, { payload: { text: "x", chatId: "manual" } }, { appId: "manual" },
  ]) {
    assert.deepEqual(parseGEvent(JSON.stringify({ ...event, ...invalid }), schema), { ok: false, code: "G_INVALID_DATA" });
  }
});

test("Gs-03 scoped requests replay identical inputs, reject changed inputs and retain their outcome after JSON round-trip", async () => {
  const { gRequestKey, gInputFingerprint, GRequestRecordSchema, matchGRequest, gTransferInputSchema } =
    await import("../../shared/g-common.ts");
  const scope = { appId: "cli_example", ...binding, operation: "transfer" as const, requestId };
  const key = gRequestKey(scope);
  assert.equal(key, '["cli_example","agent-question","chat-question","2026-11-20T00:00:00Z","transfer","12345678-9abc-4def-8abc-123456789abc"]');
  for (const change of [{ appId: "cli_other" }, { agentId: "other" }, { chatId: "other" },
    { boundAt: "2026-11-20T00:00:01Z" }, { operation: "notify" as const }, { requestId: "another" }]) {
    assert.notEqual(gRequestKey({ ...scope, ...change }), key);
  }
  const hash = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
  const schema = gTransferInputSchema(["to-assistant", "another"]);
  const fingerprint = gInputFingerprint("transfer", schema.parse(transfer), hash);
  assert.equal(fingerprint, hash('["transfer","to-assistant","请处理"]'));
  const reordered = { text: transfer.text, routeId: transfer.routeId, requestId };
  assert.equal(gInputFingerprint("transfer", reordered, hash), fingerprint);
  assert.equal(gInputFingerprint("send_file", sendFile, hash), hash('["send_file","notes/示例.png"]'));
  assert.equal(gInputFingerprint("notify", notify, hash), hash('["notify","请查看"]'));
  const record = { scope, fingerprint, state: { status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null } };
  const restored = GRequestRecordSchema.parse(JSON.parse(JSON.stringify(record)));
  assert.deepEqual(restored, record);
  const intent = { ...record, state: { status: "started" } };
  assert.deepEqual(GRequestRecordSchema.parse(intent), intent);
  assert.equal(GRequestRecordSchema.safeParse({ ...record, fingerprint: "正文" }).success, false);
  assert.equal(GRequestRecordSchema.safeParse({ ...record, state: { status: "started", text: "正文" } }).success, false);
  assert.deepEqual(matchGRequest(restored, key, fingerprint), { status: "reuse", state: record.state });
  for (const input of [{ ...transfer, text: "请处理！" }, { ...transfer, routeId: "another" }]) {
    assert.deepEqual(matchGRequest(restored, key, gInputFingerprint("transfer", input, hash)),
      { status: "conflict", code: "G_REQUEST_CONFLICT" });
  }
  assert.deepEqual(matchGRequest(restored, gRequestKey({ ...scope, requestId: "another" }), fingerprint), { status: "new" });
});

test("Gs-04a missing declaration disables G and corrupt declarations return only a fixed diagnostic", async () => {
  const { parseGCapabilities } = await import("../../shared/g-common.ts");
  assert.deepEqual(parseGCapabilities(undefined), { status: "disabled" });
  const diagnostic = { status: "invalid", diagnostic: { operation: "load-capabilities", code: "G_CONFIG_INVALID" } };
  for (const input of ["sensitive payload", "", "null", JSON.stringify({ ...declaration, private: "secret text" })]) {
    assert.deepEqual(parseGCapabilities(input), diagnostic);
  }
  let installed = JSON.stringify(declaration);
  const first = parseGCapabilities(installed);
  const changed = { ...declaration, routes: [{ ...declaration.routes[0], routeId: "new-route" }] };
  installed = JSON.stringify(changed);
  assert.deepEqual(first, { status: "loaded", declaration });
  assert.deepEqual(parseGCapabilities(installed), { status: "loaded", declaration: changed });
});

test("Gs-04b old v1 state and the independent F7 v1 declaration still load", () => {
  const oldState = { version: 1, bindings: [{ ...binding, ownerOpenId: "owner-example" }], seen: [], jobs: [] };
  assert.deepEqual(PluginStateSchema.parse(oldState), {
    ...oldState, pairings: [], pairLocks: [], approvals: [], f6AppId: null, verifiedFeishuIdentity: null,
    feishuIdentityChallenge: null, groupCreations: [],
  });
  const f7 = { version: 1, cards: [{
    id: "demo.summary", appId: "cli_example", binding, title: "Summary",
    sections: [{ key: "main", label: "Main", maxItems: 2 }],
  }] };
  assert.deepEqual(CardTemplateRegistryV1Schema.parse(f7), f7);
  assert.equal(CardTemplateRegistryV1Schema.safeParse(declaration).success, false);
});

test("Gs-05a results expose only settled statuses, closed codes and provable retry times", async () => {
  const { GOperationResultSchema: schema } = await import("../../shared/g-common.ts");
  const rejected = { status: "rejected", code: "FEISHU_RATE_LIMIT", retryAfterMs: 0 };
  const uncertain = { status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null };
  for (const result of [{ status: "queued" }, { status: "confirmed" }, rejected,
    { ...rejected, retryAfterMs: null }, { ...rejected, code: "PASEO_UNAVAILABLE", retryAfterMs: null }, uncertain]) {
    assert.deepEqual(schema.parse(result), result);
  }
  for (const result of [{ status: "started" }, { status: "confirmed", message: "private" },
    { ...rejected, code: "INVENTED" }, { ...rejected, code: "SEND_UNCERTAIN" }, { ...rejected, code: "PASEO_UNAVAILABLE" },
    { ...rejected, retryAfterMs: -1 }, { ...rejected, retryAfterMs: 1.5 }, { ...rejected, retryAfterMs: undefined },
    { ...uncertain, retryAfterMs: 0 }, { ...uncertain, code: "INTERNAL" }]) {
    assert.equal(schema.safeParse(result).success, false, JSON.stringify(result));
  }
});

test("Gs-05b all G messages and errors exist in both dictionaries and interpolate the transfer target", () => {
  assert.deepEqual(errorCodes.filter(code => code.startsWith("G_")), [
    "G_CONFIG_INVALID", "G_INVALID_DATA", "G_NOT_AUTHORIZED", "G_REQUEST_CONFLICT", "G_BUSY",
  ]);
  for (const key of ["mediaQueued", "mediaRejected", "mediaUncertain", "mediaSent", "stopIdle", "stopChanged",
    "stopDone", "stopUncertain", "transferQueued", "transferSent", "transferFailed", "transferUncertain",
    "cardOpening", "cardOutdated", "pinUncertain", "bindingFollowed", "bindingFollowBlocked", "noticeSent",
    "noticeUncertain", "groupStatus", "errG_CONFIG_INVALID", "errG_INVALID_DATA", "errG_NOT_AUTHORIZED",
    "errG_REQUEST_CONFLICT", "errG_BUSY"] as const) {
    assert.match(en[key], /[A-Za-z]/, key);
    assert.match(zhCN[key], /[\u4e00-\u9fff]/, key);
  }
  assert.equal(en.transferSent, "Transferred to {{target}}");
  assert.equal(zhCN.transferSent, "已转给 {{target}}");
});

test("G-01 transfer and notify preserve LF, CRLF and tabs within the original byte limits", async () => {
  const { gTransferInputSchema, GNotifyInputSchema, GCapabilitiesV1Schema } = await import("../../shared/g-common.ts");
  for (const [schema, input, maxBytes] of [
    [gTransferInputSchema(["to-assistant"]), transfer, 16384], [GNotifyInputSchema, notify, 8192],
  ] as const) {
    const text = "😀".repeat(maxBytes / 4 - 2) + "a\nb\r\n\tc!";
    assert.equal(Buffer.byteLength(text, "utf8"), maxBytes);
    assert.deepEqual(schema.safeParse({ ...input, text }), { success: true, data: { ...input, text } });
    for (const invalid of [text + "x", "\n\r\n\t", "a\rb", "a\r\rb", "a\u000b", "a\u000c", "a\u001f", "a\u007f", "a\u009f"]) {
      assert.equal(schema.safeParse({ ...input, text: invalid }).success, false);
    }
  }
  for (const displayName of ["a\nb", "a\r\nb", "a\tb"]) {
    const roleSlots = [{ ...declaration.roleSlots[0], displayName }, declaration.roleSlots[1]];
    assert.equal(GCapabilitiesV1Schema.safeParse({ ...declaration, roleSlots }).success, false);
  }
});

test("G-02 a capability with explicit false and one with no follow flag both work on a fixed binding", async () => {
  const { GCapabilitiesV1Schema } = await import("../../shared/g-common.ts");
  const fixed = { ...declaration, bindings: [{ bindingId: "question", ...binding }] };
  const grant = { bindingId: "question", capability: "transfer" };
  for (const capability of [grant, { ...grant, followSlot: false }]) {
    const value = { ...fixed, capabilities: [capability] };
    assert.deepEqual(GCapabilitiesV1Schema.safeParse(value), { success: true, data: value });
  }
  for (const followSlot of [true, null, "false", 0]) {
    assert.equal(GCapabilitiesV1Schema.safeParse({ ...fixed, capabilities: [{ ...grant, followSlot }] }).success, false);
  }
});

test("G-03 non-string declaration and event inputs return the structured failure", async () => {
  const { parseGCapabilities, parseGEvent, gEventSchema } = await import("../../shared/g-common.ts");
  const schema = gEventSchema(declaration, "notice", z.object({ text: z.string() }).strict());
  assert.deepEqual(parseGCapabilities(undefined), { status: "disabled" });
  assert.deepEqual(parseGEvent(undefined, schema), { ok: false, code: "G_INVALID_DATA" });
  for (const value of [null, 1, false, {}, [JSON.stringify(declaration)], new String(JSON.stringify(declaration))]) {
    assert.deepEqual(parseGCapabilities(value), {
      status: "invalid", diagnostic: { operation: "load-capabilities", code: "G_CONFIG_INVALID" },
    });
    assert.deepEqual(parseGEvent(value, schema), { ok: false, code: "G_INVALID_DATA" });
  }
});

test("G-04a tool and declaration text reject lone surrogates and preserve valid pairs and format characters", async () => {
  const { GSendFileInputSchema, gTransferInputSchema, GNotifyInputSchema, parseGCapabilities } = await import("../../shared/g-common.ts");
  const routeSchema = gTransferInputSchema(["to-assistant"]);
  const renderDeclaration = (displayName: string) => ({
    ...declaration, roleSlots: [{ ...declaration.roleSlots[0], displayName }, declaration.roleSlots[1]],
  });
  for (const text of ["\ud800", "x\udfff", "\udc00x\udbff"]) {
    assert.equal(GSendFileInputSchema.safeParse({ ...sendFile, relativePath: text }).success, false);
    assert.equal(routeSchema.safeParse({ ...transfer, text }).success, false);
    assert.equal(GNotifyInputSchema.safeParse({ ...notify, text }).success, false);
    assert.deepEqual(parseGCapabilities(JSON.stringify(renderDeclaration(text))), {
      status: "invalid", diagnostic: { operation: "load-capabilities", code: "G_CONFIG_INVALID" },
    });
  }
  for (const text of ["😀", "\u200b", "\u202e"]) {
    assert.deepEqual(GNotifyInputSchema.parse({ ...notify, text }), { ...notify, text });
    const value = renderDeclaration(text);
    assert.deepEqual(parseGCapabilities(JSON.stringify(value)), { status: "loaded", declaration: value });
  }
});

test("G-04b the event envelope and nested payload reject lone surrogates", async () => {
  const { parseGEvent, gEventSchema } = await import("../../shared/g-common.ts");
  const schema = gEventSchema(declaration, "notice", z.object({ items: z.array(z.object({ text: z.string() }).strict()) }));
  const value = { ...event, payload: { items: [{ text: "😀" }, { text: "\u200b" }] } };
  assert.deepEqual(parseGEvent(JSON.stringify(value), schema), { ok: true, event: value });
  for (const invalid of [{ ...value, eventId: "\ud800" }, { ...value, payload: { items: [{ text: "\udfff" }] } }]) {
    assert.equal(schema.safeParse(invalid).success, false);
    assert.deepEqual(parseGEvent(JSON.stringify(invalid), schema), { ok: false, code: "G_INVALID_DATA" });
  }
});
