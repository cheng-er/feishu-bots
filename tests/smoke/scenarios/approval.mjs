import assert from "node:assert/strict";
import { buildCardActionEvent, buildGroupTextEvent } from "../fixtures.mjs";
import {
  cardUuidForJob,
  extractCallbackButtons,
  extractCardMarkdown,
  normalizeReplyText,
  pollUntil,
  readDaemonReceipt,
  readPluginState,
} from "./common.mjs";

const EMPTY_TEXT_FALLBACKS = new Set(["(No text reply)", "（没有文字回复）"]);

export function extractApprovalButtonValue(card, choiceId = "act:implement") {
  const buttons = extractCallbackButtons(card);
  const match = buttons.find(btn => btn.value && typeof btn.value === "object" && btn.value.c === choiceId);
  assert(match, "approval card missing callback button for choice " + choiceId);
  const value = match.value;
  assert.equal(value.fb, 1, "approval button value missing fb=1");
  assert(typeof value.a === "string" && value.a.startsWith("ap_"), "approval button value invalid approval id");
  assert(typeof value.n === "string" && /^[0-9a-f]{32}$/.test(value.n), "approval button value invalid nonce");
  assert.equal(value.c, choiceId, "approval button choice id mismatch");
  return structuredClone(value);
}

export function verifyApprovalFlow(ev) {
  assert(ev && typeof ev === "object", "approval evidence missing");
  assert(typeof ev.chatId === "string" && ev.chatId.length > 0, "missing chatId");
  assert(typeof ev.agentId === "string" && ev.agentId.length > 0, "missing agentId");
  assert(typeof ev.inboundMessageId === "string" && ev.inboundMessageId.length > 0, "missing inboundMessageId");
  assert(typeof ev.requestId === "string" && ev.requestId.length > 0, "missing requestId");
  assert(typeof ev.approvalMessageId === "string" && ev.approvalMessageId.length > 0, "missing approvalMessageId");

  assert(ev.pendingBefore?.count >= 1, "expected pending permission in daemon before callback");
  assert.equal(ev.pendingBefore?.requestId, ev.requestId, "pending requestId mismatch");
  assert.equal(ev.pendingBefore?.kind, "plan", "expected mock plan permission request");
  assert.equal(ev.operatorOpenId, ev.ownerOpenId, "card callback operator must match chat owner");
  assert.equal(ev.buttonValue?.fb, 1, "button value missing fb=1");
  assert.equal(ev.buttonValue?.c, "act:implement", "button value choice mismatch");

  assert.equal(ev.actionAck?.ok, true, "card action ACK not ok");
  assert.equal(ev.actionAck?.matched, true, "card action ACK not matched");
  assert.equal(ev.actionAck?.code, 200, "card action ACK expected 200");

  assert.equal(ev.pendingAfterCount, 0, "daemon pendingPermissions must clear after callback");
  assert.equal(ev.agentStatusAfter, "idle", "agent should return to idle after approval turn completes");
  assert.equal(ev.persistedApproval?.state, "answered", "persisted approval must transition to answered");
  assert.equal(ev.persistedApproval?.chosen, "act:implement", "persisted approval chosen mismatch");
  assert.equal(ev.persistedApproval?.requestId, ev.requestId, "persisted approval requestId mismatch");

  assert(Array.isArray(ev.patches) && ev.patches.length >= 1, "expected at least 1 terminal PATCH on approval card");
  const finalPatch = ev.patches[ev.patches.length - 1];
  assert.equal(finalPatch.callbackButtonCount, 0, "settled approval card patch must disable/remove callback buttons");
  assert(
    /(?:Chose:\s*Implement|已选：Implement|Allowed|已允许)/.test(finalPatch.cardMarkdown ?? ""),
    "settled approval card patch missing chosen label",
  );

  assert.equal(ev.turnCompleted, true, "approval turn did not complete");
  assert.equal(ev.daemonReceipt?.present, true, "missing daemon completion receipt for approval turn");
  assert.equal(ev.daemonReceipt?.agentId, ev.agentId, "approval daemon receipt agentId mismatch");
  assert.equal(ev.daemonReceipt?.state, "completed", "approval daemon receipt state must be completed");
  assert.equal(ev.formalReply?.chatId, ev.chatId, "formal reply chatId mismatch");
  assert.equal(ev.formalReply?.cardId, null, "formal reply must not be streaming entity");
  assert.equal(ev.formalReply?.jobReplyState, "sent", "formal reply job state must be sent");
  assert.notEqual(ev.formalReply?.messageId, ev.approvalMessageId, "formal reply must be separate from approval card");
  assert(
    typeof ev.formalReply?.jobReplyText === "string" && ev.formalReply.jobReplyText.trim().length > 0,
    "missing formalReply jobReplyText",
  );
  assert(
    typeof ev.formalReply?.cardMarkdown === "string" && ev.formalReply.cardMarkdown.trim().length > 0,
    "missing formalReply cardMarkdown",
  );
  assert.equal(
    normalizeReplyText(ev.formalReply.cardMarkdown),
    normalizeReplyText(ev.formalReply.jobReplyText),
    "formal reply card text does not match job.reply.text",
  );
  assert.equal(
    ev.formalReply.isEmptyTextFallback,
    EMPTY_TEXT_FALLBACKS.has(normalizeReplyText(ev.formalReply.jobReplyText)),
    "isEmptyTextFallback flag mismatch",
  );
  assert.equal(ev.formalReply?.textMatched, true, "formal reply card text does not match job.reply.text");
}

export async function runApprovalScenario(session, ctx) {
  const { client, fakeLark, credentials, stateFile, emit } = session;
  const { agent1, chat1Id, ownerOpenId } = ctx;

  const inboundMessageId = "om_in_f8d_approval_1";
  const promptText = "Please emit a synthetic plan approval for F8d smoke";
  const formalUuid = cardUuidForJob(inboundMessageId, 0);

  const timelineEvents = [];
  const sub = client.subscribeAgentTimeline(agent1.id, msg => {
    if (msg.type === "agent_stream" && msg.payload.agentId === agent1.id) {
      timelineEvents.push(msg.payload.event);
    }
  });

  try {
    await sub.ready;
    const inboundAck = await fakeLark.emit(
      buildGroupTextEvent({
        eventId: "evt_f8d_ap_msg_1",
        messageId: inboundMessageId,
        chatId: chat1Id,
        senderOpenId: ownerOpenId,
        senderType: "user",
        text: promptText,
        appId: credentials.appId,
      }),
      { messageId: "f8d_ws_ap_msg_1", timeoutMs: 10_000 },
    );
    assert.equal(inboundAck.ok, true);
    assert.equal(inboundAck.code, 200);

    // Wait for real daemon pendingPermissions.
    const pendingReq = await pollUntil(
      async () => {
        const res = await client.fetchAgent({ agentId: agent1.id, timeout: 5000 });
        const list = res?.agent?.pendingPermissions ?? [];
        return list.length === 1 ? list[0] : null;
      },
      { timeoutMs: 25_000, label: "daemon pendingPermissions for plan approval" },
    );

    // Wait for approval record + outbound interactive card.
    const approvalRecord = await pollUntil(
      () => {
        const state = readPluginState(stateFile);
        return state?.approvals?.find(a => a.requestId === pendingReq.id && a.messageId !== null);
      },
      { timeoutMs: 20_000, label: "approval card persisted with messageId" },
    );

    const msgView = fakeLark.getByMessageId(approvalRecord.messageId);
    assert(msgView.message, "fake Feishu missing approval card message " + approvalRecord.messageId);
    const buttonValue = extractApprovalButtonValue(msgView.message.card, "act:implement");
    assert.equal(buttonValue.a, approvalRecord.id, "extracted button approval id mismatch");

    // Simulate WS card.action.trigger using the original card button value and owner openId.
    const actionAck = await fakeLark.emit(
      buildCardActionEvent({
        eventId: "evt_f8d_card_action_1",
        operatorOpenId: ownerOpenId,
        chatId: chat1Id,
        messageId: approvalRecord.messageId,
        value: buttonValue,
        tag: "button",
        appId: credentials.appId,
      }),
      { messageId: "f8d_ws_card_action_1", timeoutMs: 10_000 },
    );
    assert.equal(actionAck.ok, true);
    assert.equal(actionAck.matched, true);
    assert.equal(actionAck.code, 200);

    // Verify real daemon pendingPermissions cleared and agent returns idle.
    const agentAfter = await pollUntil(
      async () => {
        const res = await client.fetchAgent({ agentId: agent1.id, timeout: 5000 });
        const ag = res?.agent;
        return ag && (ag.pendingPermissions?.length ?? 0) === 0 && ag.status === "idle" ? ag : null;
      },
      { timeoutMs: 20_000, label: "daemon pendingPermissions cleared and agent idle" },
    );

    // Wait for approval PATCH settlement and formal reply job completion.
    const finalState = await pollUntil(
      () => {
        const state = readPluginState(stateFile);
        const ap = state?.approvals?.find(a => a.id === approvalRecord.id);
        const job = state?.jobs?.find(j => j.id === inboundMessageId);
        return ap?.state === "answered" && job?.reply?.state === "sent" ? { ap, job } : null;
      },
      { timeoutMs: 25_000, label: "approval answered and formal reply sent" },
    );

    const patches = await pollUntil(
      () => {
        const list = fakeLark.getByMessageId(approvalRecord.messageId).patches;
        const settled = list.filter(p => extractCallbackButtons(p.card).length === 0);
        return settled.length >= 1 ? list : null;
      },
      { timeoutMs: 15_000, label: "settled approval card PATCH" },
    );

    const chatObs = fakeLark.getByChatId(chat1Id);
    const formalMsg = chatObs.messages.find(m => m.uuid === formalUuid && m.messageId === finalState.job.reply.messageId);
    assert(formalMsg, "missing formal reply card after approval continuation");
    const formalMarkdown = extractCardMarkdown(formalMsg.card);
    const textMatched = normalizeReplyText(formalMarkdown) === normalizeReplyText(finalState.job.reply.text);
    const isEmptyTextFallback = EMPTY_TEXT_FALLBACKS.has(normalizeReplyText(finalState.job.reply.text));
    const daemonReceipt = await pollUntil(
      () => {
        const receipt = readDaemonReceipt(session.home, agent1.id, inboundMessageId);
        return receipt.present && receipt.state === "completed" ? receipt : null;
      },
      { timeoutMs: 10_000, label: "daemon completion receipt for approval turn" },
    );

    const expectedTurnId = /^mock-plan-(.+)$/.exec(pendingReq.id)?.[1] ?? null;
    const completed = timelineEvents.some(
      ev => ev.type === "turn_completed" && (!expectedTurnId || ev.turnId === expectedTurnId),
    );

    const evidence = {
      chatId: chat1Id,
      agentId: agent1.id,
      inboundMessageId,
      requestId: pendingReq.id,
      approvalMessageId: approvalRecord.messageId,
      ownerOpenId,
      operatorOpenId: ownerOpenId,
      pendingBefore: {
        count: 1,
        requestId: pendingReq.id,
        kind: pendingReq.kind,
      },
      buttonValue,
      actionAck: {
        ok: actionAck.ok,
        matched: actionAck.matched,
        code: actionAck.code,
        data: actionAck.data,
      },
      pendingAfterCount: agentAfter.pendingPermissions.length,
      agentStatusAfter: agentAfter.status,
      persistedApproval: {
        id: finalState.ap.id,
        state: finalState.ap.state,
        chosen: finalState.ap.chosen,
        requestId: finalState.ap.requestId,
      },
      patches: patches.map(p => ({
        messageId: p.messageId,
        seq: p.seq,
        cardMarkdown: extractCardMarkdown(p.card),
        callbackButtonCount: extractCallbackButtons(p.card).length,
      })),
      turnCompleted: completed,
      daemonReceipt,
      formalReply: {
        messageId: formalMsg.messageId,
        chatId: formalMsg.chatId,
        cardId: formalMsg.cardId,
        jobReplyState: finalState.job.reply.state,
        jobReplyText: finalState.job.reply.text,
        cardMarkdown: formalMarkdown,
        isEmptyTextFallback,
        textMatched,
      },
    };

    verifyApprovalFlow(evidence);
    emit("F8d-05 approval card callback and turn continuation verified", {
      requestId: pendingReq.id,
      approvalMessageId: approvalRecord.messageId,
      actionAckCode: actionAck.code,
      pendingAfterCount: 0,
      persistedApprovalState: finalState.ap.state,
      formalReplyMessageId: formalMsg.messageId,
    });

    return { status: "pass", ...evidence };
  } finally {
    await sub.release();
  }
}
