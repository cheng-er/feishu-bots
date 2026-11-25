import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { buildGroupTextEvent } from "../fixtures.mjs";
import {
  cardUuidForJob,
  extractCardMarkdown,
  fetchAllCanonicalEntries,
  inspectTurnFromEntries,
  pollUntil,
  readPluginState,
  saveEvidenceScreenshot,
  selectAgentInWebUi,
  visibleButton,
  visibleText,
} from "./common.mjs";

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function verifyGroupCreateFlow(ev) {
  assert(ev && typeof ev === "object", "group create evidence missing");
  assert(typeof ev.agent1Id === "string" && ev.agent1Id.length > 0, "missing agent1Id");
  assert(typeof ev.agent2Id === "string" && ev.agent2Id.length > 0, "missing agent2Id");
  assert.notEqual(ev.agent2Id, ev.agent1Id, "agent2Id must differ from agent1Id");
  assert(typeof ev.expectedName === "string" && ev.expectedName.length > 0, "missing expectedName");
  assert(typeof ev.expectedOpenId === "string" && ev.expectedOpenId.length > 0, "missing expectedOpenId");
  assert(typeof ev.chatId === "string" && ev.chatId.length > 0, "missing chatId");
  assert.match(ev.operationUuid ?? "", UUID_V4_RE, "operationUuid must be a valid UUIDv4");

  const cr = ev.createRequest;
  assert(cr && cr.authValid === true, "chat create request missing valid auth");
  assert.equal(cr.userIdType, "open_id", "chat create user_id_type must be open_id");
  assert.equal(cr.uuid, ev.operationUuid, "chat create uuid mismatch");
  assert.equal(cr.name, ev.expectedName, "chat create name mismatch");
  assert.deepEqual(cr.userIdList, [ev.expectedOpenId], "chat create user_id_list must contain single verified recipient");
  assert.equal(cr.chatMode, "group", "chat_mode must be group");
  assert.equal(cr.chatType, "private", "chat_type must be private");
  assert.equal(cr.groupMessageType, "chat", "group_message_type must be chat");
  assert.equal(cr.responseChatId, ev.chatId, "chat create response chatId mismatch");

  const ml = ev.memberLookupRequest;
  assert(ml && ml.authValid === true, "member lookup request missing valid auth");
  assert.equal(ml.chatId, ev.chatId, "member lookup chatId mismatch");
  assert.equal(ml.memberIdType, "open_id", "member_id_type must be open_id");
  assert(cr.seq < ml.seq, "create chat must execute strictly before member lookup");

  assert.equal(ev.operationRecord?.id, ev.operationUuid, "operation id mismatch");
  assert.equal(ev.operationRecord?.uuid, ev.operationUuid, "operation uuid mismatch");
  assert.equal(ev.operationRecord?.agentId, ev.agent2Id, "operation agentId mismatch");
  assert.equal(ev.operationRecord?.openId, ev.expectedOpenId, "operation openId mismatch");
  assert.equal(ev.operationRecord?.name, ev.expectedName, "operation name mismatch");
  assert.equal(ev.operationRecord?.chatId, ev.chatId, "operation chatId mismatch");
  assert.equal(ev.operationRecord?.state, "bound", "operation state must be bound");
  assert.equal(ev.operationRecord?.code, null, "operation code must be null when bound");

  assert.equal(ev.binding?.chatId, ev.chatId, "binding chatId mismatch");
  assert.equal(ev.binding?.agentId, ev.agent2Id, "binding agentId mismatch");
  assert.equal(ev.binding?.ownerOpenId, ev.expectedOpenId, "binding ownerOpenId mismatch");
  assert.equal(ev.webUiBoundVisible, true, "F6 bound feedback not visible in WebUI");
  assert.equal(ev.webUiBindingCount, 2, "expected WebUI binding count 2");

  const rt = ev.roundTrip;
  assert(rt && rt.chatId === ev.chatId, "roundTrip chatId mismatch");
  assert.equal(rt.ackOk, true, "second chat message ACK not ok");
  assert.equal(rt.ackCode, 200, "second chat message ACK expected 200");
  assert.equal(rt.agent2HasUserMessage, true, "agent 2 timeline missing message from new group");
  assert.equal(rt.agent1HasUserMessage, false, "agent 1 timeline must not receive cross-routed message from new group");
  assert.equal(rt.jobAgentId, ev.agent2Id, "job must route to agent 2");
  assert(typeof rt.formalCardMessageId === "string" && rt.formalCardMessageId.length > 0, "missing formal card for agent 2");
  assert.equal(rt.formalCardTextMatchesJob, true, "formal card text does not match agent 2 job reply");
}

export async function runGroupCreateScenario(session, ctx) {
  const { page, client, fakeLark, credentials, stateFile, emit } = session;
  const { agent1, agent2, ownerOpenId } = ctx;

  await visibleText(page, "运行中").waitFor({ timeout: 15_000 });
  await page.getByText(/已验证接收人/).filter({ visible: true }).first().waitFor({ timeout: 15_000 });

  await selectAgentInWebUi(page, {
    targetLabel: agent2.title,
    otherLabels: [agent1.title],
  });

  const expectedName = (agent2.title?.trim() || "Paseo agent").slice(0, 60).trimEnd();
  const requestsBefore = fakeLark.getRequests();
  const beforeSeq = requestsBefore.length ? requestsBefore[requestsBefore.length - 1].seq : 0;

  const createBtn = visibleButton(page, "创建飞书群");
  await createBtn.waitFor({ timeout: 10_000 });
  await createBtn.click();

  const createReq = await fakeLark.waitForRequest(
    req => req.seq > beforeSeq && req.routeKey === "POST /open-apis/im/v1/chats" && req.responseStatus === 200,
    20_000,
  );
  const chat2Id = createReq.responseSummary?.data?.chat_id;
  assert(typeof chat2Id === "string" && chat2Id.length > 0, "create chat response missing chat_id");

  const memberReq = await fakeLark.waitForRequest(
    req => req.seq > createReq.seq && req.routeKey === "GET /open-apis/im/v1/chats/:chat_id/members" && req.responseStatus === 200,
    20_000,
  );

  const boundSnapshot = await pollUntil(
    () => {
      const state = readPluginState(stateFile);
      const op = state?.groupCreations?.find(item => item.id === createReq.query?.uuid);
      const binding = state?.bindings?.find(b => b.chatId === chat2Id && b.agentId === agent2.id);
      return op?.state === "bound" && binding ? { op, binding } : null;
    },
    { timeoutMs: 20_000, label: "F6 group creation bound in state.json" },
  );

  await visibleText(page, "已绑定 · 2 / 500").waitFor({ timeout: 15_000 });
  await visibleText(page, expectedName).waitFor({ timeout: 15_000 });
  await saveEvidenceScreenshot(session, "04-f6-created.png");

  // Send a text message into the newly created group and verify it routes to agent2.
  const uniqueToken = "F8D-G2-" + randomBytes(6).toString("hex");
  const inboundMessageId = "om_in_f8d_group2_1";
  const inboundText = "Hello second agent " + uniqueToken;
  const formalUuid = cardUuidForJob(inboundMessageId, 0);

  const inboundAck = await fakeLark.emit(
    buildGroupTextEvent({
      eventId: "evt_f8d_g2_msg_1",
      messageId: inboundMessageId,
      chatId: chat2Id,
      senderOpenId: ownerOpenId,
      senderType: "user",
      text: inboundText,
      appId: credentials.appId,
    }),
    { messageId: "f8d_ws_g2_msg_1", timeoutMs: 10_000 },
  );

  const job2 = await pollUntil(
    () => {
      const state = readPluginState(stateFile);
      const j = state?.jobs?.find(item => item.id === inboundMessageId);
      return j?.reply?.state === "sent" ? j : null;
    },
    { timeoutMs: 45_000, label: "agent2 job reply sent in new group" },
  );

  const [{ entries: agent2Entries }, { entries: agent1Entries }] = await Promise.all([
    fetchAllCanonicalEntries(client, agent2.id),
    fetchAllCanonicalEntries(client, agent1.id),
  ]);
  const agent2Turn = inspectTurnFromEntries(agent2Entries, inboundMessageId);
  const agent1HasToken = agent1Entries.some(e => e.item?.type === "user_message" && (e.item.text ?? "").includes(uniqueToken));

  const chat2Obs = fakeLark.getByChatId(chat2Id);
  const formalCard = chat2Obs.messages.find(m => m.uuid === formalUuid && m.messageId === job2.reply.messageId);
  assert(formalCard, "missing formal reply card in new group " + chat2Id);
  const formalCardMarkdown = extractCardMarkdown(formalCard.card);
  const formalCardTextMatchesJob =
    formalCardMarkdown.trim() === job2.reply.text.trim() ||
    formalCardMarkdown.includes(job2.reply.text.trim().slice(0, 120));

  const evidence = {
    agent1Id: agent1.id,
    agent2Id: agent2.id,
    expectedName,
    expectedOpenId: ownerOpenId,
    chatId: chat2Id,
    operationUuid: createReq.query?.uuid ?? null,
    createRequest: {
      seq: createReq.seq,
      authValid: createReq.auth?.valid === true,
      userIdType: createReq.query?.user_id_type ?? null,
      uuid: createReq.query?.uuid ?? null,
      name: createReq.body?.name ?? null,
      userIdList: createReq.body?.user_id_list ?? null,
      chatMode: createReq.body?.chat_mode ?? null,
      chatType: createReq.body?.chat_type ?? null,
      groupMessageType: createReq.body?.group_message_type ?? null,
      responseChatId: chat2Id,
    },
    memberLookupRequest: {
      seq: memberReq.seq,
      authValid: memberReq.auth?.valid === true,
      chatId: chat2Id,
      memberIdType: memberReq.query?.member_id_type ?? null,
    },
    operationRecord: boundSnapshot.op,
    binding: boundSnapshot.binding,
    webUiBoundVisible: await page.getByText(/飞书群已创建并绑定|已绑定 · 2 \/ 500/).first().isVisible(),
    webUiBindingCount: 2,
    roundTrip: {
      chatId: chat2Id,
      inboundMessageId,
      uniqueToken,
      ackOk: inboundAck.ok,
      ackCode: inboundAck.code,
      agent2HasUserMessage:
        agent2Turn.userMatches.length === 1 && agent2Turn.userMatches[0].text.includes(uniqueToken),
      agent1HasUserMessage: agent1HasToken,
      jobAgentId: job2.agentId,
      formalCardMessageId: formalCard.messageId,
      formalCardTextMatchesJob,
    },
  };

  verifyGroupCreateFlow(evidence);
  emit("F8d-06 group creation and routing to second agent verified", {
    agent2Id: agent2.id,
    chat2Id,
    operationUuid: evidence.operationUuid,
    createSeq: createReq.seq,
    memberLookupSeq: memberReq.seq,
    formalCardMessageId: formalCard.messageId,
  });

  return {
    chat2Id,
    chat2Name: expectedName,
    evidence: { status: "pass", ...evidence },
  };
}
