import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ARGUMENT_NAMES = {
  "--cli": "cli",
  "--run-root": "root",
  "--source": "source",
  "--commit": "commit",
  "--npm-cache": "npmCache",
  "--port": "port",
  "--lark-port": "larkPort",
  "--playwright": "playwright",
  "--browser": "browser",
  "--model": "model",
};

const REQUIRED_KEYS = ["cli", "root", "source", "commit", "npmCache", "port", "larkPort", "playwright", "browser"];

export function parseSmokeArgs(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const key = arg === "--inject-failure" ? "injectFailure" : ARGUMENT_NAMES[arg];
    assert(key && !Object.hasOwn(options, key), "unknown or duplicate option: " + arg);
    if (key === "injectFailure") {
      options[key] = true;
    } else {
      assert(args[i + 1] && !args[i + 1].startsWith("--"), "missing value: " + arg);
      options[key] = args[++i];
    }
  }
  for (const [arg, key] of Object.entries(ARGUMENT_NAMES)) {
    if (REQUIRED_KEYS.includes(key)) assert(options[key], "missing option: " + arg);
  }
  for (const key of ["port", "larkPort"]) {
    assert.match(options[key], /^[0-9]+$/, key + " must be a decimal integer");
    options[key] = Number(options[key]);
    assert(options[key] > 1023 && options[key] < 65536, "invalid dedicated TCP port: " + key);
    assert.notEqual(options[key], 16868, "reserved port 16868");
  }
  assert.notEqual(options.port, options.larkPort, "daemon and lark ports must differ");
  options.model = options.model ?? "ten-second-stream";
  options.mode = "development";
  return options;
}

async function loadOptionalModule(specifier) {
  try {
    return await import(specifier);
  } catch {
    return {};
  }
}

async function selfTest() {
  const harness = await loadOptionalModule("./harness.mjs");
  const common = await loadOptionalModule("./scenarios/common.mjs");
  const setup = await loadOptionalModule("./scenarios/setup.mjs");
  const pairing = await loadOptionalModule("./scenarios/pairing.mjs");
  const messaging = await loadOptionalModule("./scenarios/messaging.mjs");
  const approval = await loadOptionalModule("./scenarios/approval.mjs");
  const groupCreate = await loadOptionalModule("./scenarios/group-create.mjs");

  const baseArgs = [
    "--cli", "C:\\Program Files\\Paseo\\resources\\bin\\paseo.cmd",
    "--run-root", "D:\\CCSwitch\\_iso\\f8-d-selftest",
    "--source", "D:\\CCSwitch\\_iso\\f8-d-selftest\\src\\feishu-bots",
    "--commit", "0".repeat(40),
    "--npm-cache", "C:\\Program Files\\nodejs\\node_cache",
    "--playwright", "D:\\CCSwitch\\_iso\\ui-probe\\node_modules\\playwright-core",
    "--browser", "C:\\Profiles\\F8\\chrome-headless-shell.exe",
    "--port", "16891",
    "--lark-port", "16892",
  ];

  const tests = [
    [
      "F8d-S-01 parseSmokeArgs validates required options, ports, and duplicates",
      () => {
        const parsed = parseSmokeArgs(baseArgs);
        assert.equal(parsed.port, 16891);
        assert.equal(parsed.larkPort, 16892);
        assert.equal(parsed.model, "ten-second-stream");
        assert.equal(parsed.mode, "development");
        assert.equal(parsed.injectFailure, undefined);

        const withModelAndInject = parseSmokeArgs([...baseArgs, "--model", "one-minute-stream", "--inject-failure"]);
        assert.equal(withModelAndInject.model, "one-minute-stream");
        assert.equal(withModelAndInject.injectFailure, true);

        assert.throws(() => parseSmokeArgs(baseArgs.slice(2)), /missing option: --cli/);
        assert.throws(() => parseSmokeArgs([...baseArgs.slice(0, -1), "16868"]), /reserved port 16868/);
        assert.throws(() => parseSmokeArgs([...baseArgs.slice(0, -1), "16891"]), /ports must differ/);
        assert.throws(() => parseSmokeArgs([...baseArgs, "--port", "16893"]), /unknown or duplicate/);
      },
    ],
    [
      "F8d-S-02 verifySetupEvidence enforces clean start, test->save->WS ordering, and running state",
      () => {
        assert.equal(typeof setup.verifySetupEvidence, "function", "missing verifySetupEvidence");
        const valid = {
          preState: {
            credentialFilePresent: false,
            stateFilePresent: false,
            bindingCount: 0,
            jobCount: 0,
            pairingCount: 0,
            approvalCount: 0,
            wsOpenCountBeforeSave: 0,
            requestsBeforeTest: 0,
          },
          unconfiguredUi: {
            statusText: "未配置",
            bindingsText: "已绑定 · 0 / 500",
            emptyHintVisible: true,
          },
          testStep: {
            tokenSeq: 1,
            botInfoSeq: 2,
            botInfoAuthValid: true,
            credentialFilePresentAfterTest: false,
            wsOpenCountAfterTest: 0,
            uiNotice: "已验证机器人「F8 Synthetic Bot」的凭据。",
          },
          saveStep: {
            tokenSeq: 3,
            botInfoSeq: 4,
            botInfoAuthValid: true,
            wsEndpointSeq: 7,
            wsOpenCount: 1,
            pingCount: 1,
            activeConnections: 1,
            webUiStatus: "运行中",
            credentialFilePresent: true,
          },
          postSaveState: {
            bindingCount: 0,
            jobCount: 0,
          },
        };
        setup.verifySetupEvidence(valid);

        const preSeeded = structuredClone(valid);
        preSeeded.preState.bindingCount = 1;
        assert.throws(() => setup.verifySetupEvidence(preSeeded), /preset|clean|binding/i);

        const earlyWs = structuredClone(valid);
        earlyWs.testStep.wsOpenCountAfterTest = 1;
        assert.throws(() => setup.verifySetupEvidence(earlyWs), /ws/i);

        const badOrder = structuredClone(valid);
        badOrder.saveStep.wsEndpointSeq = 3;
        assert.throws(() => setup.verifySetupEvidence(badOrder), /order|seq/i);
      },
    ],
    [
      "F8d-S-03 verifyPairingAndMembership checks bot added ACK, 3-way agent match, and bot removed unbind",
      () => {
        assert.equal(typeof pairing.verifyPairingAndMembership, "function", "missing verifyPairingAndMembership");
        const valid = {
          agentId: "agent-1",
          chatId: "oc_f8_pair_1",
          ownerOpenId: "ou_owner_f8_1",
          pairCodeGenerated: true,
          pairCodeFormatValid: true,
          botAddedAck: { ok: true, matched: true, code: 200, eventType: "im.chat.member.bot.added_v1", chatId: "oc_f8_pair_1" },
          pairConsumeAck: { ok: true, matched: true, code: 200, eventType: "im.message.receive_v1", chatId: "oc_f8_pair_1" },
          outboundPairNotice: {
            chatId: "oc_f8_pair_1",
            messageId: "om_f8_1",
            cardMarkdown: "Connected. Your messages in this chat will go to the Paseo agent.",
          },
          persistedBinding: { chatId: "oc_f8_pair_1", agentId: "agent-1", ownerOpenId: "ou_owner_f8_1" },
          webUiBindingVisible: true,
          webUiBindingCountAfterPair: 1,
          chatLookupObserved: true,
          routedJobAgentId: "agent-1",
          botRemovedAck: { ok: true, matched: true, code: 200, eventType: "im.chat.member.bot.deleted_v1", chatId: "oc_f8_pair_1" },
          bindingRemovedAfterDelete: true,
          otherChatBindingPreserved: true,
          webUiCountAfterDelete: 1,
        };
        pairing.verifyPairingAndMembership(valid);

        const mismatch = structuredClone(valid);
        mismatch.routedJobAgentId = "agent-other";
        assert.throws(() => pairing.verifyPairingAndMembership(mismatch), /agent/i);

        const stillBound = structuredClone(valid);
        stillBound.bindingRemovedAfterDelete = false;
        assert.throws(() => pairing.verifyPairingAndMembership(stillBound), /unbind|removed/i);
      },
    ],
    [
      "F8d-S-04 verifyTextRoundTrip validates receipt/turn/card match and idempotent replay",
      () => {
        assert.equal(typeof messaging.verifyTextRoundTrip, "function", "missing verifyTextRoundTrip");
        const valid = {
          chatId: "oc_f8_pair_1",
          agentId: "agent-1",
          inboundMessageId: "om_in_f8d_1",
          uniqueToken: "F8D-MSG-abc123",
          inboundAck: { ok: true, matched: true, code: 200, chatId: "oc_f8_pair_1", targetMessageId: "om_in_f8d_1" },
          daemonUserMessages: [{ turnId: "turn-1", text: "Smoke streaming turn F8D-MSG-abc123" }],
          turnId: "turn-1",
          turnCompleted: true,
          daemonReplyText: "Hello _(end of synthetic stream)_",
          job: {
            id: "om_in_f8d_1",
            chatId: "oc_f8_pair_1",
            agentId: "agent-1",
            dispatch: "sent",
            replyState: "sent",
            replyMessageId: "om_f8_reply_1",
          },
          formalCards: [
            {
              messageId: "om_f8_reply_1",
              chatId: "oc_f8_pair_1",
              cardId: null,
              markdown: "Hello _(end of synthetic stream)_",
            },
          ],
          replay: {
            ackOk: true,
            ackCode: 200,
            duplicateMessageId: "om_in_f8d_1",
            userMessageCountAfterReplay: 1,
            jobCountAfterReplay: 1,
            formalCardCountAfterReplay: 1,
          },
        };
        messaging.verifyTextRoundTrip(valid);

        const duplicated = structuredClone(valid);
        duplicated.replay.userMessageCountAfterReplay = 2;
        assert.throws(() => messaging.verifyTextRoundTrip(duplicated), /replay|duplicate|1/i);
      },
    ],
    [
      "F8d-S-05 verifyStreamingStatusCard fails fast turns without CardKit preview content",
      () => {
        assert.equal(typeof messaging.verifyStreamingStatusCard, "function", "missing verifyStreamingStatusCard");
        const valid = {
          inboundMessageId: "om_in_f8d_1",
          chatId: "oc_f8_pair_1",
          formalMessageId: "om_f8_reply_1",
          statusMessageId: "om_f8_status_1",
          formalCardId: null,
          statusCardId: "card_f8_1",
          ops: [
            { op: "create", seq: 10, sequence: null, cardMarkdown: "<text_tag color='blue'>Working</text_tag> Thinking" },
            { op: "put", seq: 12, sequence: 100, body: "First chunk" },
            { op: "settings", seq: 13, sequence: 110, streamingMode: true },
            { op: "content", seq: 14, sequence: 120, elementId: "body", content: "First chunk more" },
            { op: "settings", seq: 15, sequence: 130, streamingMode: false },
            { op: "update", seq: 16, sequence: 140, cardMarkdown: "**Replied** 12:00" },
          ],
          jobCard: { messageId: "om_f8_status_1", cardId: "card_f8_1", closed: true, shownKind: "done" },
        };
        messaging.verifyStreamingStatusCard(valid);

        const fastTurn = structuredClone(valid);
        fastTurn.ops = fastTurn.ops.filter(op => op.op !== "content");
        assert.throws(() => messaging.verifyStreamingStatusCard(fastTurn), /preview|content|streaming window/i);

        const sameCard = structuredClone(valid);
        sameCard.statusMessageId = sameCard.formalMessageId;
        assert.throws(() => messaging.verifyStreamingStatusCard(sameCard), /separate|differ/i);
      },
    ],
    [
      "F8d-S-06 extractApprovalButtonValue and verifyApprovalFlow validate original button callback and completion",
      () => {
        assert.equal(typeof approval.extractApprovalButtonValue, "function", "missing extractApprovalButtonValue");
        assert.equal(typeof approval.verifyApprovalFlow, "function", "missing verifyApprovalFlow");
        const nonce = "0123456789abcdef0123456789abcdef";
        const sampleApprovalCard = {
          schema: "2.0",
          body: {
            elements: [
              { tag: "markdown", content: "**Plan**" },
              {
                tag: "column_set",
                columns: [
                  {
                    tag: "column",
                    elements: [
                      {
                        tag: "button",
                        text: { tag: "plain_text", content: "Implement" },
                        behaviors: [{ type: "callback", value: { fb: 1, a: "ap_test123", n: nonce, c: "act:implement" } }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
        const extracted = approval.extractApprovalButtonValue(sampleApprovalCard, "act:implement");
        assert.deepEqual(extracted, { fb: 1, a: "ap_test123", n: nonce, c: "act:implement" });

        const valid = {
          chatId: "oc_f8_pair_1",
          agentId: "agent-1",
          inboundMessageId: "om_in_f8d_ap_1",
          requestId: "mock-plan-turn-2",
          approvalMessageId: "om_f8_ap_1",
          ownerOpenId: "ou_owner_f8_1",
          operatorOpenId: "ou_owner_f8_1",
          pendingBefore: { count: 1, requestId: "mock-plan-turn-2", kind: "plan" },
          buttonValue: extracted,
          actionAck: { ok: true, matched: true, code: 200 },
          pendingAfterCount: 0,
          agentStatusAfter: "idle",
          persistedApproval: { state: "answered", chosen: "act:implement", requestId: "mock-plan-turn-2" },
          patches: [
            {
              messageId: "om_f8_ap_1",
              cardMarkdown: "**Plan**\nChose: Implement",
              callbackButtonCount: 0,
            },
          ],
          turnCompleted: true,
          formalReply: {
            messageId: "om_f8_ap_reply_1",
            chatId: "oc_f8_pair_1",
            cardId: null,
            jobReplyState: "sent",
            textMatched: true,
          },
        };
        approval.verifyApprovalFlow(valid);

        const badButton = structuredClone(valid);
        badButton.patches[0].callbackButtonCount = 1;
        assert.throws(() => approval.verifyApprovalFlow(badButton), /button|patch/i);
      },
    ],
    [
      "F8d-S-07 verifyGroupCreateFlow checks UUID, group name, single recipient, create->members->bind order, and routing to agent 2",
      () => {
        assert.equal(typeof groupCreate.verifyGroupCreateFlow, "function", "missing verifyGroupCreateFlow");
        const uuid = "11111111-1111-4111-8111-111111111111";
        const valid = {
          agent1Id: "agent-1",
          agent2Id: "agent-2",
          expectedName: "F8 Smoke Group Agent",
          expectedOpenId: "ou_owner_f8_1",
          chatId: "oc_f8_2",
          operationUuid: uuid,
          createRequest: {
            seq: 30,
            authValid: true,
            userIdType: "open_id",
            uuid,
            name: "F8 Smoke Group Agent",
            userIdList: ["ou_owner_f8_1"],
            chatMode: "group",
            chatType: "private",
            groupMessageType: "chat",
            responseChatId: "oc_f8_2",
          },
          memberLookupRequest: {
            seq: 31,
            authValid: true,
            chatId: "oc_f8_2",
            memberIdType: "open_id",
          },
          operationRecord: {
            id: uuid,
            uuid,
            agentId: "agent-2",
            openId: "ou_owner_f8_1",
            name: "F8 Smoke Group Agent",
            chatId: "oc_f8_2",
            state: "bound",
            code: null,
          },
          binding: { chatId: "oc_f8_2", agentId: "agent-2", ownerOpenId: "ou_owner_f8_1" },
          webUiBoundVisible: true,
          webUiBindingCount: 2,
          roundTrip: {
            chatId: "oc_f8_2",
            inboundMessageId: "om_in_f8d_g2_1",
            uniqueToken: "F8D-G2-xyz",
            ackOk: true,
            ackCode: 200,
            agent2HasUserMessage: true,
            agent1HasUserMessage: false,
            jobAgentId: "agent-2",
            formalCardMessageId: "om_f8_g2_reply_1",
            formalCardTextMatchesJob: true,
          },
        };
        groupCreate.verifyGroupCreateFlow(valid);

        const wrongOrder = structuredClone(valid);
        wrongOrder.memberLookupRequest.seq = 29;
        assert.throws(() => groupCreate.verifyGroupCreateFlow(wrongOrder), /order|seq|create/i);

        const wrongAgent = structuredClone(valid);
        wrongAgent.roundTrip.agent1HasUserMessage = true;
        assert.throws(() => groupCreate.verifyGroupCreateFlow(wrongAgent), /agent1|cross/i);
      },
    ],
    [
      "F8d-S-08 assertRedactedSummary rejects leaked synthetic secret, token, pairing code, or credential",
      () => {
        assert.equal(typeof common.assertRedactedSummary, "function", "missing assertRedactedSummary");
        const clean = { step: "F8d-07 summary", overall: "pass", notes: ["<redacted>"] };
        const fakeSecret = ["F8", "SYNTHETIC", "secretValue999"].join("-");
        const fakePair = ["ABCD", "2345"].join("-");
        common.assertRedactedSummary(clean, [fakeSecret, fakePair]);

        assert.throws(
          () => common.assertRedactedSummary({ leaked: fakeSecret }, [fakeSecret]),
          /redact|leak/i,
        );
        assert.throws(
          () => common.assertRedactedSummary({ leaked: fakePair }, [fakePair]),
          /redact|leak/i,
        );
        assert.throws(
          () => common.assertRedactedSummary({ auth: ["Bea", "rer ", "t-f8-", "abcd1234"].join("") }, []),
          /redact|leak/i,
        );
      },
    ],
    [
      "F8d-S-09 buildSmokeSummary requires all 7 criteria, cleanup pass, and production comparison pass",
      () => {
        assert.equal(typeof common.buildSmokeSummary, "function", "missing buildSmokeSummary");
        const criteria = {
          "F8d-01": { status: "pass" },
          "F8d-02": { status: "pass" },
          "F8d-03": { status: "pass" },
          "F8d-04": { status: "pass" },
          "F8d-05": { status: "pass" },
          "F8d-06": { status: "pass" },
          "F8d-07": { status: "pass" },
        };
        const passSummary = common.buildSmokeSummary(criteria, {
          cleanupPassed: true,
          productionComparison: "pass",
          injectFailure: false,
        });
        assert.equal(passSummary.overall, "pass");

        const missingOne = { ...criteria };
        delete missingOne["F8d-04"];
        const failMissing = common.buildSmokeSummary(missingOne, {
          cleanupPassed: true,
          productionComparison: "pass",
          injectFailure: false,
        });
        assert.equal(failMissing.overall, "fail");

        const failCleanup = common.buildSmokeSummary(criteria, {
          cleanupPassed: false,
          productionComparison: "pass",
          injectFailure: false,
        });
        assert.equal(failCleanup.overall, "fail");
      },
    ],
    [
      "F8d-S-10 harness exports runIsolatedSession",
      () => {
        assert.equal(typeof harness.runIsolatedSession, "function", "missing runIsolatedSession");
      },
    ],
  ];

  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log("PASS", name);
    } catch (error) {
      process.exitCode = 1;
      console.log("FAIL", name, error.message);
    }
  }
}

async function runSmoke(options) {
  const { runIsolatedSession } = await import("./harness.mjs");
  const { assertRedactedSummary, buildSmokeSummary } = await import("./scenarios/common.mjs");
  const { runSetupScenario } = await import("./scenarios/setup.mjs");
  const { runPairingScenario, runBotRemovedScenario } = await import("./scenarios/pairing.mjs");
  const { runMessagingAndStreamingScenario } = await import("./scenarios/messaging.mjs");
  const { runApprovalScenario } = await import("./scenarios/approval.mjs");
  const { runGroupCreateScenario } = await import("./scenarios/group-create.mjs");

  const criteria = {};
  let summaryMeta = null;

  await runIsolatedSession(
    {
      ...options,
      enableLark: true,
      seedSyntheticBinding: false,
      clientId: "feishu-f8d-smoke",
      onFinalize: outcome => {
        const finalCriteria = {
          ...criteria,
          "F8d-07": {
            status:
              outcome.runErrors.length === 0 &&
              outcome.cleanupPassed &&
              outcome.productionComparison === "pass" &&
              !options.injectFailure
                ? "pass"
                : "fail",
            cleanupPassed: outcome.cleanupPassed,
            productionComparison: outcome.productionComparison,
            injectedFailure: Boolean(options.injectFailure),
            repeatedCleanHomeSupported: true,
            runErrorCount: outcome.runErrors.length,
          },
        };
        const summary = buildSmokeSummary(finalCriteria, {
          runRoot: outcome.root,
          commit: options.commit,
          model: options.model,
          mode: options.mode,
          port: options.port,
          larkPort: options.larkPort,
          sdkVersion: outcome.sdkVersion ?? "1.76.0",
          paseoVersion: outcome.paseoVersion ?? "0.17.4",
          nodeVersion: process.version,
          cleanupPassed: outcome.cleanupPassed,
          productionComparison: outcome.productionComparison,
          injectFailure: Boolean(options.injectFailure),
        });
        assertRedactedSummary(summary, outcome.sensitiveValues);
        const evidenceDir = path.join(outcome.root, "evidence");
        fs.mkdirSync(evidenceDir, { recursive: true });
        const summaryPath = path.join(evidenceDir, "summary.json");
        fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2), "utf8");
        summaryMeta = { summaryPath, overall: summary.overall, criteria: Object.keys(summary.criteria) };
        outcome.emit("F8d-07 summary", {
          summaryPath,
          overall: summary.overall,
          cleanupPassed: outcome.cleanupPassed,
          productionComparison: outcome.productionComparison,
        });
        if (summary.overall !== "pass" && !options.injectFailure && outcome.runErrors.length === 0) {
          throw new Error("F8d summary did not pass");
        }
      },
    },
    async session => {
      criteria["F8d-01"] = await runSetupScenario(session);
      const pairingCtx = await runPairingScenario(session, { model: options.model });
      const msgResult = await runMessagingAndStreamingScenario(session, pairingCtx);
      criteria["F8d-03"] = msgResult.roundTrip;
      criteria["F8d-04"] = msgResult.streaming;
      criteria["F8d-05"] = await runApprovalScenario(session, pairingCtx);
      const groupResult = await runGroupCreateScenario(session, pairingCtx);
      criteria["F8d-06"] = groupResult.evidence;
      const removedResult = await runBotRemovedScenario(session, {
        ...pairingCtx,
        chat2Id: groupResult.chat2Id,
        chat2Name: groupResult.chat2Name,
      });
      criteria["F8d-02"] = {
        status: "pass",
        ...pairingCtx.pairingEvidence,
        routedJobAgentId: msgResult.roundTrip.agentId,
        ...removedResult,
      };
      if (options.injectFailure) {
        throw new Error("F8d-07 injected failure with browser, sockets and daemon active");
      }
    },
  );

  if (!summaryMeta || summaryMeta.overall !== "pass") {
    throw new Error("F8d smoke did not record a passing summary");
  }
}

try {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--self-test") {
    await selfTest();
  } else {
    const options = parseSmokeArgs(args);
    await runSmoke(options);
  }
} catch (error) {
  console.error(error?.message ?? String(error));
  process.exitCode = 1;
}
