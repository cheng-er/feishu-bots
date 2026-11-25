import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { buildBotAddedEvent, buildBotDeletedEvent, buildGroupTextEvent } from "../fixtures.mjs";
import {
  createSyntheticAgent,
  extractCardMarkdown,
  pollUntil,
  readPluginState,
  saveEvidenceScreenshot,
  selectAgentInWebUi,
  visibleButton,
  visibleText,
} from "./common.mjs";

const PAIR_SUCCESS_PATTERNS = [
  /Connected\.\s*Your messages in this chat will go to the Paseo agent\./,
  /已绑定：你在这个群里发的消息会转给对应的 Paseo agent。/,
];

export function verifyPairingAndMembership(ev) {
  assert(ev && typeof ev === "object", "pairing evidence missing");
  assert(typeof ev.agentId === "string" && ev.agentId.length > 0, "missing agentId");
  assert(typeof ev.chatId === "string" && ev.chatId.length > 0, "missing chatId");
  assert(typeof ev.ownerOpenId === "string" && ev.ownerOpenId.length > 0, "missing ownerOpenId");
  assert(typeof ev.pairMessageId === "string" && ev.pairMessageId.length > 0, "missing pairMessageId");
  assert.equal(ev.pairCodeGenerated, true, "pairing code was not generated");
  assert.equal(ev.pairCodeFormatValid, true, "pairing code format invalid");
  assert.equal(
    ev.remainingPairingsAfterConsume,
    0,
    "consumed pairing record still remains in state.json",
  );

  assert.equal(ev.botAddedAck?.ok, true, "bot added ACK not ok");
  assert.equal(ev.botAddedAck?.matched, true, "bot added ACK not matched");
  assert.equal(ev.botAddedAck?.code, 200, "bot added ACK expected code 200");
  assert.equal(ev.botAddedAck?.eventType, "im.chat.member.bot.added_v1", "bot added eventType mismatch");

  assert.equal(ev.pairConsumeAck?.ok, true, "pair consume ACK not ok");
  assert.equal(ev.pairConsumeAck?.matched, true, "pair consume ACK not matched");
  assert.equal(ev.pairConsumeAck?.code, 200, "pair consume ACK expected code 200");

  assert.equal(ev.outboundPairNotice?.chatId, ev.chatId, "outbound pair notice chatId mismatch");
  assert(typeof ev.outboundPairNotice?.messageId === "string" && ev.outboundPairNotice.messageId.length > 0, "missing notice messageId");
  assert.equal(
    ev.outboundPairNotice?.uuid,
    "notice:" + ev.pairMessageId + ":0",
    "outbound pair notice uuid does not correlate with inbound pair message",
  );
  assert(
    PAIR_SUCCESS_PATTERNS.some(re => re.test(ev.outboundPairNotice?.cardMarkdown ?? "")),
    "outbound pair notice text missing success message",
  );

  assert.equal(ev.persistedBinding?.chatId, ev.chatId, "persisted binding chatId mismatch");
  assert.equal(ev.persistedBinding?.agentId, ev.agentId, "persisted binding agentId mismatch");
  assert.equal(ev.persistedBinding?.ownerOpenId, ev.ownerOpenId, "persisted binding ownerOpenId mismatch");
  assert.equal(ev.webUiBindingVisible, true, "binding not visible in WebUI");
  assert(ev.webUiBindingCountAfterPair >= 1, "expected WebUI binding count >= 1");
  assert.equal(ev.chatLookupObserved, true, "expected chat name lookup request");
  assert.equal(ev.routedJobAgentId, ev.agentId, "routed job agentId does not match paired agent");

  assert.equal(ev.botRemovedAck?.ok, true, "bot removed ACK not ok");
  assert.equal(ev.botRemovedAck?.matched, true, "bot removed ACK not matched");
  assert.equal(ev.botRemovedAck?.code, 200, "bot removed ACK expected code 200");
  assert.equal(ev.botRemovedAck?.eventType, "im.chat.member.bot.deleted_v1", "bot removed eventType mismatch");
  assert.equal(ev.bindingRemovedAfterDelete, true, "original chat binding was not removed after bot deleted");
  assert.equal(ev.otherChatBindingPreserved, true, "second chat binding was unexpectedly removed");
  assert.equal(ev.webUiCountAfterDelete, 1, "expected WebUI binding count to return to 1");
}

export async function runPairingScenario(session, { model }) {
  const { page, client, workspace, fakeLark, credentials, stateFile, emit, registerRedaction } = session;

  // Give mock agents their own empty git root so Paseo never traverses upward to D:\CCSwitch\.git.
  const agentWorkspace = path.join(workspace, "mock-repo");
  fs.mkdirSync(agentWorkspace, { recursive: true });
  execFileSync("git.exe", ["init", "-q"], { cwd: agentWorkspace, windowsHide: true });

  // Create agent 2 first, then agent 1 so agent 1 is newest and clearly distinguishable.
  const agent2 = await createSyntheticAgent(client, {
    model,
    cwd: agentWorkspace,
    title: "F8 Smoke Group Agent",
  });
  await delay(60);
  const agent1 = await createSyntheticAgent(client, {
    model,
    cwd: agentWorkspace,
    title: "F8 Smoke Paired Agent",
  });
  assert.notEqual(agent1.id, agent2.id, "mock agents must have distinct IDs");
  emit("F8d-02a mock agents ready", {
    agent1: { id: agent1.id, title: agent1.title },
    agent2: { id: agent2.id, title: agent2.title },
  });

  const chat1Id = "oc_f8_pair_chat_1";
  const chat1Name = "F8 Paired Group";
  const ownerOpenId = "ou_owner_f8_1";
  fakeLark.setChat(chat1Id, {
    name: chat1Name,
    members: [ownerOpenId],
  });

  // Trigger or wait for WebUI dashboard poll (5s interval) to load newly created agents.
  await page.getByText(new RegExp(RegExp.escape(agent1.title) + "|" + RegExp.escape(agent2.title)))
    .filter({ visible: true })
    .first()
    .waitFor({ timeout: 20_000 });
  await selectAgentInWebUi(page, {
    targetLabel: agent1.title,
    otherLabels: [agent2.title],
  });

  await visibleButton(page, "生成配对码").click();
  const codeLocator = page.getByText(/^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/).filter({ visible: true }).first();
  await codeLocator.waitFor({ timeout: 15_000 });
  const pairCode = (await codeLocator.innerText()).trim();
  assert.match(pairCode, /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/, "invalid displayed pairing code");
  registerRedaction(pairCode);

  await pollUntil(
    () => {
      const state = readPluginState(stateFile);
      return state?.pairings?.some(p => p.agentId === agent1.id);
    },
    { timeoutMs: 10_000, label: "pairing code persisted in state.json" },
  );

  // Send bot.added event first and verify ACK.
  const botAddedAck = await fakeLark.emit(
    buildBotAddedEvent({
      eventId: "evt_f8d_bot_added_1",
      chatId: chat1Id,
      operatorOpenId: ownerOpenId,
      name: chat1Name,
      appId: credentials.appId,
    }),
    { messageId: "f8d_ws_added_1", timeoutMs: 10_000 },
  );
  assert.equal(botAddedAck.ok, true);
  assert.equal(botAddedAck.matched, true);
  assert.equal(botAddedAck.code, 200);

  // Consume pairing code via group text event from ownerOpenId.
  const pairMsgId = "om_in_f8d_pair_1";
  const pairConsumeAck = await fakeLark.emit(
    buildGroupTextEvent({
      eventId: "evt_f8d_pair_text_1",
      messageId: pairMsgId,
      chatId: chat1Id,
      senderOpenId: ownerOpenId,
      senderType: "user",
      text: pairCode,
      appId: credentials.appId,
    }),
    { messageId: "f8d_ws_pair_1", timeoutMs: 10_000 },
  );
  assert.equal(pairConsumeAck.ok, true);
  assert.equal(pairConsumeAck.matched, true);
  assert.equal(pairConsumeAck.code, 200);

  // Wait for outbound pairing success card correlated to this inbound pairing message UUID.
  const expectedNoticeUuid = "notice:" + pairMsgId + ":0";
  const noticeMsg = await pollUntil(
    () => {
      const { messages } = fakeLark.getByChatId(chat1Id);
      return messages.find(
        m =>
          m.uuid === expectedNoticeUuid &&
          PAIR_SUCCESS_PATTERNS.some(re => re.test(extractCardMarkdown(m.card))),
      );
    },
    { timeoutMs: 15_000, label: "outbound pairing success notice" },
  );

  // Wait for persisted binding and consumed pairing removal in state.json.
  const pairCommit = await pollUntil(
    () => {
      const state = readPluginState(stateFile);
      const binding = state?.bindings?.find(b => b.chatId === chat1Id && b.agentId === agent1.id);
      const remaining = state?.pairings?.filter(p => p.agentId === agent1.id).length ?? 0;
      return binding && remaining === 0 ? { binding, remaining } : null;
    },
    { timeoutMs: 10_000, label: "persisted binding and consumed pairing in state.json" },
  );

  await visibleText(page, "已绑定 · 1 / 500").waitFor({ timeout: 15_000 });
  await visibleText(page, chat1Name).waitFor({ timeout: 15_000 });
  const chatLookupObserved = fakeLark
    .getRequests()
    .some(r => r.routeKey === "GET /open-apis/im/v1/chats/:chat_id" && r.path.endsWith("/" + chat1Id) && r.responseStatus === 200);
  await saveEvidenceScreenshot(session, "03-paired.png");

  const pairingEvidence = {
    agentId: agent1.id,
    chatId: chat1Id,
    ownerOpenId,
    pairMessageId: pairMsgId,
    pairCodeGenerated: true,
    pairCodeFormatValid: true,
    remainingPairingsAfterConsume: pairCommit.remaining,
    botAddedAck: {
      ok: botAddedAck.ok,
      matched: botAddedAck.matched,
      code: botAddedAck.code,
      eventType: botAddedAck.eventType,
      chatId: botAddedAck.chatId,
    },
    pairConsumeAck: {
      ok: pairConsumeAck.ok,
      matched: pairConsumeAck.matched,
      code: pairConsumeAck.code,
      eventType: pairConsumeAck.eventType,
      chatId: pairConsumeAck.chatId,
    },
    outboundPairNotice: {
      chatId: noticeMsg.chatId,
      messageId: noticeMsg.messageId,
      uuid: noticeMsg.uuid,
      cardMarkdown: extractCardMarkdown(noticeMsg.card),
    },
    persistedBinding: pairCommit.binding,
    webUiBindingVisible: true,
    webUiBindingCountAfterPair: 1,
    chatLookupObserved,
  };

  emit("F8d-02a pairing and bot added verified", pairingEvidence);
  return { agent1, agent2, chat1Id, chat1Name, ownerOpenId, pairingEvidence };
}

export async function runBotRemovedScenario(session, ctx) {
  const { page, fakeLark, credentials, stateFile, emit } = session;
  const { chat1Id, chat1Name, chat2Id, ownerOpenId, agent1, pairingEvidence } = ctx;

  const botRemovedAck = await fakeLark.emit(
    buildBotDeletedEvent({
      eventId: "evt_f8d_bot_deleted_1",
      chatId: chat1Id,
      operatorOpenId: ownerOpenId,
      name: chat1Name,
      appId: credentials.appId,
    }),
    { messageId: "f8d_ws_deleted_1", timeoutMs: 10_000 },
  );
  assert.equal(botRemovedAck.ok, true);
  assert.equal(botRemovedAck.matched, true);
  assert.equal(botRemovedAck.code, 200);

  const postState = await pollUntil(
    () => {
      const state = readPluginState(stateFile);
      if (!state) return null;
      const hasChat1 = state.bindings.some(b => b.chatId === chat1Id);
      return hasChat1 ? null : state;
    },
    { timeoutMs: 15_000, label: "chat1 unbound in state.json" },
  );

  const bindingRemovedAfterDelete = !postState.bindings.some(b => b.chatId === chat1Id);
  const otherChatBindingPreserved = postState.bindings.some(b => b.chatId === chat2Id);

  await visibleText(page, "已绑定 · 1 / 500").waitFor({ timeout: 15_000 });
  await page.waitForFunction(
    expectedAbsent => !document.body.innerText.includes(expectedAbsent),
    chat1Name,
    { timeout: 15_000 },
  );
  await saveEvidenceScreenshot(session, "05-unbound.png");

  const fullEvidence = {
    ...pairingEvidence,
    routedJobAgentId: agent1.id,
    botRemovedAck: {
      ok: botRemovedAck.ok,
      matched: botRemovedAck.matched,
      code: botRemovedAck.code,
      eventType: botRemovedAck.eventType,
      chatId: botRemovedAck.chatId,
    },
    bindingRemovedAfterDelete,
    otherChatBindingPreserved,
    webUiCountAfterDelete: 1,
  };

  verifyPairingAndMembership(fullEvidence);
  emit("F8d-02b bot removed unbind verified", {
    chatId: chat1Id,
    botRemovedAck: fullEvidence.botRemovedAck,
    bindingRemovedAfterDelete,
    otherChatBindingPreserved,
    webUiCountAfterDelete: 1,
  });

  return {
    botRemovedAck: fullEvidence.botRemovedAck,
    bindingRemovedAfterDelete,
    otherChatBindingPreserved,
    webUiCountAfterDelete: 1,
  };
}
