import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { buildGroupTextEvent } from "../fixtures.mjs";
import {
  cardUuidForJob,
  extractCardMarkdown,
  fetchAllCanonicalEntries,
  inspectTurnFromEntries,
  normalizeReplyText,
  pollUntil,
  readDaemonReceipt,
  readPluginState,
  statusCardUuidForJob,
} from "./common.mjs";

export function verifyTextRoundTrip(ev) {
  assert(ev && typeof ev === "object", "text round trip evidence missing");
  assert(typeof ev.chatId === "string" && ev.chatId.length > 0, "missing chatId");
  assert(typeof ev.agentId === "string" && ev.agentId.length > 0, "missing agentId");
  assert(typeof ev.inboundMessageId === "string" && ev.inboundMessageId.length > 0, "missing inboundMessageId");
  assert(typeof ev.uniqueToken === "string" && ev.uniqueToken.length > 0, "missing uniqueToken");

  assert.equal(ev.inboundAck?.ok, true, "inbound ACK not ok");
  assert.equal(ev.inboundAck?.matched, true, "inbound ACK not matched");
  assert.equal(ev.inboundAck?.code, 200, "inbound ACK expected 200");
  assert.equal(ev.inboundAck?.chatId, ev.chatId, "inbound ACK chatId mismatch");
  assert.equal(ev.inboundAck?.targetMessageId, ev.inboundMessageId, "inbound ACK messageId mismatch");

  assert.equal(ev.daemonUserMessages?.length, 1, "expected exactly 1 daemon user_message for inboundMessageId");
  assert(ev.daemonUserMessages[0].text.includes(ev.uniqueToken), "daemon user_message missing unique input token");
  assert(typeof ev.turnId === "string" && ev.turnId.length > 0, "missing daemon turnId");
  assert.equal(ev.turnCompleted, true, "daemon turn did not complete");
  assert(typeof ev.daemonReplyText === "string" && ev.daemonReplyText.trim().length > 0, "empty daemon reply text");

  assert.equal(ev.daemonReceipt?.present, true, "missing daemon completion receipt for inbound message");
  assert.equal(ev.daemonReceipt?.agentId, ev.agentId, "daemon receipt agentId mismatch");
  assert.equal(ev.daemonReceipt?.state, "completed", "daemon receipt state must be completed");

  assert.equal(ev.job?.id, ev.inboundMessageId, "job ID mismatch");
  assert.equal(ev.job?.chatId, ev.chatId, "job chatId mismatch");
  assert.equal(ev.job?.agentId, ev.agentId, "job agentId mismatch");
  assert.equal(ev.job?.dispatch, "sent", "expected dispatch=sent");
  assert.equal(ev.job?.replyState, "sent", "expected replyState=sent");

  assert.equal(ev.formalCards?.length, 1, "expected exactly 1 formal card for message");
  assert.equal(ev.formalCards[0].chatId, ev.chatId, "formal card chatId mismatch");
  assert.equal(ev.formalCards[0].cardId, null, "formal card must not be a CardKit streaming card");
  assert.equal(ev.formalCards[0].messageId, ev.job.replyMessageId, "formal card messageId mismatch");
  assert.equal(
    normalizeReplyText(ev.formalCards[0].markdown),
    normalizeReplyText(ev.daemonReplyText),
    "formal card content does not match full daemon reply text",
  );

  assert.equal(ev.replay?.ackOk, true, "replay ACK not ok");
  assert.equal(ev.replay?.ackCode, 200, "replay ACK expected 200");
  assert.equal(ev.replay?.duplicateMessageId, ev.inboundMessageId, "replay messageId mismatch");
  assert.equal(ev.replay?.userMessageCountAfterReplay, 1, "duplicate replay produced a second daemon turn");
  assert.equal(ev.replay?.jobCountAfterReplay, 1, "duplicate replay produced a second job");
  assert.equal(ev.replay?.formalCardCountAfterReplay, 1, "duplicate replay produced a second formal card");
  assert.equal(
    ev.replay?.messageCreateDeltaAfterReplay,
    0,
    "duplicate replay issued an extra POST /open-apis/im/v1/messages request",
  );
}

export function verifyStreamingStatusCard(ev) {
  assert(ev && typeof ev === "object", "streaming status card evidence missing");
  assert(typeof ev.inboundMessageId === "string" && ev.inboundMessageId.length > 0, "missing inboundMessageId");
  assert(typeof ev.chatId === "string" && ev.chatId.length > 0, "missing chatId");
  assert(typeof ev.formalMessageId === "string" && ev.formalMessageId.length > 0, "missing formalMessageId");
  assert(typeof ev.statusMessageId === "string" && ev.statusMessageId.length > 0, "missing statusMessageId");
  assert(typeof ev.statusCardId === "string" && ev.statusCardId.length > 0, "missing statusCardId");

  assert.notEqual(ev.statusMessageId, ev.formalMessageId, "status card and formal card must be separate messages");
  assert.equal(ev.formalCardId, null, "formal card must not share CardKit entity");

  const ops = [...(ev.ops ?? [])].sort((a, b) => a.seq - b.seq);
  assert(ops.length >= 4, "expected CardKit lifecycle operations on status card");

  const createOp = ops.find(op => op.op === "create");
  assert(createOp, "missing CardKit create op");
  assert(
    /<text_tag\b/i.test(createOp.cardMarkdown ?? "") ||
      /(?:Working|Thinking|Queued|处理中|思考中|排队中)/.test(createOp.cardMarkdown ?? ""),
    "initial status card missing observable active status tag",
  );

  const settingsOnIdx = ops.findIndex(op => op.op === "settings" && op.streamingMode === true);
  assert(settingsOnIdx >= 0, "missing CardKit streaming_mode=true settings op");

  const contentOps = ops
    .map((op, idx) => ({ op, idx }))
    .filter(({ op }) => op.op === "content" && op.elementId === "body" && typeof op.content === "string" && op.content.trim().length > 0);
  if (contentOps.length < 1) {
    throw new Error(
      "Streaming preview failed: fast turn produced zero CardKit content updates on body; increase streaming window (--model one-minute-stream) and rerun",
    );
  }

  let prevSeq = 0;
  for (const op of ops) {
    if (typeof op.sequence === "number") {
      assert(op.sequence > prevSeq, "CardKit sequence must strictly increase");
      prevSeq = op.sequence;
    }
  }

  let settingsOffIdx = -1;
  for (let i = ops.length - 1; i >= 0; i--) {
    if (ops[i].op === "settings" && ops[i].streamingMode === false) {
      settingsOffIdx = i;
      break;
    }
  }
  assert(settingsOffIdx > settingsOnIdx, "missing terminal CardKit streaming_mode=false after streaming_mode=true");
  const lastContentIdx = contentOps[contentOps.length - 1].idx;
  assert(settingsOffIdx > lastContentIdx, "streaming_mode=false must occur after all body content updates");

  const finalUpdateIdx = ops.findLastIndex(op => op.op === "update");
  assert(finalUpdateIdx > settingsOffIdx, "terminal status update must occur after streaming_mode=false");
  assert(
    /(?:Replied|已回复|Interrupted|已中断|Failed|出错了)/.test(ops[finalUpdateIdx].cardMarkdown ?? ""),
    "terminal status update missing final status label",
  );

  assert.equal(ev.jobCard?.messageId, ev.statusMessageId, "job.card.messageId mismatch");
  assert.equal(ev.jobCard?.cardId, ev.statusCardId, "job.card.cardId mismatch");
  assert.equal(ev.jobCard?.closed, true, "job.card.closed must be true in terminal state");
  assert.equal(ev.jobCard?.shownKind, "done", "job.card.shown.kind must be done");
}

export async function runMessagingAndStreamingScenario(session, ctx) {
  const { client, fakeLark, credentials, stateFile, emit } = session;
  const { agent1, chat1Id, ownerOpenId } = ctx;

  const uniqueToken = "F8D-MSG-" + randomBytes(6).toString("hex");
  const inboundMessageId = "om_in_f8d_turn_1";
  const inboundText = "Run a streaming F8d smoke check for " + uniqueToken;
  const formalUuid = cardUuidForJob(inboundMessageId, 0);
  const statusUuid = statusCardUuidForJob(inboundMessageId);

  const timelineEvents = [];
  const sub = client.subscribeAgentTimeline(agent1.id, msg => {
    if (msg.type === "agent_stream" && msg.payload.agentId === agent1.id) {
      timelineEvents.push(msg.payload.event);
    }
  });

  let inboundAck;
  const beforeTurnReqSeq = fakeLark.getRequests().at(-1)?.seq ?? 0;
  try {
    await sub.ready;
    inboundAck = await fakeLark.emit(
      buildGroupTextEvent({
        eventId: "evt_f8d_msg_1",
        messageId: inboundMessageId,
        chatId: chat1Id,
        senderOpenId: ownerOpenId,
        senderType: "user",
        text: inboundText,
        appId: credentials.appId,
      }),
      { messageId: "f8d_ws_msg_roundtrip_1", timeoutMs: 10_000 },
    );

    await pollUntil(
      () => {
        const state = readPluginState(stateFile);
        const job = state?.jobs?.find(j => j.id === inboundMessageId);
        return job?.dispatch === "sent" && job?.reply?.state === "sent" && job?.card?.closed === true ? job : null;
      },
      { timeoutMs: 45_000, intervalMs: 250, label: "job reply sent and status card closed" },
    );
  } finally {
    await sub.release();
  }

  const stateAfterTurn = readPluginState(stateFile);
  const job = stateAfterTurn.jobs.find(j => j.id === inboundMessageId);
  const { entries } = await fetchAllCanonicalEntries(client, agent1.id);
  const turnInfo = inspectTurnFromEntries(entries, inboundMessageId);
  const completedEvent = timelineEvents.find(
    ev => ev.type === "turn_completed" && (!turnInfo.userMatches[0]?.turnId || ev.turnId === turnInfo.userMatches[0].turnId),
  );
  const daemonReceipt = await pollUntil(
    () => {
      const receipt = readDaemonReceipt(session.home, agent1.id, inboundMessageId);
      return receipt.present && receipt.state === "completed" ? receipt : null;
    },
    { timeoutMs: 10_000, label: "daemon completion receipt for text turn" },
  );

  // Duplicate replay check with same messageId and a fresh eventId.
  const beforeReplayReqSeq = fakeLark.getRequests().at(-1)?.seq ?? 0;
  const replayAck = await fakeLark.emit(
    buildGroupTextEvent({
      eventId: "evt_f8d_msg_1_replay",
      messageId: inboundMessageId,
      chatId: chat1Id,
      senderOpenId: ownerOpenId,
      senderType: "user",
      text: inboundText,
      appId: credentials.appId,
    }),
    { messageId: "f8d_ws_msg_roundtrip_1_replay", timeoutMs: 10_000 },
  );
  await delay(2000);

  const stateAfterReplay = readPluginState(stateFile);
  const { entries: entriesAfterReplay } = await fetchAllCanonicalEntries(client, agent1.id);
  const turnInfoAfterReplay = inspectTurnFromEntries(entriesAfterReplay, inboundMessageId);
  const chatSnapshot = fakeLark.getByChatId(chat1Id);

  const formalMessages = chatSnapshot.messages.filter(m => m.uuid === formalUuid);
  const turnNonStatusCardsAfterReplay = chatSnapshot.messages.filter(m => m.seq > beforeTurnReqSeq && m.cardId === null);
  const messageCreateDeltaAfterReplay = fakeLark
    .getRequests()
    .filter(r => r.seq > beforeReplayReqSeq && r.routeKey === "POST /open-apis/im/v1/messages")
    .length;
  const statusMessages = chatSnapshot.messages.filter(m => m.uuid === statusUuid);
  assert.equal(statusMessages.length, 1, "expected 1 status card message for streaming turn");
  const statusMsg = statusMessages[0];
  const cardObs = statusMsg.cardId ? fakeLark.getByCardId(statusMsg.cardId) : { ops: [] };

  const roundTripEvidence = {
    chatId: chat1Id,
    agentId: agent1.id,
    inboundMessageId,
    uniqueToken,
    inboundAck: {
      ok: inboundAck.ok,
      matched: inboundAck.matched,
      code: inboundAck.code,
      chatId: inboundAck.chatId,
      targetMessageId: inboundAck.targetMessageId,
    },
    daemonUserMessages: turnInfo.userMatches,
    turnId: turnInfo.userMatches[0]?.turnId ?? null,
    turnCompleted: Boolean(completedEvent),
    daemonReplyText: turnInfo.replyText,
    daemonReceipt,
    job: {
      id: job.id,
      chatId: job.chatId,
      agentId: job.agentId,
      dispatch: job.dispatch,
      replyState: job.reply.state,
      replyMessageId: job.reply.messageId,
    },
    formalCards: formalMessages.map(m => ({
      messageId: m.messageId,
      chatId: m.chatId,
      cardId: m.cardId,
      uuid: m.uuid,
      markdown: extractCardMarkdown(m.card),
    })),
    replay: {
      ackOk: replayAck.ok,
      ackCode: replayAck.code,
      duplicateMessageId: inboundMessageId,
      userMessageCountAfterReplay: turnInfoAfterReplay.userMatches.length,
      jobCountAfterReplay: stateAfterReplay.jobs.filter(j => j.id === inboundMessageId).length,
      formalCardCountAfterReplay: turnNonStatusCardsAfterReplay.length,
      messageCreateDeltaAfterReplay,
    },
  };

  verifyTextRoundTrip(roundTripEvidence);
  emit("F8d-03 text round-trip and replay dedupe verified", {
    chatId: chat1Id,
    agentId: agent1.id,
    inboundMessageId,
    turnId: roundTripEvidence.turnId,
    formalMessageId: job.reply.messageId,
    userMessageCountAfterReplay: roundTripEvidence.replay.userMessageCountAfterReplay,
    formalCardCountAfterReplay: roundTripEvidence.replay.formalCardCountAfterReplay,
  });

  const normalizedOps = (cardObs.ops ?? []).map(op => ({
    op: op.op,
    seq: op.seq,
    sequence: op.sequence,
    elementId: op.elementId,
    streamingMode: op.streamingMode ?? null,
    content: op.content ?? null,
    body: op.body ?? null,
    cardMarkdown: op.card ? extractCardMarkdown(op.card) : null,
  }));

  const streamingEvidence = {
    inboundMessageId,
    chatId: chat1Id,
    formalMessageId: formalMessages[0].messageId,
    formalCardId: formalMessages[0].cardId,
    statusMessageId: statusMsg.messageId,
    statusCardId: statusMsg.cardId,
    ops: normalizedOps,
    jobCard: {
      messageId: job.card?.messageId ?? null,
      cardId: job.card?.cardId ?? null,
      closed: job.card?.closed ?? false,
      shownKind: job.card?.shown?.kind ?? null,
    },
  };

  verifyStreamingStatusCard(streamingEvidence);
  emit("F8d-04 streaming status card verified", {
    inboundMessageId,
    statusMessageId: streamingEvidence.statusMessageId,
    formalMessageId: streamingEvidence.formalMessageId,
    statusCardId: streamingEvidence.statusCardId,
    contentUpdateCount: normalizedOps.filter(o => o.op === "content" && o.elementId === "body").length,
    sequences: normalizedOps.map(o => o.sequence).filter(s => s !== null),
    closed: true,
    shownKind: "done",
  });

  return {
    roundTrip: { status: "pass", ...roundTripEvidence },
    streaming: {
      status: "pass",
      ...streamingEvidence,
      contentUpdateCount: normalizedOps.filter(o => o.op === "content" && o.elementId === "body").length,
    },
  };
}
