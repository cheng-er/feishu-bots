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
  findFloatingMenuButton,
  clearEditorIfNeeded,
  saveJson,
} from "./common.mjs";

const part2 = JSON.parse(fs.readFileSync(path.join(OUT_DIR, "part2-steps4to8.json"), "utf8"));
const NEW_BOT_APP_ID = part2.steps?.step8?.newBot?.appId;
if (!NEW_BOT_APP_ID) throw new Error("Missing newBot.appId in part2-steps4to8.json");

const result = {
  startedAt: new Date().toISOString(),
  newBotAppId: NEW_BOT_APP_ID,
  steps: {},
};

const abortTimer = setTimeout(() => {
  console.error("HARD_TIMEOUT_PART4");
  process.exit(1);
}, 180_000);
abortTimer.unref();

async function waitFloatingMenuButton(page, text, timeoutMs = 20_000) {
  const dl = Date.now() + timeoutMs;
  while (Date.now() < dl) {
    const btn = await findFloatingMenuButton(page, text);
    if (btn) return btn;
    await delay(500);
  }
  throw new Error(`Floating menu '${text}' not found within ${timeoutMs}ms`);
}

async function openMyBotsCard(page) {
  const btn = await waitFloatingMenuButton(page, "我的机器人");
  const prevCards = await page.locator(".universal-card-root").count();
  await page.mouse.click(btn.x, btn.y);
  const dl = Date.now() + 25_000;
  while (Date.now() < dl) {
    if ((await page.locator(".universal-card-root").count()) > prevCards) break;
    await delay(300);
  }
  await delay(1500);
  const card = page.locator(".universal-card-root").last();
  await card.scrollIntoViewIfNeeded();
  return card;
}

async function clickBotActionButton(page, listCard, botName, actionLabel) {
  // Find the button with exact text actionLabel closest AFTER the text node for botName inside listCard
  const targetCoords = await listCard.evaluate(
    (cardEl, { name, label }) => {
      const walker = document.createTreeWalker(cardEl, NodeFilter.SHOW_TEXT);
      let nameY = null;
      while (walker.nextNode()) {
        const t = (walker.currentNode.textContent || "").trim();
        if (t === name || t.includes(name)) {
          const r = walker.currentNode.parentElement.getBoundingClientRect();
          if (r.height > 0) {
            nameY = r.y;
            break;
          }
        }
      }
      if (nameY === null) return { error: `Bot name '${name}' not found in card` };

      const btns = [...cardEl.querySelectorAll("button")].filter((b) => (b.innerText || "").trim() === label);
      const after = btns
        .map((b) => ({ b, r: b.getBoundingClientRect() }))
        .filter((x) => x.r.height > 0 && x.r.y >= nameY - 10)
        .sort((a, b) => a.r.y - b.r.y);

      if (after.length === 0) return { error: `Button '${label}' not found after '${name}'` };
      const chosen = after[0].r;
      return { x: Math.round(chosen.x + chosen.width / 2), y: Math.round(chosen.y + chosen.height / 2), nameY, btnY: chosen.y };
    },
    { name: botName, label: actionLabel }
  );

  if (targetCoords.error) throw new Error(targetCoords.error);
  await page.mouse.click(targetCoords.x, targetCoords.y);
  return targetCoords;
}

const ctx = await launchFeishu();
try {
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await openMessenger(page);

  await clickSidebarChat(page, MANAGER_BOT_NAME);
  await verifyRightHeader(page, MANAGER_BOT_NAME);

  // Step 12: Click 我的机器人, confirm 实测P1920 is in the list
  const click12At = new Date().toISOString();
  let listCard = await openMyBotsCard(page);
  const listText12 = await listCard.innerText();
  if (!listText12.includes(BOT_NAME)) {
    await page.screenshot({ path: path.join(OUT_DIR, "12-missing-bot.png") });
    throw new Error(`Expected '${BOT_NAME}' in 我的机器人 list, got: ${listText12}`);
  }
  await page.screenshot({ path: path.join(OUT_DIR, "12-my-bots-list.png") });
  result.steps.step12 = {
    clickedAt: click12At,
    visibleAt: new Date().toISOString(),
    containsBot: true,
    cardText: listText12,
    screenshot: path.join(OUT_DIR, "12-my-bots-list.png"),
  };
  console.log("STEP12_OK:", JSON.stringify(result.steps.step12, null, 2));

  // Step 13a: Disable ONLY 实测P1920
  const prevDisableCards = await page.locator(".universal-card-root").filter({ hasText: "停用：" }).count();
  await clickBotActionButton(page, listCard, BOT_NAME, "停用");

  const dlDisCard = Date.now() + 20_000;
  while (Date.now() < dlDisCard) {
    if ((await page.locator(".universal-card-root").filter({ hasText: "停用：" }).count()) > prevDisableCards) break;
    await delay(300);
  }
  await delay(1000);
  const disableConfirmCard = page.locator(".universal-card-root").filter({ hasText: "停用：" }).last();
  await disableConfirmCard.scrollIntoViewIfNeeded();
  const disConfirmText = await disableConfirmCard.innerText();
  if (!disConfirmText.includes(BOT_NAME)) {
    await page.screenshot({ path: path.join(OUT_DIR, "13a-wrong-bot-abort.png") });
    throw new Error(`Safety abort: disable confirm card is NOT for ${BOT_NAME}: ${disConfirmText}`);
  }
  await page.screenshot({ path: path.join(OUT_DIR, "13a-disable-confirm.png") });
  await disableConfirmCard.getByRole("button", { name: "确认", exact: true }).click({ timeout: 10_000 });

  const dlDisState = Date.now() + 30_000;
  while (Date.now() < dlDisState) {
    const botsNow = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "bots.v2.json"), "utf8"));
    if (botsNow.apps?.[NEW_BOT_APP_ID]?.enabled === false) break;
    await delay(800);
  }
  const botsAfterDisable = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "bots.v2.json"), "utf8"));
  if (botsAfterDisable.apps?.[NEW_BOT_APP_ID]?.enabled !== false) {
    throw new Error("Bot did not become enabled: false in bots.v2.json");
  }

  // Re-open 我的机器人 to capture disabled state and delete local record
  listCard = await openMyBotsCard(page);
  const listTextDisabled = await listCard.innerText();
  await page.screenshot({ path: path.join(OUT_DIR, "13b-disabled-list.png") });

  // Step 13b: Delete local record of ONLY 实测P1920
  const prevDelCards = await page.locator(".universal-card-root").filter({ hasText: "删除本地记录：" }).count();
  await clickBotActionButton(page, listCard, BOT_NAME, "删除本地记录");

  const dlDelCard = Date.now() + 20_000;
  while (Date.now() < dlDelCard) {
    if ((await page.locator(".universal-card-root").filter({ hasText: "删除本地记录：" }).count()) > prevDelCards) break;
    await delay(300);
  }
  await delay(1000);
  const delConfirmCard = page.locator(".universal-card-root").filter({ hasText: "删除本地记录：" }).last();
  await delConfirmCard.scrollIntoViewIfNeeded();
  const delConfirmText = await delConfirmCard.innerText();
  if (!delConfirmText.includes(BOT_NAME)) {
    await page.screenshot({ path: path.join(OUT_DIR, "13c-wrong-bot-abort.png") });
    throw new Error(`Safety abort: delete confirm card is NOT for ${BOT_NAME}: ${delConfirmText}`);
  }
  await page.screenshot({ path: path.join(OUT_DIR, "13c-delete-confirm.png") });
  await delConfirmCard.getByRole("button", { name: "确认", exact: true }).click({ timeout: 10_000 });

  const dlDelState = Date.now() + 30_000;
  while (Date.now() < dlDelState) {
    const botsNow = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "bots.v2.json"), "utf8"));
    if (!botsNow.apps?.[NEW_BOT_APP_ID]) break;
    await delay(800);
  }
  const botsAfterDelete = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "bots.v2.json"), "utf8"));
  if (botsAfterDelete.apps?.[NEW_BOT_APP_ID]) {
    throw new Error("Bot still present in bots.v2.json after delete");
  }

  // Re-open 我的机器人 to confirm removal
  const finalListCard = await openMyBotsCard(page);
  const finalListText = await finalListCard.innerText();
  await page.screenshot({ path: path.join(OUT_DIR, "13d-after-delete-list.png") });
  await clearEditorIfNeeded(page);

  result.steps.step13 = {
    disabledAt: new Date().toISOString(),
    listTextDisabled,
    delConfirmText,
    deletedAt: new Date().toISOString(),
    remainingAppIds: Object.keys(botsAfterDelete.apps ?? {}),
    finalListText,
    screenshots: [
      path.join(OUT_DIR, "13a-disable-confirm.png"),
      path.join(OUT_DIR, "13b-disabled-list.png"),
      path.join(OUT_DIR, "13c-delete-confirm.png"),
      path.join(OUT_DIR, "13d-after-delete-list.png"),
    ],
  };
  result.finishedAt = new Date().toISOString();
  saveJson("part4-steps12-13.json", result);
  console.log("STEP13_OK:", JSON.stringify(result.steps.step13, null, 2));
} finally {
  clearTimeout(abortTimer);
  await ctx.close();
}
