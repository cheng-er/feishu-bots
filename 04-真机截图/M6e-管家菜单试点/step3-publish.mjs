import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

const { chromium } = createRequire("D:/CCSwitch/_iso/ui-probe/package.json")("playwright-core");

const PROFILE_DIR = "D:/CCSwitch/AI-bot/jobs/2026-11-25-multi-bot/effect-test/feishu-web-profile";
const OUT_DIR = "D:/CCSwitch/AI-bot/jobs/2026-11-25-multi-bot/impl/M6e";
const APP_ID = "cli_REDACTED";

const result = {
  startedAt: new Date().toISOString(),
  appId: APP_ID,
};

const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
  headless: false,
  viewport: { width: 1200, height: 820 },
  locale: "zh-CN",
});

try {
  const page = ctx.pages()[0] ?? (await ctx.newPage());

  await page.goto(`https://open.feishu.cn/app/${APP_ID}/version`, {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  });
  await page.getByRole("button", { name: "创建版本" }).first().waitFor({ timeout: 30_000 });
  await delay(1500);
  if (page.url().includes("/baseinfo")) throw new Error("Safety abort: /baseinfo");

  const listBeforeText = await page.locator("body").innerText();
  await page.screenshot({ path: path.join(OUT_DIR, "03-version-before-create.png"), fullPage: true });
  fs.writeFileSync(path.join(OUT_DIR, "03-version-before-create.txt"), listBeforeText, "utf8");

  // Click 创建版本
  await page.getByRole("button", { name: "创建版本" }).first().click({ timeout: 15_000 });
  await page.getByText("应用版本号", { exact: false }).first().waitFor({ timeout: 25_000 });
  await delay(1500);

  const formBody = await page.locator("body").innerText();
  await page.screenshot({ path: path.join(OUT_DIR, "03-create-version-form.png"), fullPage: true });
  fs.writeFileSync(path.join(OUT_DIR, "03-create-version-form.txt"), formBody, "utf8");

  const formExemptNotice = formBody.includes("本次发布免审核");
  const versionInput = page.locator('input:not([placeholder*="文档关键词"])').filter({ visible: true }).first();
  let versionNumber = (await versionInput.inputValue().catch(() => "")).trim();
  if (!/^\d+\.\d+\.\d+/.test(versionNumber)) {
    versionNumber = "1.0.3";
    await versionInput.fill(versionNumber);
  }
  console.log("CREATE_VERSION_NUM:", versionNumber, "FORM_EXEMPT_NOTICE:", formExemptNotice);

  // Fill 更新说明 (textarea)
  const descBox = page.locator("textarea").filter({ visible: true }).first();
  await descBox.waitFor({ timeout: 15_000 });
  const releaseNote = "M6e：上线管家私聊悬浮菜单（新建机器人 new_bot、我的机器人 list_bots），新增事件订阅 application.bot.menu_v6。";
  await descBox.fill(releaseNote);
  await delay(800);

  // Click 保存
  const saveBtn = page.getByRole("button", { name: "保存" }).filter({ visible: true }).first();
  await saveBtn.click({ timeout: 15_000 });
  await delay(4000);

  const savedBody = await page.locator("body").innerText();
  await page.screenshot({ path: path.join(OUT_DIR, "03-version-saved.png"), fullPage: true });
  fs.writeFileSync(path.join(OUT_DIR, "03-version-saved.txt"), savedBody, "utf8");
  console.log("SAVED_URL:", page.url());

  // Click 确认发布 / 申请线上发布 / 提交审核 (NEVER click admin approve!)
  const submitAt = new Date().toISOString();
  const submitBtn = page
    .locator("button")
    .filter({ hasText: /^(确认发布|申请线上发布|提交发布|确认提交|申请发布)$/ })
    .filter({ visible: true })
    .last();

  if ((await submitBtn.count()) > 0) {
    const label = (await submitBtn.innerText()).trim();
    console.log("CLICKING_PUBLISH_BTN:", label);
    await submitBtn.click({ timeout: 15_000 });
    await delay(2500);
    // Check if a second confirmation modal popped up
    const secondConfirm = page
      .locator('[role="dialog"] button, .ud__modal button')
      .filter({ hasText: /^(确认发布|确认|确定|提交)$/ })
      .filter({ visible: true })
      .last();
    if ((await secondConfirm.count()) > 0) {
      const label2 = (await secondConfirm.innerText()).trim();
      console.log("CLICKING_SECOND_CONFIRM:", label2);
      await secondConfirm.click({ timeout: 10_000 });
      await delay(2000);
    }
  } else {
    console.log("NO_PUBLISH_BTN_IMMEDIATELY_VISIBLE");
  }

  // Wait up to 45s to see whether it becomes 已发布 or enters 审核中
  const detailUrl = page.url();
  let published = false;
  let pendingReview = false;
  let detailBody = "";
  const pollStart = Date.now();
  while (Date.now() - pollStart < 45_000) {
    detailBody = await page.locator("body").innerText().catch(() => "");
    if (detailBody.includes("已发布") && !detailBody.includes("版本发布后，当前修改方可生效")) {
      published = true;
      break;
    }
    if (detailBody.includes("审核中") || detailBody.includes("待审核")) {
      pendingReview = true;
      // Wait a bit in case auto-approval finishes within 10s
      if (Date.now() - pollStart > 15_000) break;
    }
    await delay(2000);
    await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
    await delay(2000);
  }
  const settledAt = new Date().toISOString();

  await page.screenshot({ path: path.join(OUT_DIR, "03-version-detail-final.png"), fullPage: true });
  fs.writeFileSync(path.join(OUT_DIR, "03-version-detail-final.txt"), detailBody, "utf8");

  // Also check /version list page
  await page.goto(`https://open.feishu.cn/app/${APP_ID}/version`, {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  });
  await delay(4000);
  const listAfterText = await page.locator("body").innerText();
  await page.screenshot({ path: path.join(OUT_DIR, "03-version-list-after.png"), fullPage: true });
  fs.writeFileSync(path.join(OUT_DIR, "03-version-list-after.txt"), listAfterText, "utf8");

  const listShowsPublished =
    listAfterText.includes(versionNumber) &&
    listAfterText.includes("已发布") &&
    listAfterText.includes("当前修改均已发布");

  result.versionNumber = versionNumber;
  result.releaseNote = releaseNote;
  result.formExemptNotice = formExemptNotice;
  result.detailUrl = detailUrl;
  result.submittedAt = submitAt;
  result.settledAt = settledAt;
  result.published = published || listShowsPublished;
  result.pendingReview = !result.published && (pendingReview || listAfterText.includes("审核中") || listAfterText.includes("待审核"));
  result.listAfterLines = listAfterText.split("\n").map((s) => s.trim()).filter(Boolean).slice(0, 40);
  result.finishedAt = new Date().toISOString();

  fs.writeFileSync(path.join(OUT_DIR, "step3-publish.json"), JSON.stringify(result, null, 2) + "\n", "utf8");
  console.log("STEP3_PUBLISH_RESULT:", JSON.stringify(result, null, 2));
} finally {
  await ctx.close();
}
