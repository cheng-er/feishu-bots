import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

const { chromium } = createRequire("D:/CCSwitch/_iso/ui-probe/package.json")("playwright-core");

const PROFILE_DIR = "D:/CCSwitch/AI-bot/jobs/2026-11-25-multi-bot/effect-test/feishu-web-profile";
const OUT_DIR = "D:/CCSwitch/AI-bot/jobs/2026-11-25-multi-bot/impl/M6e";
const APP_ID = "cli_REDACTED";
const VERSION_DETAIL_URL = `https://open.feishu.cn/app/${APP_ID}/version/7712780472544054285`;

const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
  headless: false,
  viewport: { width: 1200, height: 820 },
  locale: "zh-CN",
});

try {
  const page = ctx.pages()[0] ?? (await ctx.newPage());

  await page.goto(VERSION_DETAIL_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await delay(5000);
  const detailBody = await page.locator("body").innerText();
  await page.screenshot({ path: path.join(OUT_DIR, "03-version-detail-final.png"), fullPage: true });
  fs.writeFileSync(path.join(OUT_DIR, "03-version-detail-final.txt"), detailBody, "utf8");

  await page.goto(`https://open.feishu.cn/app/${APP_ID}/version`, {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  });
  await page.getByText("版本管理与发布", { exact: false }).first().waitFor({ timeout: 25_000 });
  await delay(2000);
  const listBody = await page.locator("body").innerText();
  await page.screenshot({ path: path.join(OUT_DIR, "03-version-list-after.png"), fullPage: true });
  fs.writeFileSync(path.join(OUT_DIR, "03-version-list-after.txt"), listBody, "utf8");

  const listLines = listBody.split("\n").map((s) => s.trim()).filter(Boolean);
  const published = listBody.includes("1.0.3") && listBody.includes("已发布") && listBody.includes("当前修改均已发布");
  const pendingReview = !published && (listBody.includes("审核中") || listBody.includes("待审核") || detailBody.includes("审核中") || detailBody.includes("待审核"));

  const out = {
    checkedAt: new Date().toISOString(),
    appId: APP_ID,
    versionNumber: "1.0.3",
    detailUrl: VERSION_DETAIL_URL,
    published,
    pendingReview,
    detailLines: detailBody.split("\n").map((s) => s.trim()).filter(Boolean).slice(0, 50),
    listLines: listLines.slice(0, 40),
  };
  fs.writeFileSync(path.join(OUT_DIR, "step3-publish.json"), JSON.stringify(out, null, 2) + "\n", "utf8");
  console.log("STEP3B_RESULT:", JSON.stringify(out, null, 2));
} finally {
  await ctx.close();
}
