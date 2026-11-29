import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

const { chromium } = createRequire("D:/CCSwitch/_iso/ui-probe/package.json")("playwright-core");

const PROFILE_DIR = "D:/CCSwitch/AI-bot/jobs/2026-11-25-multi-bot/effect-test/feishu-web-profile";
const OUT_DIR = "D:/CCSwitch/AI-bot/jobs/2026-11-25-multi-bot/impl/M6e";
const BOT_NAME = "飞书Bot";

const result = {
  startedAt: new Date().toISOString(),
};

const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
  headless: false,
  viewport: { width: 1200, height: 820 },
  locale: "zh-CN",
});

async function openManagerDm(page) {
  await page.goto("https://www.feishu.cn/messenger/", {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  });
  await delay(7000);

  // Locate 飞书Bot in sidebar (now at top since M6d DM!)
  const sidebarBot = await page.evaluate(() => {
    const items = [...document.querySelectorAll(".a11y_feed_card_item, [class*='feedCard' i], [class*='feed-card' i]")];
    for (const it of items) {
      const r = it.getBoundingClientRect();
      if (r.x > 100 && r.x < 520 && r.height > 20) {
        const firstLine = (it.innerText || "").split("\n").map((s) => s.trim()).filter(Boolean)[0] || "";
        if (firstLine === "飞书Bot" || firstLine.startsWith("飞书Bot ")) {
          return { firstLine, cx: r.x + r.width / 2, cy: r.y + r.height / 2 };
        }
      }
    }
    return null;
  });
  if (sidebarBot) {
    await page.mouse.click(sidebarBot.cx, sidebarBot.cy);
    await delay(3000);
  } else {
    // Fallback: open 程环宇 -> click bot avatar -> 发送消息
    await page.getByText("程环宇", { exact: true }).first().click({ timeout: 20_000 });
    await delay(3000);
    const botLabels = page.getByText(BOT_NAME, { exact: true }).filter({ visible: true });
    const cnt = await botLabels.count();
    for (let i = cnt - 1; i >= 0; i--) {
      const box = await botLabels.nth(i).boundingBox();
      if (box && box.x > 600 && box.y > 100 && box.y < 700) {
        await page.mouse.click(box.x - 26, box.y + 8);
        await delay(3000);
        break;
      }
    }
    await page.locator(".larklet-modal-container").getByText("发送消息", { exact: true }).filter({ visible: true }).first().click({ timeout: 10_000 });
    await delay(3000);
  }

  // Verify header is 飞书Bot and NOT forbidden chats
  const headerItems = await page.evaluate(() => {
    const els = [...document.querySelectorAll("*")].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.x > 580 && r.y >= 40 && r.y <= 130 && r.width > 0 && r.height > 0 && el.children.length === 0;
    });
    return els.map((e) => e.textContent?.trim()).filter(Boolean);
  });
  const headerSummary = [...new Set(headerItems)].join(" | ").slice(0, 300);
  if (!headerSummary.includes(BOT_NAME) || headerSummary.includes("程环宇") || /问答|编码|助理|资讯/.test(headerSummary)) {
    throw new Error(`Safety abort: header is not 飞书Bot DM: ${headerSummary}`);
  }
  return headerSummary;
}

async function getRightPaneText(page) {
  return page.evaluate(() => {
    const els = [...document.querySelectorAll("*")].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.x > 580 && r.y > 100 && r.y < 750 && r.width > 0 && r.height > 0 && el.children.length === 0;
    });
    return els.map((e) => e.textContent?.trim()).filter(Boolean).join("\n");
  });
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

try {
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  let headerSummary = await openManagerDm(page);

  // Wait up to 5.5 minutes (refreshing every 25s) for both floating menus to appear
  const waitDeadline = Date.now() + 330_000;
  let btnList = null;
  let btnNew = null;
  let pollAttempt = 0;
  while (Date.now() < waitDeadline) {
    pollAttempt++;
    btnList = await findFloatingMenuButton(page, "我的机器人");
    btnNew = await findFloatingMenuButton(page, "新建机器人");
    console.log(`MENU_POLL_${pollAttempt} (${new Date().toISOString()}):`, JSON.stringify({ btnList, btnNew }));
    if (btnList && btnNew) break;
    await delay(25_000);
    headerSummary = await openManagerDm(page);
  }

  result.headerSummary = headerSummary;
  result.pollAttempts = pollAttempt;
  result.menusVisibleAt = btnList && btnNew ? new Date().toISOString() : null;
  result.btnList = btnList;
  result.btnNew = btnNew;

  await page.screenshot({ path: path.join(OUT_DIR, "04a-menus-visible.png") });
  if (!btnList || !btnNew) {
    fs.writeFileSync(path.join(OUT_DIR, "step4-verify-menus.json"), JSON.stringify(result, null, 2) + "\n", "utf8");
    throw new Error("Menus did not appear within 5.5 minutes");
  }

  // 4b: Click 我的机器人 (list_bots)
  const cardsBeforeList = await page.locator(".universal-card-root, [class*='card-wrapper' i]").count();
  const textBeforeList = await getRightPaneText(page);
  const clickListAt = Date.now();
  await page.mouse.click(btnList.x, btnList.y);
  let listCardText = "";
  let listCardVisibleMs = null;
  while (Date.now() - clickListAt < 25_000) {
    const cardsNow = await page.locator(".universal-card-root, [class*='card-wrapper' i]").count();
    const txtNow = await getRightPaneText(page);
    if (cardsNow > cardsBeforeList || txtNow.length > textBeforeList.length + 10) {
      listCardVisibleMs = Date.now() - clickListAt;
      await delay(1500);
      const lastCard = page.locator(".universal-card-root").last();
      listCardText = (await lastCard.count()) > 0 ? await lastCard.innerText().catch(() => "") : (await getRightPaneText(page)).slice(-600);
      break;
    }
    await delay(500);
  }
  await page.screenshot({ path: path.join(OUT_DIR, "04b-menu-list-bots.png") });
  result.listBots = {
    clickedAt: new Date(clickListAt).toISOString(),
    visibleMs: listCardVisibleMs,
    cardText: listCardText,
    screenshot: path.join(OUT_DIR, "04b-menu-list-bots.png"),
  };
  console.log("STEP4_LIST_BOTS:", JSON.stringify(result.listBots, null, 2));

  // 4c: Click 新建机器人 (new_bot)
  btnNew = await findFloatingMenuButton(page, "新建机器人");
  const cardsBeforeNew = await page.locator(".universal-card-root, [class*='card-wrapper' i]").count();
  const textBeforeNew = await getRightPaneText(page);
  const clickNewAt = Date.now();
  await page.mouse.click(btnNew.x, btnNew.y);
  let newCardText = "";
  let newCardVisibleMs = null;
  while (Date.now() - clickNewAt < 25_000) {
    const cardsNow = await page.locator(".universal-card-root, [class*='card-wrapper' i]").count();
    const txtNow = await getRightPaneText(page);
    if (cardsNow > cardsBeforeNew || txtNow.length > textBeforeNew.length + 10) {
      newCardVisibleMs = Date.now() - clickNewAt;
      await delay(1500);
      const lastCard = page.locator(".universal-card-root").last();
      newCardText = (await lastCard.count()) > 0 ? await lastCard.innerText().catch(() => "") : (await getRightPaneText(page)).slice(-600);
      break;
    }
    await delay(500);
  }
  await page.screenshot({ path: path.join(OUT_DIR, "04c-menu-new-bot.png") });
  result.newBot = {
    clickedAt: new Date(clickNewAt).toISOString(),
    visibleMs: newCardVisibleMs,
    cardText: newCardText,
    screenshot: path.join(OUT_DIR, "04c-menu-new-bot.png"),
  };
  console.log("STEP4_NEW_BOT:", JSON.stringify(result.newBot, null, 2));

  // 4d: Send a normal DM message and verify response (and ensure input cleared after)
  const dmEditor = page.locator('[contenteditable="true"]').filter({ visible: true }).last();
  await dmEditor.waitFor({ timeout: 20_000 });
  const draft = (await dmEditor.innerText()).replace(/[\u200b\u200c\ufeff]/g, "").trim();
  if (draft) {
    await dmEditor.click();
    await page.keyboard.press("Control+A");
    await page.keyboard.press("Backspace");
    await delay(300);
  }

  const dmText = "M6e 菜单发布后私聊核对";
  await dmEditor.click();
  await page.keyboard.insertText(dmText);
  const sentDmAt = new Date().toISOString();
  await page.keyboard.press("Enter");
  await delay(18_000);
  await page.screenshot({ path: path.join(OUT_DIR, "04d-normal-dm.png") });

  const rightAfterDm = await getRightPaneText(page);
  const idx = rightAfterDm.lastIndexOf(dmText);
  const dmReplyTail = idx >= 0 ? rightAfterDm.slice(idx, idx + 800) : rightAfterDm.slice(-600);

  // Confirm editor is empty
  const draftAfter = (await dmEditor.innerText()).replace(/[\u200b\u200c\ufeff]/g, "").trim();
  if (draftAfter) {
    await dmEditor.click();
    await page.keyboard.press("Control+A");
    await page.keyboard.press("Backspace");
  }

  result.normalDm = {
    sentAt: sentDmAt,
    observedAt: new Date().toISOString(),
    textSent: dmText,
    tailAfterSent: dmReplyTail,
    screenshot: path.join(OUT_DIR, "04d-normal-dm.png"),
  };
  result.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(OUT_DIR, "step4-verify-menus.json"), JSON.stringify(result, null, 2) + "\n", "utf8");
  console.log("STEP4_ALL_OK:", JSON.stringify(result, null, 2));
} finally {
  await ctx.close();
}
