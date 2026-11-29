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

const step5 = JSON.parse(fs.readFileSync(path.join(OUT_DIR, "step5-pilot-e2e.json"), "utf8"));
const PILOT_APP_ID = step5.pilot?.appId;
if (!PILOT_APP_ID) throw new Error("Missing pilot.appId in step5-pilot-e2e.json");

const result = {
  startedAt: new Date().toISOString(),
  pilotName: PILOT_NAME,
  pilotAppId: PILOT_APP_ID,
};

const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
  headless: false,
  viewport: { width: 1200, height: 820 },
  locale: "zh-CN",
});

async function clickSidebarChat(page, exactTitle) {
  for (let attempt = 0; attempt < 15; attempt++) {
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
    await delay(1500);
  }
  throw new Error(`Sidebar chat '${exactTitle}' not found`);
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

async function openListCard(page) {
  const btnList = await findFloatingMenuButton(page, "我的机器人");
  if (!btnList) throw new Error("Floating menu '我的机器人' not found");
  const prevCards = await page.locator(".universal-card-root").count();
  await page.mouse.click(btnList.x, btnList.y);
  const dl = Date.now() + 25_000;
  while (Date.now() < dl) {
    if ((await page.locator(".universal-card-root").count()) > prevCards) {
      await delay(1500);
      return page.locator(".universal-card-root").last();
    }
    await delay(400);
  }
  throw new Error("Timed out waiting for 我的机器人 list card");
}

try {
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page.goto("https://www.feishu.cn/messenger/", { waitUntil: "domcontentloaded", timeout: 60_000 });
  await delay(7000);

  await clickSidebarChat(page, MANAGER_BOT_NAME);

  // 1. Open 我的机器人 and disable pilot (wait properly for 二次确认 card!)
  let listCard = await openListCard(page);
  await listCard.scrollIntoViewIfNeeded();
  const disableBtn = listCard.getByText("停用", { exact: true }).filter({ visible: true }).last();
  if ((await disableBtn.count()) > 0) {
    const prevDisableConfirmCount = await page.locator(".universal-card-root").filter({ hasText: "停用：" }).count();
    await disableBtn.click({ timeout: 10_000 });

    // Wait up to 20s for the new 二次确认 card ("停用：管家试点-...")
    const dlCard = Date.now() + 20_000;
    while (Date.now() < dlCard) {
      if ((await page.locator(".universal-card-root").filter({ hasText: "停用：" }).count()) > prevDisableConfirmCount) break;
      const botsQuick = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "bots.v2.json"), "utf8"));
      if (botsQuick.apps?.[PILOT_APP_ID]?.enabled === false) break;
      await delay(400);
    }
    await delay(1000);
    const confirmCard = page.locator(".universal-card-root").filter({ hasText: "停用：" }).last();
    if ((await confirmCard.count()) > 0) {
      await confirmCard.scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(OUT_DIR, "06a-disable-confirm-card.png") });
      await confirmCard.getByText("确认", { exact: true }).filter({ visible: true }).last().click({ timeout: 10_000 });
      await delay(2000);
    }
  }

  // Wait for bots.v2.json enabled === false
  const dlDisable = Date.now() + 30_000;
  while (Date.now() < dlDisable) {
    const botsNow = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "bots.v2.json"), "utf8"));
    if (botsNow.apps?.[PILOT_APP_ID]?.enabled === false) break;
    await delay(1000);
  }
  const botsAfterDisable = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "bots.v2.json"), "utf8"));
  result.disabledAt = new Date().toISOString();
  result.enabledAfterDisable = botsAfterDisable.apps?.[PILOT_APP_ID]?.enabled ?? null;
  if (result.enabledAfterDisable !== false) {
    await page.screenshot({ path: path.join(OUT_DIR, "06a-disable-failed.png") });
    throw new Error(`Pilot did not become disabled in bots.v2.json: enabled=${result.enabledAfterDisable}`);
  }

  // Re-open 我的机器人 to verify disabled status & click 删除本地记录
  listCard = await openListCard(page);
  await listCard.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(OUT_DIR, "06a-pilot-disabled-in-list.png") });
  result.listTextWhenDisabled = await listCard.innerText();
  console.log("LIST_WHEN_DISABLED:", JSON.stringify(result.listTextWhenDisabled));

  // 2. Click 删除本地记录 -> wait for 二次确认 card ("删除本地记录：") -> click 确认
  const prevDelConfirmCount = await page.locator(".universal-card-root").filter({ hasText: "删除本地记录：" }).count();
  await listCard.getByText("删除本地记录", { exact: true }).filter({ visible: true }).last().click({ timeout: 10_000 });
  const dlDelCard = Date.now() + 20_000;
  while (Date.now() < dlDelCard) {
    if ((await page.locator(".universal-card-root").filter({ hasText: "删除本地记录：" }).count()) > prevDelConfirmCount) break;
    await delay(400);
  }
  await delay(1000);
  const delConfirmCard = page.locator(".universal-card-root").filter({ hasText: "删除本地记录：" }).last();
  await delConfirmCard.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(OUT_DIR, "06b-delete-confirm-card.png") });
  result.deleteConfirmCardText = await delConfirmCard.innerText();

  await delConfirmCard.getByText("确认", { exact: true }).filter({ visible: true }).last().click({ timeout: 10_000 });

  // Wait for bots.v2.json to no longer contain PILOT_APP_ID
  const dlDeleted = Date.now() + 30_000;
  while (Date.now() < dlDeleted) {
    const botsNow = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "bots.v2.json"), "utf8"));
    if (!botsNow.apps?.[PILOT_APP_ID]) break;
    await delay(1000);
  }
  const botsAfterDelete = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "bots.v2.json"), "utf8"));
  result.deletedAt = new Date().toISOString();
  result.pilotStillInCatalog = Boolean(botsAfterDelete.apps?.[PILOT_APP_ID]);
  result.remainingCatalogAppIds = Object.keys(botsAfterDelete.apps ?? {});
  if (result.pilotStillInCatalog) {
    await page.screenshot({ path: path.join(OUT_DIR, "06b-delete-failed.png") });
    throw new Error("Pilot still present in bots.v2.json after confirming delete!");
  }

  // Re-open 我的机器人 to screenshot empty list again
  const finalListCard = await openListCard(page);
  await finalListCard.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(OUT_DIR, "06c-list-after-delete.png") });
  result.listTextAfterDelete = await finalListCard.innerText();

  // 3. Read-only check of 「程环宇」 bound group (NO messages!)
  await clickSidebarChat(page, "程环宇");
  await delay(2000);
  await page.screenshot({ path: path.join(OUT_DIR, "06d-bound-group-final-readonly.png") });
  const grpBody = await page.locator("body").innerText();
  const stateNow = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "state.json"), "utf8"));
  result.boundGroupReadonly = {
    checkedAt: new Date().toISOString(),
    sentAnyMessage: false,
    showsBot: grpBody.includes("飞书Bot"),
    bindingsCount: (stateNow.bindings ?? []).length,
    screenshot: path.join(OUT_DIR, "06d-bound-group-final-readonly.png"),
  };

  result.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(OUT_DIR, "step6-pilot-cleanup.json"), JSON.stringify(result, null, 2) + "\n", "utf8");
  console.log("STEP6_CLEANUP_OK:", JSON.stringify(result, null, 2));
} finally {
  await ctx.close();
}
