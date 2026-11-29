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
const OPERATION_ID = "b1b6cc18-e285-408a-8c24-1cc8292af538";

const trunc = (v) => (typeof v === "string" && v.length > 12 ? `${v.slice(0, 8)}...${v.slice(-4)}` : v);

// Safety check: confirm existing operation is still awaiting_confirmation and no pilot app exists yet
const botsBefore = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "bots.v2.json"), "utf8"));
if (Object.values(botsBefore.apps ?? {}).some((a) => a.name === PILOT_NAME)) {
  throw new Error(`Pilot '${PILOT_NAME}' already exists in bots.v2.json!`);
}
const opsBefore = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "bot-operations.v1.json"), "utf8"));
const op = opsBefore.operations?.[OPERATION_ID];
if (!op || op.phase !== "awaiting_confirmation") {
  throw new Error(`Expected operation ${OPERATION_ID} in awaiting_confirmation, got ${op?.phase}`);
}

const result = {
  operationId: OPERATION_ID,
  pilotName: PILOT_NAME,
  directoryKey: op.directoryKey,
  expectedCwd: op.cwd,
  provider: op.provider,
  model: op.model,
  thinkingOptionId: op.thinkingOptionId,
  modeId: op.modeId,
  // Carry forward exact wizard timings captured in step5-pilot-e2e.mjs run 2
  timings: {
    menuToStep1Ms: 4143,
    step1ToStep2Ms: 6191,
    step2ToStep3Ms: 5174,
    submitClickedAt: "2026-11-27T09:45:52.123Z",
    firstFeedbackAt: "2026-11-27T09:45:54.121Z",
    firstFeedbackKind: "正在核对所选配置。",
    submitToFirstFeedbackMs: 1998,
    confirmCardVisibleAt: "2026-11-27T09:45:57.925Z",
    submitToConfirmCardMs: 5802,
  },
  steps: {
    directoryChoice: { selected: "M6e 试点（临时）", visibleOpts: ["M6e 试点（临时）", "自动新建"] },
    providerChoice: { selected: "Antigravity", visibleOpts: ["Claude", "Codex", "OpenCode", "Antigravity", "终端 Claude", "Grok"] },
    step2Text: "新建机器人 / Gemini 4 Neon",
    step3Text: "新建机器人 / High / Full access",
  },
};

const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
  headless: false,
  viewport: { width: 1200, height: 820 },
  locale: "zh-CN",
});

async function clickSidebarChat(page, exactTitle) {
  for (let attempt = 0; attempt < 25; attempt++) {
    const found = await page.evaluate((target) => {
      const items = [...document.querySelectorAll(".a11y_feed_card_item, [class*='feedCard' i], [class*='feed-card' i]")];
      for (const it of items) {
        const r = it.getBoundingClientRect();
        if (r.x > 100 && r.x < 520 && r.height > 20) {
          const lines = (it.innerText || "").split("\n").map((s) => s.trim()).filter(Boolean);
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
      return r.x > 550 && r.y > 580 && r.y < 810 && r.width > 30 && r.width < 260 && r.height > 16 && r.height < 60 && el.textContent?.trim() === target;
    });
    if (els.length === 0) return null;
    els.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
    const r = els[0].getBoundingClientRect();
    return { text: target, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }, text);
}

try {
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page.goto("https://www.feishu.cn/messenger/", { waitUntil: "domcontentloaded", timeout: 60_000 });
  await delay(7000);

  await clickSidebarChat(page, MANAGER_BOT_NAME);
  await verifyRightHeader(page, MANAGER_BOT_NAME);

  // Click 确认创建 on the EXISTING confirmation card
  const linkClickAt = Date.now();
  const popupPromise = ctx.waitForEvent("page", { timeout: 25_000 });
  const confirmBtn = page.getByRole("button", { name: "确认创建", exact: true }).filter({ visible: true }).last();
  await confirmBtn.scrollIntoViewIfNeeded();
  await confirmBtn.click({ timeout: 15_000 });
  const popup = await popupPromise;
  await popup.waitForLoadState("domcontentloaded", { timeout: 60_000 });

  // Step A: 立即创建
  await popup.getByText("立即创建", { exact: true }).filter({ visible: true }).last().waitFor({ timeout: 60_000 });
  const platformFormAt = Date.now();
  await delay(800);
  await popup.getByText("立即创建", { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });

  // Step B: Safety dialog (继续创建)
  const safetyBtn = popup.getByText("继续创建", { exact: true }).filter({ visible: true }).last();
  const extraCreateBtn = popup.getByRole("button", { name: "创建", exact: true }).filter({ visible: true }).last();
  const successText = popup.getByText("创建成功", { exact: true }).filter({ visible: true }).last();

  await Promise.race([
    safetyBtn.waitFor({ timeout: 30_000 }),
    extraCreateBtn.waitFor({ timeout: 30_000 }),
    successText.waitFor({ timeout: 30_000 }),
  ]);

  let continueClickAt = null;
  if (await safetyBtn.isVisible().catch(() => false)) {
    await delay(600);
    await popup.screenshot({ path: path.join(OUT_DIR, "05f-platform-safety.png") });
    continueClickAt = Date.now();
    await safetyBtn.click({ timeout: 15_000 });
    await delay(1500);
  }

  // Step C: Extra config confirmation page ("确认后，将自动添加以下配置" -> button "创建")
  let extraConfirmClickAt = null;
  const extraHeading = popup.getByText("确认后，将自动添加以下配置", { exact: false }).filter({ visible: true }).first();
  await Promise.race([
    extraHeading.waitFor({ timeout: 30_000 }),
    successText.waitFor({ timeout: 30_000 }),
  ]);
  if (await extraHeading.isVisible().catch(() => false)) {
    await delay(600);
    await popup.screenshot({ path: path.join(OUT_DIR, "05f2-platform-extra-config.png") });
    extraConfirmClickAt = Date.now();
    await popup.getByRole("button", { name: "创建", exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
    console.log("CLICKED_EXTRA_CONFIG_CREATE_AT:", new Date(extraConfirmClickAt).toISOString());
  }

  // Step D: Wait for 创建成功
  await successText.waitFor({ timeout: 120_000 });
  const platformSuccessAt = Date.now();
  await delay(1000);
  await popup.screenshot({ path: path.join(OUT_DIR, "05g-platform-success.png") });
  const popupSuccessBody = await popup.locator("body").innerText().catch(() => "");
  fs.writeFileSync(path.join(OUT_DIR, "05g-platform-success.txt"), popupSuccessBody, "utf8");
  await popup.close().catch(() => {});

  result.timings.linkClickedAt = new Date(linkClickAt).toISOString();
  result.timings.platformFormAt = new Date(platformFormAt).toISOString();
  result.timings.continueClickedAt = continueClickAt ? new Date(continueClickAt).toISOString() : null;
  result.timings.extraConfirmClickedAt = extraConfirmClickAt ? new Date(extraConfirmClickAt).toISOString() : null;
  result.timings.platformSuccessAt = new Date(platformSuccessAt).toISOString();
  result.timings.linkToPlatformSuccessMs = platformSuccessAt - linkClickAt;
  console.log("PLATFORM_SUCCESS_OK:", JSON.stringify({
    platformSuccessAt: result.timings.platformSuccessAt,
    linkToPlatformSuccessMs: result.timings.linkToPlatformSuccessMs,
  }));

  // ===== Back to messenger page: wait for 机器人已创建。 =====
  await page.bringToFront();
  await page.getByText("机器人已创建。", { exact: true }).filter({ visible: true }).last().waitFor({ timeout: 120_000 });
  const cardCreatedAt = Date.now();
  await delay(1500);
  await page.screenshot({ path: path.join(OUT_DIR, "05h-card-created.png") });

  result.timings.cardCreatedAt = new Date(cardCreatedAt).toISOString();
  result.timings.platformSuccessToCardCreatedMs = cardCreatedAt - platformSuccessAt;

  // Read bots.v2.json (read-only!)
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

  // ===== Open pilot DM -> verify welcome -> send 1 test message -> verify reply =====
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

  // Wait for pilot reply in apps/<pilotAppId>/state.json
  const pilotStatePath = path.join(DATA_DIR, "apps", pilotEntry.appId, "state.json");
  let pilotJob = null;
  const replyDeadline = Date.now() + 180_000;
  while (Date.now() < replyDeadline) {
    if (fs.existsSync(pilotStatePath)) {
      const pst = JSON.parse(fs.readFileSync(pilotStatePath, "utf8"));
      const match = (pst.jobs ?? []).find(
        (j) => j.text?.includes("M6E-PILOT-OK") && (j.reply?.state === "sent" || j.reply?.state === "failed")
      );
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
  console.log("STEP5B_ALL_OK");
} finally {
  await ctx.close();
}
