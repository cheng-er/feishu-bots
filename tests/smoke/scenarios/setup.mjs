import assert from "node:assert/strict";
import fs from "node:fs";
import { pollUntil, readPluginState, saveEvidenceScreenshot, visibleButton, visibleText } from "./common.mjs";

export function verifySetupEvidence(ev) {
  assert(ev && typeof ev === "object", "setup evidence missing");
  const { preState, unconfiguredUi, testStep, saveStep, postSaveState } = ev;

  assert.equal(preState.credentialFilePresent, false, "preset credential file present before setup");
  assert.equal(preState.bindingCount, 0, "preset binding found before setup");
  assert.equal(preState.jobCount, 0, "preset job found before setup");
  assert.equal(preState.pairingCount, 0, "preset pairing found before setup");
  assert.equal(preState.approvalCount, 0, "preset approval found before setup");
  assert.equal(preState.wsOpenCountBeforeSave, 0, "WS opened before credentials save");
  assert.equal(preState.requestsBeforeTest, 0, "unexpected HTTP requests before test");

  assert.equal(unconfiguredUi.statusText, "未配置", "expected 未配置 status");
  assert.equal(unconfiguredUi.bindingsText, "已绑定 · 0 / 500", "expected 0 bindings");
  assert.equal(unconfiguredUi.emptyHintVisible, true, "expected empty bindings hint");

  assert(Number.isInteger(testStep.tokenSeq) && testStep.tokenSeq > 0, "missing test token request seq");
  assert(Number.isInteger(testStep.botInfoSeq) && testStep.botInfoSeq > testStep.tokenSeq, "test bot info seq out of order");
  assert.equal(testStep.botInfoAuthValid, true, "test bot info request missing valid Bearer");
  assert.equal(testStep.credentialFilePresentAfterTest, false, "test must not persist secret");
  assert.equal(testStep.wsOpenCountAfterTest, 0, "WS must not open during test");
  assert(typeof testStep.uiNotice === "string" && testStep.uiNotice.includes("F8 Synthetic Bot"), "missing UI test verification notice");

  assert(Number.isInteger(saveStep.botInfoSeq) && saveStep.botInfoSeq > testStep.botInfoSeq, "save bot info seq out of order");
  if (saveStep.tokenSeq !== null && saveStep.tokenSeq !== undefined) {
    assert(saveStep.tokenSeq > testStep.botInfoSeq, "save token seq out of order");
    assert(saveStep.tokenSeq < saveStep.botInfoSeq, "save token seq must precede bot info seq");
  }
  assert.equal(saveStep.botInfoAuthValid, true, "save bot info missing valid Bearer");
  assert(Number.isInteger(saveStep.wsEndpointSeq) && saveStep.wsEndpointSeq > saveStep.botInfoSeq, "ws endpoint seq must follow bot info seq");
  assert(saveStep.wsOpenCount >= 1, "WS upgrade never happened");
  assert.equal(saveStep.wsReady, true, "FakeLark WS wsReady flag must be true");
  assert(Number.isFinite(saveStep.wsOpenedAt) && saveStep.wsOpenedAt > 0, "missing WS openedAt timestamp");
  assert(saveStep.pingCount >= 1, "WS ping never arrived");
  assert(saveStep.activeConnections >= 1, "WS connection no longer active");
  assert.equal(saveStep.webUiStatus, "运行中", "expected 运行中 status after WS upgrade");
  assert.equal(saveStep.credentialFilePresent, true, "credential file missing after save");

  assert.equal(postSaveState.bindingCount, 0, "unexpected preset binding after save");
  assert.equal(postSaveState.jobCount, 0, "unexpected preset reply/job after save");
}

export async function runSetupScenario(session) {
  const { page, fakeLark, credentials, credentialFile, stateFile, emit } = session;

  const initialDiskState = readPluginState(stateFile);
  const preState = {
    credentialFilePresent: fs.existsSync(credentialFile),
    stateFilePresent: fs.existsSync(stateFile),
    bindingCount: initialDiskState?.bindings?.length ?? 0,
    jobCount: initialDiskState?.jobs?.length ?? 0,
    pairingCount: initialDiskState?.pairings?.length ?? 0,
    approvalCount: initialDiskState?.approvals?.length ?? 0,
    wsOpenCountBeforeSave: fakeLark.snapshot().ws.openCount,
    requestsBeforeTest: fakeLark.getRequests().length,
  };

  await visibleText(page, "未配置").waitFor();
  await visibleText(page, "已绑定 · 0 / 500").waitFor();
  await visibleText(page, "尚未绑定群聊").waitFor();
  await saveEvidenceScreenshot(session, "01-unconfigured.png");

  const unconfiguredUi = {
    statusText: "未配置",
    bindingsText: "已绑定 · 0 / 500",
    emptyHintVisible: await visibleText(page, "尚未绑定群聊").isVisible(),
  };

  await page.getByPlaceholder("cli_…").fill(credentials.appId);
  await page.locator('input[type="password"]').fill(credentials.appSecret);

  const acceptedAfter = (route, minSeq, filter = () => true) =>
    fakeLark.waitForRequest(
      req =>
        req.seq > minSeq &&
        req.routeKey === route &&
        req.responseStatus === 200 &&
        req.responseSummary?.code === 0 &&
        filter(req),
      20_000,
    );

  await visibleButton(page, "测试").click();
  const testToken = await acceptedAfter("POST /open-apis/auth/v3/tenant_access_token/internal", 0);
  const testBotInfo = await acceptedAfter("GET /open-apis/bot/v3/info", testToken.seq, req => req.auth?.valid === true);
  const testNoticeLocator = page
    .getByText(/已验证机器人「F8 Synthetic Bot」的凭据|凭据测试成功/)
    .filter({ visible: true })
    .first();
  await testNoticeLocator.waitFor({ timeout: 15_000 });
  const uiNotice = (await testNoticeLocator.innerText()).trim();

  const testStep = {
    tokenSeq: testToken.seq,
    botInfoSeq: testBotInfo.seq,
    botInfoAuthValid: testBotInfo.auth?.valid === true,
    credentialFilePresentAfterTest: fs.existsSync(credentialFile),
    wsOpenCountAfterTest: fakeLark.snapshot().ws.openCount,
    uiNotice,
  };

  await visibleButton(page, "保存并连接").click();
  const saveToken = await acceptedAfter("POST /open-apis/auth/v3/tenant_access_token/internal", testBotInfo.seq);
  const saveBotInfo = await acceptedAfter("GET /open-apis/bot/v3/info", saveToken.seq, req => req.auth?.valid === true);
  const wsEndpoint = await acceptedAfter("POST /callback/ws/endpoint", saveBotInfo.seq);

  const wsOpen = await fakeLark.waitForWsOpen(20_000);
  const pings = await fakeLark.waitForPing(1, 20_000);
  await visibleText(page, "运行中").waitFor({ timeout: 20_000 });
  await pollUntil(() => fs.existsSync(credentialFile), { timeoutMs: 10_000, label: "credential file written" });

  const postStateDisk = readPluginState(stateFile);
  const wsSnap = fakeLark.snapshot().ws;
  await saveEvidenceScreenshot(session, "02-connected.png");

  const evidence = {
    preState,
    unconfiguredUi,
    testStep,
    saveStep: {
      tokenSeq: saveToken.seq,
      botInfoSeq: saveBotInfo.seq,
      botInfoAuthValid: saveBotInfo.auth?.valid === true,
      wsEndpointSeq: wsEndpoint.seq,
      wsEndpointReceivedAt: wsEndpoint.receivedAt ?? null,
      wsOpenCount: wsSnap.openCount,
      wsOpenedAt: wsOpen.openedAt,
      pingCount: pings.length,
      activeConnections: wsSnap.activeConnections,
      wsReady: Boolean(wsOpen && wsSnap.openCount >= 1 && pings.length >= 1 && wsSnap.activeConnections >= 1),
      webUiStatus: "运行中",
      credentialFilePresent: fs.existsSync(credentialFile),
    },
    postSaveState: {
      bindingCount: postStateDisk?.bindings?.length ?? 0,
      jobCount: postStateDisk?.jobs?.length ?? 0,
    },
  };

  verifySetupEvidence(evidence);
  emit("F8d-01 setup verified", evidence);
  return { status: "pass", ...evidence };
}
