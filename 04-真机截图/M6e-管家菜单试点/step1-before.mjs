import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

const { chromium } = createRequire("D:/CCSwitch/_iso/ui-probe/package.json")("playwright-core");

const PROFILE_DIR = "D:/CCSwitch/AI-bot/jobs/2026-11-25-multi-bot/effect-test/feishu-web-profile";
const OUT_DIR = "D:/CCSwitch/AI-bot/jobs/2026-11-25-multi-bot/impl/M6e";
const APP_ID = "cli_REDACTED";

const before = {
  capturedAt: new Date().toISOString(),
  appId: APP_ID,
  pages: {},
};

const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
  headless: false,
  viewport: { width: 1200, height: 820 },
  locale: "zh-CN",
});

try {
  const page = ctx.pages()[0] ?? (await ctx.newPage());

  // 1. Version management page (/version) — NEVER visit /baseinfo!
  const versionUrl = `https://open.feishu.cn/app/${APP_ID}/version`;
  await page.goto(versionUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await delay(6000);

  const curUrl = page.url();
  const verBody = await page.locator("body").innerText().catch(() => "");
  if (curUrl.includes("accounts.feishu.cn") || curUrl.includes("/login") || /扫码登录|手机号登录/.test(verBody.slice(0, 800))) {
    await page.screenshot({ path: path.join(OUT_DIR, "01-open-platform-login-required.png") });
    throw new Error(`Open Platform login required! url=${curUrl}`);
  }
  if (curUrl.includes("/baseinfo")) {
    throw new Error(`Safety abort: redirected to /baseinfo! url=${curUrl}`);
  }

  await page.screenshot({ path: path.join(OUT_DIR, "01-before-version.png"), fullPage: true });
  fs.writeFileSync(path.join(OUT_DIR, "01-before-version.txt"), verBody, "utf8");
  before.pages.version = {
    at: new Date().toISOString(),
    url: page.url(),
    screenshot: path.join(OUT_DIR, "01-before-version.png"),
    textFile: path.join(OUT_DIR, "01-before-version.txt"),
    lines: verBody.split("\n").map((s) => s.trim()).filter(Boolean),
  };
  console.log("VERSION_URL:", page.url());
  console.log("VERSION_TEXT_SNIPPET:\n", verBody.slice(0, 1500));

  // 2. Events page (/event)
  const eventUrl = `https://open.feishu.cn/app/${APP_ID}/event`;
  await page.goto(eventUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await delay(5000);
  const eventBody = await page.locator("body").innerText().catch(() => "");
  await page.screenshot({ path: path.join(OUT_DIR, "01-before-events.png"), fullPage: true });
  fs.writeFileSync(path.join(OUT_DIR, "01-before-events.txt"), eventBody, "utf8");

  // Extract event keys matching word.word... pattern
  const eventKeys = [...new Set(eventBody.match(/[a-z][a-z0-9_]*\.[a-z0-9_.]+_v\d+/g) ?? [])];
  // Check if pagination next button is enabled
  const hasPagination = await page.locator('.ud__pagination, [class*="pagination" i]').filter({ visible: true }).count();
  const nextPageBtn = page.locator('button[aria-label*="next" i], .ud__pagination__item-next:not(.ud__pagination__item-disabled), li[title*="下一页"]:not([aria-disabled="true"])').filter({ visible: true });
  const extraPages = [];
  if ((await nextPageBtn.count()) > 0) {
    let pg = 2;
    while (pg <= 5) {
      const enabled = await nextPageBtn.first().isEnabled().catch(() => false);
      if (!enabled) break;
      await nextPageBtn.first().click();
      await delay(2000);
      const pgBody = await page.locator("body").innerText().catch(() => "");
      const pgKeys = [...new Set(pgBody.match(/[a-z][a-z0-9_]*\.[a-z0-9_.]+_v\d+/g) ?? [])];
      await page.screenshot({ path: path.join(OUT_DIR, `01-before-events-p${pg}.png`), fullPage: true });
      fs.writeFileSync(path.join(OUT_DIR, `01-before-events-p${pg}.txt`), pgBody, "utf8");
      extraPages.push({ page: pg, eventKeys: pgKeys });
      for (const k of pgKeys) if (!eventKeys.includes(k)) eventKeys.push(k);
      pg++;
    }
  }

  before.pages.events = {
    at: new Date().toISOString(),
    url: page.url(),
    screenshot: path.join(OUT_DIR, "01-before-events.png"),
    textFile: path.join(OUT_DIR, "01-before-events.txt"),
    subscriptionLongConn: eventBody.includes("长连接"),
    eventKeys,
    hasMenuEvent: eventKeys.includes("application.bot.menu_v6"),
    hasPagination: hasPagination > 0,
    extraPages,
  };
  console.log("EVENTS_SUMMARY:", JSON.stringify(before.pages.events, null, 2));

  // 3. Callbacks tab (?tab=callback or clicking 回调配置)
  const cbTab = page.getByText("回调配置", { exact: true }).filter({ visible: true }).first();
  if ((await cbTab.count()) > 0) {
    await cbTab.click({ timeout: 15_000 });
    await delay(4000);
  } else {
    await page.goto(`https://open.feishu.cn/app/${APP_ID}/event?tab=callback`, {
      waitUntil: "domcontentloaded",
      timeout: 60_000,
    });
    await delay(4000);
  }
  const cbBody = await page.locator("body").innerText().catch(() => "");
  await page.screenshot({ path: path.join(OUT_DIR, "01-before-callbacks.png"), fullPage: true });
  fs.writeFileSync(path.join(OUT_DIR, "01-before-callbacks.txt"), cbBody, "utf8");
  const cbKeys = [...new Set(cbBody.match(/[a-z][a-z0-9_]*\.[a-z0-9_.]+\.[a-z0-9_]+/g) ?? [])];
  before.pages.callbacks = {
    at: new Date().toISOString(),
    url: page.url(),
    screenshot: path.join(OUT_DIR, "01-before-callbacks.png"),
    textFile: path.join(OUT_DIR, "01-before-callbacks.txt"),
    subscriptionLongConn: cbBody.includes("长连接"),
    callbackKeys: cbKeys,
    hasCardActionTrigger: cbBody.includes("card.action.trigger"),
  };
  console.log("CALLBACKS_SUMMARY:", JSON.stringify(before.pages.callbacks, null, 2));

  // 4. Bot page (/bot) -> scroll to 机器人自定义菜单
  await page.goto(`https://open.feishu.cn/app/${APP_ID}/bot`, {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  });
  await delay(5000);
  const menuHeading = page.getByText("机器人自定义菜单", { exact: true }).first();
  if ((await menuHeading.count()) > 0) {
    await menuHeading.scrollIntoViewIfNeeded();
    await delay(1000);
  }
  const botBody = await page.locator("body").innerText().catch(() => "");
  await page.screenshot({ path: path.join(OUT_DIR, "01-before-bot-menu.png"), fullPage: true });
  fs.writeFileSync(path.join(OUT_DIR, "01-before-bot-menu.txt"), botBody, "utf8");
  before.pages.botMenu = {
    at: new Date().toISOString(),
    url: page.url(),
    screenshot: path.join(OUT_DIR, "01-before-bot-menu.png"),
    textFile: path.join(OUT_DIR, "01-before-bot-menu.txt"),
    menuSectionSnippet: botBody.includes("机器人自定义菜单")
      ? botBody.slice(botBody.indexOf("机器人自定义菜单"), botBody.indexOf("机器人自定义菜单") + 1000)
      : botBody.slice(-1000),
  };
  console.log("BOT_MENU_SNIPPET:\n", before.pages.botMenu.menuSectionSnippet);

  before.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(OUT_DIR, "before.json"), JSON.stringify(before, null, 2) + "\n", "utf8");
} finally {
  await ctx.close();
}
