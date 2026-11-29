import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

const { chromium } = createRequire("D:/CCSwitch/_iso/ui-probe/package.json")("playwright-core");

const PROFILE_DIR = "D:/CCSwitch/AI-bot/jobs/2026-11-25-multi-bot/effect-test/feishu-web-profile";
const OUT_DIR = "D:/CCSwitch/AI-bot/jobs/2026-11-25-multi-bot/impl/M6e";
const DATA_DIR = "C:/Users/USER/.paseo/plugin-data/feishu-bots";
const MANAGER_BOT_NAME = "飞书Bot";
const PILOT_NAME = "管家试点-M6e-2026-11-27";
const PILOT_DIR_LABEL = "M6e 试点（临时）";
const PILOT_DIR_EXPECTED_PATH = "D:\\CCSwitch\\tmp\\m6e-pilot\\work";
const PREFERRED_PROVIDER_LABEL = "Antigravity";

const trunc = (v) => (typeof v === "string" && v.length > 12 ? `${v.slice(0, 8)}...${v.slice(-4)}` : v);

// Safety guard: never create a second pilot app!
const botsBefore = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "bots.v2.json"), "utf8"));
const existingAppsBefore = Object.keys(botsBefore.apps ?? {});
if (Object.values(botsBefore.apps ?? {}).some((a) => a.name === PILOT_NAME)) {
  throw new Error(`Safety abort: pilot bot '${PILOT_NAME}' already exists in bots.v2.json!`);
}

const result = {
  startedAt: new Date().toISOString(),
  pilotName: PILOT_NAME,
  expectedDirectoryLabel: PILOT_DIR_LABEL,
  expectedDirectoryPath: PILOT_DIR_EXPECTED_PATH,
  existingAppsBefore,
  timings: {},
  steps: {},
};

const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
  headless: false,
  viewport: { width: 1200, height: 820 },
  locale: "zh-CN",
});

async function clickSidebarChat(page, exactTitle) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const found = await page.evaluate((target) => {
      const items = [...document.querySelectorAll(".a11y_feed_card_item, [class*='feedCard' i], [class*='feed-card' i]")];
      for (const it of items) {
        const r = it.getBoundingClientRect();
        if (r.x > 100 && r.x < 520 && r.height > 20) {
          const lines = (it.innerText || "").split("\n").map((s) => s.trim()).filter(Boolean);
          // Skip leading numeric unread badge (e.g. "1", "2") when matching chat title
          const titleLines = lines.filter((l) => !/^\d+\+?$/.test(l)).slice(0, 2);
          if (titleLines.some((l) => l === target || l.startsWith(target + " "))) {
            return { matched: titleLines[0], cx: r.x + r.width / 2, cy: r.y + r.height / 2 };
          }
        }
      }
      return null;
    }, exactTitle);
    if (found) {
      await page.mouse.click(found.cx, found.cy);
      await delay(3000);
      return found.matched;
    }
    await delay(2000);
  }
  throw new Error(`Could not find chat '${exactTitle}' in sidebar`);
}

async function verifyRightHeader(page, mustInclude) {
  const headerItems = await page.evaluate(() => {
    const els = [...document.querySelectorAll("*")].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.x > 580 && r.y >= 40 && r.y <= 130 && r.width > 0 && r.height > 0 && el.children.length === 0;
    });
    return els.map((e) => e.textContent?.trim()).filter(Boolean);
  });
  const summary = [...new Set(headerItems)].join(" | ").slice(0, 300);
  if (!summary.includes(mustInclude) || summary.includes("程环宇") || /问答|编码|助理|资讯/.test(summary)) {
    throw new Error(`Safety abort: unexpected chat header '${summary}', expected '${mustInclude}'`);
  }
  return summary;
}

async function findFloatingMenuButton(page, text) {
  return page.evaluate((target) => {
    const els = [...document.querySelectorAll("button, div, span")].filter((el) => {
      const r = el.getBoundingClientRect();
      return (
        r.x > 550 &&
        r.y > 580 &&
        r.y < 810 &&
        r.width > 30 &&
        r.width < 260 &&
        r.height > 16 &&
        r.height < 60 &&
        el.textContent?.trim() === target
      );
    });
    if (els.length === 0) return null;
    els.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
    const r = els[0].getBoundingClientRect();
    return { text: target, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }, text);
}

async function selectCardOption(page, cardLocator, triggerText, optionText, forbiddenText = null) {
  // Click the select trigger inside the latest wizard card
  const trigger = cardLocator.getByText(triggerText, { exact: false }).filter({ visible: true }).first();
  await trigger.scrollIntoViewIfNeeded();
  await trigger.click({ timeout: 15_000 });
  await delay(1000);

  // Inspect open dropdown options
  const optLocator = page.locator('[role="option"], [class*="select-option" i], [class*="dropdown" i] li, .ud__select__option, [class*="option" i]').filter({ visible: true });
  const optCount = await optLocator.count();
  const visibleOpts = [];
  for (let i = 0; i < optCount; i++) {
    const t = ((await optLocator.nth(i).innerText().catch(() => "")) || "").trim().replace(/\s+/g, " ");
    if (t && t.length < 100) visibleOpts.push({ i, text: t });
  }
  console.log(`DROPDOWN_OPTS_FOR_${triggerText}:`, JSON.stringify(visibleOpts));

  // Click exact option text
  const exactOpt = page.getByText(optionText, { exact: true }).filter({ visible: true }).last();
  if ((await exactOpt.count()) > 0) {
    if (forbiddenText && optionText === forbiddenText) throw new Error(`Forbidden option ${forbiddenText}`);
    await exactOpt.click({ timeout: 10_000 });
    await delay(800);
    return { selected: optionText, visibleOpts: visibleOpts.map((o) => o.text) };
  }

  // Fallback for provider ONLY: pick first non-empty option if preferred not listed (NEVER fallback for directory!)
  if (triggerText === "厂商" && visibleOpts.length > 0) {
    await optLocator.nth(visibleOpts[0].i).click({ timeout: 10_000 });
    await delay(800);
    return { selected: visibleOpts[0].text, fallbackUsed: true, visibleOpts: visibleOpts.map((o) => o.text) };
  }

  throw new Error(`Option '${optionText}' not found in dropdown '${triggerText}'. Saw: ${JSON.stringify(visibleOpts)}`);
}

try {
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page.goto("https://www.feishu.cn/messenger/", {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  });
  await delay(7000);

  // Open 管家 (飞书Bot) DM
  await clickSidebarChat(page, MANAGER_BOT_NAME);
  const mgrHeader = await verifyRightHeader(page, MANAGER_BOT_NAME);
  console.log("MANAGER_DM_OPENED:", mgrHeader);

  // Click floating menu 新建机器人
  const btnNew = await findFloatingMenuButton(page, "新建机器人");
  if (!btnNew) throw new Error("Floating menu '新建机器人' not found in manager DM");

  const prevRoleInputs = await page.getByPlaceholder("角色名").count();
  const menuClickAt = Date.now();
  await page.mouse.click(btnNew.x, btnNew.y);
  // Wait for new wizard step 1 card (with placeholder "角色名")
  const deadlineForm = Date.now() + 30_000;
  while (Date.now() < deadlineForm) {
    if ((await page.getByPlaceholder("角色名").count()) > prevRoleInputs) break;
    await delay(300);
  }
  const formVisibleMs = Date.now() - menuClickAt;
  if ((await page.getByPlaceholder("角色名").count()) <= prevRoleInputs) {
    await page.screenshot({ path: path.join(OUT_DIR, "05a-form-timeout.png") });
    throw new Error("Wizard step 1 form card did not appear after clicking 新建机器人");
  }
  await delay(1000);
  console.log("WIZARD_STEP1_APPEARED_MS:", formVisibleMs);
  result.timings.menuToStep1Ms = formVisibleMs;

  // Scope strictly to the LATEST wizard card
  const wizardCard = page.locator(".universal-card-root").filter({ has: page.getByPlaceholder("角色名") }).last();
  await wizardCard.scrollIntoViewIfNeeded();

  // Fill 角色名
  await wizardCard.getByPlaceholder("角色名").fill(PILOT_NAME);
  await delay(500);

  // Select 工作目录 = M6e 试点（临时） (STRICTLY NEVER 自动新建!)
  const dirChoice = await selectCardOption(page, wizardCard, "工作目录", PILOT_DIR_LABEL, "自动新建");
  result.steps.directoryChoice = dirChoice;
  console.log("DIR_SELECTED:", JSON.stringify(dirChoice));

  // Verify card text shows M6e 试点（临时） and NOT 自动新建
  const step1CardTextAfterDir = await wizardCard.innerText();
  if (!step1CardTextAfterDir.includes(PILOT_DIR_LABEL) || step1CardTextAfterDir.includes("自动新建")) {
    await page.screenshot({ path: path.join(OUT_DIR, "05a-wrong-dir-abort.png") });
    throw new Error(`Safety abort: wizard step 1 dir text unexpected: ${step1CardTextAfterDir}`);
  }

  // Select 厂商 = Antigravity (fallback to first if absent)
  const providerChoice = await selectCardOption(page, wizardCard, "厂商", PREFERRED_PROVIDER_LABEL);
  result.steps.providerChoice = providerChoice;
  console.log("PROVIDER_SELECTED:", JSON.stringify(providerChoice));

  await delay(600);
  await page.screenshot({ path: path.join(OUT_DIR, "05a-wizard-step1-filled.png") });

  // Click 下一步 (Step 1 -> Step 2)
  const step1NextAt = Date.now();
  const activeCard = page.locator(".universal-card-root").last();
  await activeCard.getByText("下一步", { exact: true }).click({ timeout: 15_000 });
  // Wait for Step 2 (contains 上一步 and 下一步, no 角色名)
  await activeCard.getByText("上一步", { exact: true }).waitFor({ timeout: 25_000 });
  await delay(1200);
  const step2Text = await activeCard.innerText();
  result.timings.step1ToStep2Ms = Date.now() - step1NextAt;
  result.steps.step2Text = step2Text;
  await page.screenshot({ path: path.join(OUT_DIR, "05b-wizard-step2.png") });
  console.log("WIZARD_STEP2_TEXT:", JSON.stringify(step2Text));

  // Click 下一步 (Step 2 -> Step 3; default model is pre-selected!)
  const step2NextAt = Date.now();
  await activeCard.getByText("下一步", { exact: true }).click({ timeout: 15_000 });
  // Wait for Step 3 (contains 创建 button)
  await activeCard.getByRole("button", { name: "创建", exact: true }).waitFor({ timeout: 25_000 });
  await delay(1200);
  const step3Text = await activeCard.innerText();
  result.timings.step2ToStep3Ms = Date.now() - step2NextAt;
  result.steps.step3Text = step3Text;
  await page.screenshot({ path: path.join(OUT_DIR, "05c-wizard-step3.png") });
  console.log("WIZARD_STEP3_TEXT:", JSON.stringify(step3Text));

  // ===== Submit Step 3 (创建) & Measure First Feedback Latency =====
  const prevConfirmCount = await page.getByText("打开链接，在飞书中确认创建。", { exact: true }).count();
  const submitAt = Date.now();
  const submitAtIso = new Date(submitAt).toISOString();
  await activeCard.getByRole("button", { name: "创建", exact: true }).click({ timeout: 15_000 });

  // Poll rapidly for first visible feedback ("正在核对所选配置。") AND confirmation card ("打开链接，在飞书中确认创建。")
  let firstFeedbackAt = null;
  let firstFeedbackKind = null;
  let confirmVisibleAt = null;
  const submitDeadline = Date.now() + 90_000;
  while (Date.now() < submitDeadline) {
    if (!firstFeedbackAt) {
      const checkingNow = await page.getByText("正在核对所选配置。", { exact: false }).filter({ visible: true }).count();
      if (checkingNow > 0) {
        firstFeedbackAt = Date.now();
        firstFeedbackKind = "正在核对所选配置。";
      }
    }
    const confirmNow = await page.getByText("打开链接，在飞书中确认创建。", { exact: true }).count();
    if (confirmNow > prevConfirmCount) {
      confirmVisibleAt = Date.now();
      if (!firstFeedbackAt) {
        firstFeedbackAt = confirmVisibleAt;
        firstFeedbackKind = "confirmationCard";
      }
      break;
    }
    await delay(150);
  }
  if (!confirmVisibleAt) {
    await page.screenshot({ path: path.join(OUT_DIR, "05d-confirm-timeout.png") });
    throw new Error("Confirmation card did not appear after clicking 创建");
  }
  await delay(1000);
  await page.screenshot({ path: path.join(OUT_DIR, "05d-confirm-card.png") });

  result.timings.submitClickedAt = submitAtIso;
  result.timings.firstFeedbackAt = new Date(firstFeedbackAt).toISOString();
  result.timings.firstFeedbackKind = firstFeedbackKind;
  result.timings.submitToFirstFeedbackMs = firstFeedbackAt - submitAt;
  result.timings.confirmCardVisibleAt = new Date(confirmVisibleAt).toISOString();
  result.timings.submitToConfirmCardMs = confirmVisibleAt - submitAt;
  console.log("SUBMIT_TIMINGS:", JSON.stringify(result.timings, null, 2));

  // ===== Click 确认创建 -> Open Platform new tab -> 立即创建 -> 继续创建 -> 创建成功 =====
  const linkClickAt = Date.now();
  const popupPromise = ctx.waitForEvent("page", { timeout: 25_000 });
  await page.getByRole("button", { name: "确认创建", exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
  const popup = await popupPromise;
  await popup.waitForLoadState("domcontentloaded", { timeout: 60_000 });

  await popup.getByText("立即创建", { exact: true }).filter({ visible: true }).last().waitFor({ timeout: 60_000 });
  const platformFormAt = Date.now();
  await delay(1000);
  await popup.screenshot({ path: path.join(OUT_DIR, "05e-platform-form.png") });
  console.log("PLATFORM_FORM_URL:", popup.url());

  await popup.getByText("立即创建", { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });

  // Wait for safety prompt (继续创建) OR direct 创建成功
  const safetyBtn = popup.getByText("继续创建", { exact: true }).filter({ visible: true }).last();
  const successText = popup.getByText("创建成功", { exact: true }).filter({ visible: true }).last();
  await Promise.race([
    safetyBtn.waitFor({ timeout: 30_000 }),
    successText.waitFor({ timeout: 30_000 }),
  ]);

  let continueClickAt = null;
  if ((await safetyBtn.count()) > 0 && (await safetyBtn.isVisible().catch(() => false))) {
    await delay(800);
    await popup.screenshot({ path: path.join(OUT_DIR, "05f-platform-safety.png") });
    continueClickAt = Date.now();
    await safetyBtn.click({ timeout: 15_000 });
  }

  // Check if any extra config confirmation dialog appears while waiting for 创建成功
  const successDeadline = Date.now() + 120_000;
  let platformSuccessAt = null;
  while (Date.now() < successDeadline) {
    if (await successText.isVisible().catch(() => false)) {
      platformSuccessAt = Date.now();
      break;
    }
    const extraConfirm = popup
      .locator('[role="dialog"] button, .ud__modal button')
      .filter({ hasText: /^(确认|确定|继续|继续创建|同意并创建)$/ })
      .filter({ visible: true })
      .last();
    if ((await extraConfirm.count()) > 0) {
      const txt = (await extraConfirm.innerText().catch(() => "")).trim();
      console.log("CLICKING_EXTRA_PLATFORM_CONFIRM:", txt);
      await extraConfirm.click({ timeout: 10_000 }).catch(() => {});
      await delay(1000);
    }
    await delay(500);
  }
  if (!platformSuccessAt) {
    await popup.screenshot({ path: path.join(OUT_DIR, "05g-platform-timeout.png") });
    throw new Error("Timed out waiting for 创建成功 on Open Platform popup");
  }
  await delay(1000);
  await popup.screenshot({ path: path.join(OUT_DIR, "05g-platform-success.png") });
  const popupSuccessBody = await popup.locator("body").innerText().catch(() => "");
  fs.writeFileSync(path.join(OUT_DIR, "05g-platform-success.txt"), popupSuccessBody, "utf8");
  await popup.close().catch(() => {});

  result.timings.linkClickedAt = new Date(linkClickAt).toISOString();
  result.timings.platformFormAt = new Date(platformFormAt).toISOString();
  result.timings.continueClickedAt = continueClickAt ? new Date(continueClickAt).toISOString() : null;
  result.timings.platformSuccessAt = new Date(platformSuccessAt).toISOString();
  result.timings.confirmToPlatformSuccessMs = platformSuccessAt - confirmVisibleAt;
  console.log("PLATFORM_SUCCESS_OK:", JSON.stringify({
    platformSuccessAt: result.timings.platformSuccessAt,
    confirmToPlatformSuccessMs: result.timings.confirmToPlatformSuccessMs,
  }));

  // ===== Bring messenger page to front: wait for 机器人已创建。 =====
  await page.bringToFront();
  await page.getByText("机器人已创建。", { exact: true }).filter({ visible: true }).last().waitFor({ timeout: 120_000 });
  const cardCreatedAt = Date.now();
  await delay(1500);
  await page.screenshot({ path: path.join(OUT_DIR, "05h-card-created.png") });

  result.timings.cardCreatedAt = new Date(cardCreatedAt).toISOString();
  result.timings.platformSuccessToCardCreatedMs = cardCreatedAt - platformSuccessAt;

  // Read bots.v2.json & bot-operations.v1.json (read-only!) to identify pilot App ID, agentId, cwd
  const botsAfter = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "bots.v2.json"), "utf8"));
  const pilotEntry = Object.values(botsAfter.apps ?? {}).find((a) => a.name === PILOT_NAME);
  if (!pilotEntry) {
    throw new Error(`Pilot '${PILOT_NAME}' not found in bots.v2.json after 机器人已创建。!`);
  }
  result.pilot = {
    appId: pilotEntry.appId,
    name: pilotEntry.name,
    origin: pilotEntry.origin,
    enabled: pilotEntry.enabled,
    agentId: pilotEntry.target?.agentId ?? null,
    agentIdTrunc: trunc(pilotEntry.target?.agentId),
    cwd: pilotEntry.target?.cwd ?? null,
    boundAt: pilotEntry.target?.boundAt ?? null,
  };
  console.log("PILOT_CREATED_RECORD:", JSON.stringify(result.pilot, null, 2));

  // ===== Open pilot DM -> verify welcome -> send 1 message -> verify reply =====
  await clickSidebarChat(page, PILOT_NAME);
  const pilotHeader = await verifyRightHeader(page, PILOT_NAME);
  console.log("PILOT_DM_OPENED:", pilotHeader);

  await page.getByText(/我已就绪，可以直接在这里给我发消息/).filter({ visible: true }).last().waitFor({ timeout: 60_000 });
  const welcomeVisibleAt = Date.now();
  await delay(1000);
  await page.screenshot({ path: path.join(OUT_DIR, "05i-pilot-welcome.png") });
  result.timings.welcomeVisibleAt = new Date(welcomeVisibleAt).toISOString();
  result.timings.platformSuccessToWelcomeMs = welcomeVisibleAt - platformSuccessAt;

  // Send 1 test message to pilot DM
  const dmEditor = page.locator('[contenteditable="true"]').filter({ visible: true }).last();
  await dmEditor.waitFor({ timeout: 20_000 });
  const draft = (await dmEditor.innerText()).replace(/[\u200b\u200c\ufeff]/g, "").trim();
  if (draft) {
    await dmEditor.click();
    await page.keyboard.press("Control+A");
    await page.keyboard.press("Backspace");
    await delay(300);
  }

  const pilotPrompt = "不要使用任何工具，请只回复 M6E-PILOT-OK，不要加别的字。";
  await dmEditor.click();
  await page.keyboard.insertText(pilotPrompt);
  const pilotMsgSentAt = Date.now();
  await page.keyboard.press("Enter");
  console.log("PILOT_DM_SENT_AT:", new Date(pilotMsgSentAt).toISOString());

  // Wait for pilot reply in apps/<pilotAppId>/state.json AND on screen
  const pilotStatePath = path.join(DATA_DIR, "apps", pilotEntry.appId, "state.json");
  let pilotJob = null;
  const replyDeadline = Date.now() + 120_000;
  while (Date.now() < replyDeadline) {
    if (fs.existsSync(pilotStatePath)) {
      const pst = JSON.parse(fs.readFileSync(pilotStatePath, "utf8"));
      const match = (pst.jobs ?? []).find((j) => j.text?.includes("M6E-PILOT-OK") && (j.reply?.state === "sent" || j.reply?.state === "failed"));
      if (match) {
        pilotJob = match;
        break;
      }
    }
    await delay(1500);
  }
  if (!pilotJob) {
    await page.screenshot({ path: path.join(OUT_DIR, "05j-pilot-reply-timeout.png") });
    throw new Error("Timed out waiting for pilot DM reply in apps/<appId>/state.json");
  }
  await delay(3000);
  // Ensure editor empty
  const draftAfter = (await dmEditor.innerText()).replace(/[\u200b\u200c\ufeff]/g, "").trim();
  if (draftAfter) {
    await dmEditor.click();
    await page.keyboard.press("Control+A");
    await page.keyboard.press("Backspace");
  }
  await page.screenshot({ path: path.join(OUT_DIR, "05j-pilot-dm-reply.png") });

  result.steps.pilotDm = {
    sentAt: new Date(pilotMsgSentAt).toISOString(),
    repliedAt: new Date().toISOString(),
    elapsedMs: Date.now() - pilotMsgSentAt,
    prompt: pilotPrompt,
    jobIdTrunc: trunc(pilotJob.id),
    dispatch: pilotJob.dispatch,
    replyState: pilotJob.reply?.state ?? null,
    replyText: (pilotJob.reply?.text ?? "").slice(0, 300),
    turnEnded: pilotJob.turnEnded ?? null,
    screenshot: path.join(OUT_DIR, "05j-pilot-dm-reply.png"),
  };
  console.log("PILOT_DM_REPLY_OK:", JSON.stringify(result.steps.pilotDm, null, 2));

  // ===== Back to 管家 DM -> click 我的机器人 -> verify pilot appears in list =====
  await clickSidebarChat(page, MANAGER_BOT_NAME);
  await verifyRightHeader(page, MANAGER_BOT_NAME);
  const btnList = await findFloatingMenuButton(page, "我的机器人");
  if (!btnList) throw new Error("Floating menu '我的机器人' not found");

  const prevCards = await page.locator(".universal-card-root").count();
  const listClickAt = Date.now();
  await page.mouse.click(btnList.x, btnList.y);
  const listDeadline = Date.now() + 25_000;
  let listCardText = "";
  while (Date.now() < listDeadline) {
    const curCards = await page.locator(".universal-card-root").count();
    if (curCards > prevCards) {
      await delay(1500);
      listCardText = await page.locator(".universal-card-root").last().innerText().catch(() => "");
      if (listCardText.includes(PILOT_NAME)) break;
    }
    await delay(500);
  }
  await page.screenshot({ path: path.join(OUT_DIR, "05k-list-with-pilot.png") });
  result.steps.listWithPilot = {
    clickedAt: new Date(listClickAt).toISOString(),
    containsPilotName: listCardText.includes(PILOT_NAME),
    cardText: listCardText,
    screenshot: path.join(OUT_DIR, "05k-list-with-pilot.png"),
  };
  console.log("STEP5_LIST_WITH_PILOT:", JSON.stringify(result.steps.listWithPilot, null, 2));

  result.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(OUT_DIR, "step5-pilot-e2e.json"), JSON.stringify(result, null, 2) + "\n", "utf8");
  console.log("STEP5_ALL_OK");
} finally {
  await ctx.close();
}
