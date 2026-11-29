import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  OUT_DIR,
  DATA_DIR,
  MANAGER_BOT_NAME,
  BOT_NAME,
  launchFeishu,
  openMessenger,
  clickSidebarChat,
  verifyRightHeader,
  saveJson,
} from "./common.mjs";

const result = {
  startedAt: new Date().toISOString(),
  steps: {},
  timings: {},
};

const abortTimer = setTimeout(() => {
  console.error("HARD_TIMEOUT_PART2");
  process.exit(1);
}, 320_000);
abortTimer.unref();

async function selectStep1Option(page, card, triggerText, optionPattern) {
  const trigger = card.getByText(triggerText, { exact: false }).filter({ visible: true }).first();
  await trigger.scrollIntoViewIfNeeded();
  await trigger.click({ timeout: 10_000 });
  await delay(1000);

  const optLocator = page.locator('[role="option"], [class*="select-option" i], .ud__select__option, [class*="dropdown" i] li, [class*="option" i]').filter({ visible: true });
  const count = await optLocator.count();
  const visibleOpts = [];
  for (let i = 0; i < count; i++) {
    const t = ((await optLocator.nth(i).innerText().catch(() => "")) || "").trim().replace(/\s+/g, " ");
    if (t && t.length < 120) visibleOpts.push({ i, text: t });
  }
  console.log(`OPTS_FOR_${triggerText}:`, JSON.stringify(visibleOpts));

  const exactMatch = page.getByText(optionPattern, { exact: true }).filter({ visible: true }).last();
  if ((await exactMatch.count()) > 0) {
    await exactMatch.click({ timeout: 10_000 });
    await delay(800);
    return { selected: String(optionPattern), visibleOpts: visibleOpts.map((o) => o.text) };
  }

  const target = visibleOpts.find((o) =>
    typeof optionPattern === "string" ? o.text.includes(optionPattern) : optionPattern.test(o.text)
  );
  if (!target) {
    throw new Error(`Option matching '${optionPattern}' not found for '${triggerText}'. Saw: ${JSON.stringify(visibleOpts)}`);
  }
  await optLocator.nth(target.i).click({ timeout: 10_000 });
  await delay(800);
  return { selected: target.text, visibleOpts: visibleOpts.map((o) => o.text) };
}

const ctx = await launchFeishu();
try {
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await openMessenger(page);

  await clickSidebarChat(page, MANAGER_BOT_NAME);
  await verifyRightHeader(page, MANAGER_BOT_NAME);

  // Capture Step 4 state (resumed Step 1 card from clicking 继续)
  let activeCard = page.locator(".universal-card-root").last();
  await activeCard.scrollIntoViewIfNeeded();
  const step4Text = await activeCard.innerText();
  if (!step4Text.includes("第 1/2 步")) {
    await page.screenshot({ path: path.join(OUT_DIR, "04-unexpected.png") });
    throw new Error(`Expected resumed Step 1 card at bottom, got: ${step4Text}`);
  }
  await page.screenshot({ path: path.join(OUT_DIR, "04-continue-back-to-step1.png") });
  result.steps.step4 = {
    verifiedAt: new Date().toISOString(),
    cardText: step4Text,
    screenshot: path.join(OUT_DIR, "04-continue-back-to-step1.png"),
  };
  console.log("STEP4_VERIFIED_IN_PLACE");

  // Step 5: Fill name = 实测P1920, select dir = 自动新建, keep provider/model default, click 下一步
  const nameInput = activeCard.locator('input[placeholder="例如：研发助手"]');
  await nameInput.fill(BOT_NAME);
  await delay(400);

  const dirChoice = await selectStep1Option(page, activeCard, "请选择工作目录", "自动新建");
  await delay(500);
  const step1FilledText = await activeCard.innerText();
  await page.screenshot({ path: path.join(OUT_DIR, "05a-step1-filled.png") });
  console.log("STEP5_FILLED:", JSON.stringify({ dirChoice, step1FilledText }));

  const step5ClickAt = new Date().toISOString();
  await activeCard.getByRole("button", { name: "下一步", exact: true }).click({ timeout: 10_000 });

  const dlStep2 = Date.now() + 25_000;
  while (Date.now() < dlStep2) {
    const txt = await activeCard.innerText().catch(() => "");
    if (txt.includes("第 2/2 步") || (txt.includes("思考强度") && txt.includes("权限模式"))) break;
    await delay(300);
  }
  await delay(1200);
  await activeCard.scrollIntoViewIfNeeded();
  const step2Text = await activeCard.innerText();
  const step2Buttons = await activeCard.evaluate((el) =>
    [...el.querySelectorAll("button")].map((b) => {
      const r = b.getBoundingClientRect();
      return { text: (b.innerText || "").trim(), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
    })
  );
  await page.screenshot({ path: path.join(OUT_DIR, "05-wizard-step2.png") });

  result.steps.step5 = {
    clickedNextAt: step5ClickAt,
    visibleAt: new Date().toISOString(),
    dirChoice,
    cardText: step2Text,
    buttons: step2Buttons,
    screenshot: path.join(OUT_DIR, "05-wizard-step2.png"),
  };
  console.log("STEP5_OK:", JSON.stringify(result.steps.step5, null, 2));

  // Step 6: Click 上一步, verify name still 实测P1920, screenshot; then click 下一步, keep defaults, click 创建
  const backClickAt = new Date().toISOString();
  await activeCard.getByRole("button", { name: "上一步", exact: true }).click({ timeout: 10_000 });
  const dlBack = Date.now() + 25_000;
  while (Date.now() < dlBack) {
    const txt = await activeCard.innerText().catch(() => "");
    if (txt.includes("第 1/2 步")) break;
    await delay(300);
  }
  await delay(1000);
  await activeCard.scrollIntoViewIfNeeded();
  const preservedName = await activeCard.locator('input[placeholder="例如：研发助手"]').inputValue().catch(() => "");
  const backStep1Text = await activeCard.innerText();
  await page.screenshot({ path: path.join(OUT_DIR, "06a-back-to-step1.png") });
  console.log("STEP6_BACK_NAME:", preservedName);

  // Click 下一步 again
  await activeCard.getByRole("button", { name: "下一步", exact: true }).click({ timeout: 10_000 });
  const dlStep2Again = Date.now() + 25_000;
  while (Date.now() < dlStep2Again) {
    const txt = await activeCard.innerText().catch(() => "");
    if (txt.includes("第 2/2 步") || (txt.includes("思考强度") && txt.includes("权限模式"))) break;
    await delay(300);
  }
  await delay(800);

  const prevConfirmCount = await page.locator(".universal-card-root").filter({ hasText: /确认创建|打开链接/ }).count();
  const prevCreatedCount = await page.locator(".universal-card-root").filter({ hasText: "机器人已创建" }).count();
  const prevFeedbackCount = await page.getByText(/正在核对|正在准备|创建中/).count();

  const createClickMs = Date.now();
  const createClickIso = new Date(createClickMs).toISOString();
  await activeCard.getByRole("button", { name: "创建", exact: true }).click({ timeout: 10_000 });

  let firstFeedbackMs = null;
  let firstFeedbackText = null;
  let confirmVisibleMs = null;
  const dlCreate = Date.now() + 90_000;
  while (Date.now() < dlCreate) {
    if (!firstFeedbackMs) {
      const fbCount = await page.getByText(/正在核对|正在准备|创建中/).filter({ visible: true }).count();
      const cardNowTxt = await activeCard.innerText().catch(() => "");
      if (fbCount > prevFeedbackCount || /正在|核对/.test(cardNowTxt)) {
        firstFeedbackMs = Date.now();
        firstFeedbackText = fbCount > prevFeedbackCount ? "正在核对/准备文本" : cardNowTxt.slice(0, 100);
      }
    }
    const confirmNow = await page.locator(".universal-card-root").filter({ hasText: /确认创建|打开链接/ }).count();
    if (confirmNow > prevConfirmCount) {
      confirmVisibleMs = Date.now();
      if (!firstFeedbackMs) {
        firstFeedbackMs = confirmVisibleMs;
        firstFeedbackText = "confirmationCard";
      }
      break;
    }
    await delay(150);
  }
  if (!confirmVisibleMs) {
    await page.screenshot({ path: path.join(OUT_DIR, "06b-confirm-timeout.png") });
    throw new Error("Confirmation card did not appear after clicking 创建");
  }

  await delay(1000);
  const confirmCard = page.locator(".universal-card-root").filter({ hasText: /确认创建|打开链接/ }).last();
  await confirmCard.scrollIntoViewIfNeeded();
  const confirmCardText = await confirmCard.innerText();
  const confirmButtons = await confirmCard.locator("button, a").allInnerTexts();
  await page.screenshot({ path: path.join(OUT_DIR, "06b-confirm-card.png") });

  result.steps.step6 = {
    backClickedAt: backClickAt,
    preservedName,
    backStep1Text,
    createClickedAt: createClickIso,
    firstFeedbackAt: new Date(firstFeedbackMs).toISOString(),
    firstFeedbackElapsedMs: firstFeedbackMs - createClickMs,
    firstFeedbackText,
    confirmCardVisibleAt: new Date(confirmVisibleMs).toISOString(),
    confirmCardElapsedMs: confirmVisibleMs - createClickMs,
    confirmCardText,
    confirmButtons,
    screenshots: [
      path.join(OUT_DIR, "06a-back-to-step1.png"),
      path.join(OUT_DIR, "06b-confirm-card.png"),
    ],
  };
  console.log("STEP6_OK:", JSON.stringify(result.steps.step6, null, 2));

  // Step 7: Open confirmation link -> platform confirm -> record T1
  const popupPromise = ctx.waitForEvent("page", { timeout: 25_000 });
  const confirmActionBtn = confirmCard.locator("button, a").filter({ hasText: /确认创建|打开|确认/ }).last();
  const linkClickedAt = new Date().toISOString();
  await confirmActionBtn.click({ timeout: 10_000 });
  const popup = await popupPromise;
  await popup.waitForLoadState("domcontentloaded", { timeout: 60_000 });

  await popup.getByText("立即创建", { exact: true }).filter({ visible: true }).last().waitFor({ timeout: 60_000 });
  await delay(800);
  await popup.screenshot({ path: path.join(OUT_DIR, "07a-platform-form.png") });
  await popup.getByText("立即创建", { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });

  const safetyBtn = popup.getByText("继续创建", { exact: true }).filter({ visible: true }).last();
  const extraHeading = popup.getByText("确认后，将自动添加以下配置", { exact: false }).filter({ visible: true }).first();
  const successText = popup.getByText("创建成功", { exact: true }).filter({ visible: true }).last();

  await Promise.race([
    safetyBtn.waitFor({ timeout: 30_000 }),
    extraHeading.waitFor({ timeout: 30_000 }),
    successText.waitFor({ timeout: 30_000 }),
  ]);

  if (await safetyBtn.isVisible().catch(() => false)) {
    await delay(500);
    await popup.screenshot({ path: path.join(OUT_DIR, "07b-platform-safety.png") });
    await safetyBtn.click({ timeout: 15_000 });
    await delay(1200);
  }

  await Promise.race([
    extraHeading.waitFor({ timeout: 30_000 }),
    successText.waitFor({ timeout: 30_000 }),
  ]);
  if (await extraHeading.isVisible().catch(() => false)) {
    await delay(500);
    await popup.screenshot({ path: path.join(OUT_DIR, "07c-platform-extra.png") });
    await popup.getByRole("button", { name: "创建", exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
  }

  await successText.waitFor({ timeout: 90_000 });
  const T1Ms = Date.now();
  const T1 = new Date(T1Ms).toISOString();
  await delay(800);
  await popup.screenshot({ path: path.join(OUT_DIR, "07d-platform-success.png") });
  await popup.close().catch(() => {});

  result.steps.step7 = {
    linkClickedAt,
    T1,
    screenshots: [
      path.join(OUT_DIR, "07a-platform-form.png"),
      path.join(OUT_DIR, "07d-platform-success.png"),
    ],
  };
  console.log("STEP7_T1:", T1);

  // Step 8: Back to Feishu. DO NOT send any message in new bot DM!
  // Wait up to 2 minutes (120_000ms from T1) for welcome from 实测P1920 AND confirmation card becoming 已创建
  await page.bringToFront();
  let cardCreatedAt = null;
  let T2Ms = null;
  let T2 = null;
  let welcomeMethod = null;
  let sidebarFound = false;

  const deadline2Min = T1Ms + 120_000;
  while (Date.now() < deadline2Min) {
    // Check manager confirmation card updated to 已创建
    if (!cardCreatedAt) {
      const createdNow = await page.locator(".universal-card-root").filter({ hasText: "机器人已创建" }).count();
      if (createdNow > prevCreatedCount) {
        cardCreatedAt = new Date().toISOString();
        await delay(500);
        await page.locator(".universal-card-root").filter({ hasText: "机器人已创建" }).last().scrollIntoViewIfNeeded().catch(() => {});
        await page.screenshot({ path: path.join(OUT_DIR, "08b-manager-card-created.png") });
        console.log("STEP8_CARD_CREATED_AT:", cardCreatedAt);
      }
    }

    // Check sidebar for 实测P1920
    const botSidebar = await page.evaluate((target) => {
      const items = [...document.querySelectorAll(".a11y_feed_card_item, [class*='feedCard' i], [class*='feed-card' i]")];
      for (const it of items) {
        const r = it.getBoundingClientRect();
        if (r.x > 100 && r.x < 520 && r.height > 20) {
          const lines = (it.innerText || "").split("\n").map((s) => s.trim()).filter(Boolean);
          const titleLines = lines.filter((l) => !/^\d+\+?$/.test(l)).slice(0, 2);
          if (titleLines.some((l) => l === target || l.startsWith(target + " "))) {
            return { lines, cx: r.x + r.width / 2, cy: r.y + r.height / 2 };
          }
        }
      }
      return null;
    }, BOT_NAME);

    if (botSidebar && !sidebarFound) {
      sidebarFound = true;
      // If cardCreatedAt already captured OR > 45s elapsed since T1, switch to 实测P1920 DM (without typing!)
      if (cardCreatedAt || Date.now() - T1Ms > 45_000) {
        await page.mouse.click(botSidebar.cx, botSidebar.cy);
        await delay(1500);
        break;
      }
    }
    await delay(500);
  }

  // If still in 飞书Bot DM and sidebar has 实测P1920 (or wait for it), open 实测P1920 DM
  const curHeader = await page.evaluate(() => {
    const els = [...document.querySelectorAll("*")].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.x > 580 && r.y >= 40 && r.y <= 130 && r.width > 0 && r.height > 0 && el.children.length === 0;
    });
    return els.map((e) => e.textContent?.trim()).filter(Boolean).join(" | ");
  });

  if (!curHeader.includes(BOT_NAME)) {
    const remaining = Math.max(5000, deadline2Min - Date.now());
    try {
      await clickSidebarChat(page, BOT_NAME, remaining);
    } catch (e) {
      console.log("BOT_NOT_IN_SIDEBAR_WITHIN_2MIN:", e.message);
    }
  }

  // Now check inside 实测P1920 DM for welcome message (up to deadline2Min)
  let welcomeText = null;
  const nowHeader = await page.evaluate(() => {
    const els = [...document.querySelectorAll("*")].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.x > 580 && r.y >= 40 && r.y <= 130 && r.width > 0 && r.height > 0 && el.children.length === 0;
    });
    return els.map((e) => e.textContent?.trim()).filter(Boolean).join(" | ");
  });

  if (nowHeader.includes(BOT_NAME)) {
    while (Date.now() < deadline2Min) {
      const msgText = await page.evaluate(() => {
        const pane = [...document.querySelectorAll("div")].filter((el) => {
          const r = el.getBoundingClientRect();
          return r.x > 550 && r.y > 120 && r.y < 700 && r.width > 300 && r.height > 200;
        });
        const msgs = [...document.querySelectorAll('[class*="message" i], [data-message-id]')].filter((m) => {
          const r = m.getBoundingClientRect();
          return r.x > 550 && r.y > 120 && r.y < 700 && r.height > 15;
        });
        const texts = msgs.map((m) => (m.innerText || "").trim()).filter(Boolean);
        return texts.join("\n");
      });
      if (msgText && /就绪|你好|欢迎|Hello|Hi|Antigravity|直接在这里|发消息/.test(msgText)) {
        T2Ms = Date.now();
        T2 = new Date(T2Ms).toISOString();
        welcomeText = msgText;
        welcomeMethod = "auto";
        await delay(800);
        await page.screenshot({ path: path.join(OUT_DIR, "08a-bot-welcome.png") });
        break;
      }
      await delay(500);
    }
  }

  let fallbackInfo = null;
  if (!T2) {
    // 2 minutes elapsed without welcome! Screenshot phenomenon
    await page.screenshot({ path: path.join(OUT_DIR, "08a-no-welcome-2min.png") });
    console.log("NO_WELCOME_IN_2MIN");
    // Fallback: send 你好 if in 实测P1920 DM
    if (nowHeader.includes(BOT_NAME)) {
      const dmEditor = page.locator('[contenteditable="true"]').filter({ visible: true }).last();
      await dmEditor.click();
      await page.keyboard.insertText("你好");
      const nihaoSentAt = new Date().toISOString();
      await page.keyboard.press("Enter");
      const dlFallback = Date.now() + 90_000;
      let fbTexts = "";
      while (Date.now() < dlFallback) {
        fbTexts = await page.evaluate(() => {
          const msgs = [...document.querySelectorAll('[class*="message" i], [data-message-id]')].filter((m) => {
            const r = m.getBoundingClientRect();
            return r.x > 550 && r.y > 120 && r.y < 700 && r.height > 15;
          });
          return msgs.map((m) => (m.innerText || "").trim()).filter(Boolean).join("\n---\n");
        });
        if (fbTexts.includes("你好") && fbTexts.split("---").length > 1) {
          await delay(3000);
          break;
        }
        await delay(1000);
      }
      await page.screenshot({ path: path.join(OUT_DIR, "08c-fallback-nihao.png") });
      fallbackInfo = { nihaoSentAt, observedAt: new Date().toISOString(), messagesText: fbTexts };
    }
  }

  // Ensure 08b-manager-card-created.png is captured if not yet captured
  if (!cardCreatedAt) {
    await clickSidebarChat(page, MANAGER_BOT_NAME);
    await verifyRightHeader(page, MANAGER_BOT_NAME);
    const createdNow = await page.locator(".universal-card-root").filter({ hasText: "机器人已创建" }).count();
    if (createdNow > prevCreatedCount) {
      cardCreatedAt = new Date().toISOString();
      await page.locator(".universal-card-root").filter({ hasText: "机器人已创建" }).last().scrollIntoViewIfNeeded();
    }
    await page.screenshot({ path: path.join(OUT_DIR, "08b-manager-card-created.png") });
  }

  // Read bots.v2.json (read-only) to capture new bot App ID
  const botsAfter = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "bots.v2.json"), "utf8"));
  const newBot = Object.values(botsAfter.apps ?? {}).find((a) => a.name === BOT_NAME) ?? null;

  result.steps.step8 = {
    T1,
    T2,
    diffSeconds: T2Ms ? Number(((T2Ms - T1Ms) / 1000).toFixed(3)) : null,
    welcomeMethod,
    welcomeText,
    cardCreatedAt,
    fallbackInfo,
    newBot: newBot ? { appId: newBot.appId, name: newBot.name, enabled: newBot.enabled, agentId: newBot.target?.agentId, cwd: newBot.target?.cwd } : null,
  };
  result.finishedAt = new Date().toISOString();
  saveJson("part2-steps4to8.json", result);
  console.log("STEP8_DONE:", JSON.stringify(result.steps.step8, null, 2));
} finally {
  clearTimeout(abortTimer);
  await ctx.close();
}
