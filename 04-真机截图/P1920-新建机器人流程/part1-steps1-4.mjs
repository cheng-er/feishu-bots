import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  OUT_DIR,
  MANAGER_BOT_NAME,
  launchFeishu,
  openMessenger,
  clickSidebarChat,
  verifyRightHeader,
  findFloatingMenuButton,
  saveJson,
} from "./common.mjs";

const result = {
  startedAt: new Date().toISOString(),
  steps: {},
};

const abortTimer = setTimeout(() => {
  console.error("HARD_TIMEOUT_PART1");
  process.exit(1);
}, 150_000);
abortTimer.unref();

const ctx = await launchFeishu();
try {
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await openMessenger(page);

  // Step 1: Enter 飞书Bot DM
  await clickSidebarChat(page, MANAGER_BOT_NAME);
  const header1 = await verifyRightHeader(page, MANAGER_BOT_NAME);
  const step1At = new Date().toISOString();
  await page.screenshot({ path: path.join(OUT_DIR, "01-manager-dm.png") });
  result.steps.step1 = {
    at: step1At,
    header: header1,
    screenshot: path.join(OUT_DIR, "01-manager-dm.png"),
  };
  console.log("STEP1_OK:", step1At, header1);

  // Step 2: Click floating menu 新建机器人
  const btnNew = await findFloatingMenuButton(page, "新建机器人");
  if (!btnNew) throw new Error("Floating menu '新建机器人' not found");

  const prevCardCount = await page.locator(".universal-card-root").count();
  const click2At = new Date().toISOString();
  await page.mouse.click(btnNew.x, btnNew.y);

  // Wait for a new card
  const dl2 = Date.now() + 30_000;
  while (Date.now() < dl2) {
    if ((await page.locator(".universal-card-root").count()) > prevCardCount) break;
    await delay(300);
  }
  await delay(1500);
  if ((await page.locator(".universal-card-root").count()) <= prevCardCount) {
    await page.screenshot({ path: path.join(OUT_DIR, "02-timeout.png") });
    throw new Error("No new card appeared after clicking 新建机器人");
  }

  let latestCard = page.locator(".universal-card-root").last();
  await latestCard.scrollIntoViewIfNeeded();
  let card2Text = await latestCard.innerText();
  let hadUnfinishedBefore = false;

  if (card2Text.includes("没建完")) {
    hadUnfinishedBefore = true;
    await page.screenshot({ path: path.join(OUT_DIR, "02a-existing-unfinished.png") });
    const prevCountReset = await page.locator(".universal-card-root").count();
    await latestCard.getByRole("button", { name: "放弃并重新开始" }).click({ timeout: 10_000 });
    const dlReset = Date.now() + 30_000;
    while (Date.now() < dlReset) {
      const curCount = await page.locator(".universal-card-root").count();
      const txt = await page.locator(".universal-card-root").last().innerText().catch(() => "");
      if (curCount > prevCountReset || txt.includes("第 1/2 步")) break;
      await delay(300);
    }
    await delay(1500);
    latestCard = page.locator(".universal-card-root").last();
    await latestCard.scrollIntoViewIfNeeded();
    card2Text = await latestCard.innerText();
  }

  const step2VisibleAt = new Date().toISOString();
  await page.screenshot({ path: path.join(OUT_DIR, "02-wizard-step1.png") });
  const step1CardSnapshot = await latestCard.evaluate((el) => {
    const inputs = [...el.querySelectorAll("input, textarea")].map((i) => ({
      tag: i.tagName,
      placeholder: i.getAttribute("placeholder"),
      value: i.value,
    }));
    const buttons = [...el.querySelectorAll("button")].map((b) => (b.innerText || "").trim());
    return { text: el.innerText, inputs, buttons };
  });

  result.steps.step2 = {
    clickedAt: click2At,
    visibleAt: step2VisibleAt,
    hadUnfinishedBefore,
    cardText: card2Text,
    snapshot: step1CardSnapshot,
    screenshot: path.join(OUT_DIR, "02-wizard-step1.png"),
  };
  console.log("STEP2_OK:", JSON.stringify(result.steps.step2, null, 2));

  // Step 3: Fill nothing, click 新建机器人 again immediately
  const prevCount3 = await page.locator(".universal-card-root").count();
  const btnNew3 = await findFloatingMenuButton(page, "新建机器人");
  if (!btnNew3) throw new Error("Floating menu '新建机器人' not found in step 3");
  const click3At = new Date().toISOString();
  await page.mouse.click(btnNew3.x, btnNew3.y);

  const dl3 = Date.now() + 30_000;
  while (Date.now() < dl3) {
    if ((await page.locator(".universal-card-root").count()) > prevCount3) break;
    await delay(300);
  }
  await delay(1500);
  if ((await page.locator(".universal-card-root").count()) <= prevCount3) {
    await page.screenshot({ path: path.join(OUT_DIR, "03-timeout.png") });
    throw new Error("Duplicate guard card did not appear in step 3");
  }

  const dupCard = page.locator(".universal-card-root").last();
  await dupCard.scrollIntoViewIfNeeded();
  const dupVisibleAt = new Date().toISOString();
  const dupText = await dupCard.innerText();
  const dupButtons = await dupCard.locator("button").allInnerTexts();
  await page.screenshot({ path: path.join(OUT_DIR, "03-duplicate-prompt.png") });

  result.steps.step3 = {
    clickedAt: click3At,
    visibleAt: dupVisibleAt,
    cardText: dupText,
    buttons: dupButtons,
    screenshot: path.join(OUT_DIR, "03-duplicate-prompt.png"),
  };
  console.log("STEP3_OK:", JSON.stringify(result.steps.step3, null, 2));

  // Step 4: Click 继续 on duplicate prompt card
  const prevCount4 = await page.locator(".universal-card-root").count();
  const click4At = new Date().toISOString();
  await dupCard.getByRole("button", { name: "继续", exact: true }).click({ timeout: 10_000 });

  const dl4 = Date.now() + 30_000;
  while (Date.now() < dl4) {
    if ((await page.locator(".universal-card-root").count()) > prevCount4) break;
    await delay(300);
  }
  await delay(1500);
  if ((await page.locator(".universal-card-root").count()) <= prevCount4) {
    await page.screenshot({ path: path.join(OUT_DIR, "04-timeout.png") });
    throw new Error("Form card did not come back after clicking 继续");
  }

  const resumedCard = page.locator(".universal-card-root").last();
  await resumedCard.scrollIntoViewIfNeeded();
  const step4VisibleAt = new Date().toISOString();
  const resumedText = await resumedCard.innerText();
  await page.screenshot({ path: path.join(OUT_DIR, "04-continue-back-to-step1.png") });

  result.steps.step4 = {
    clickedAt: click4At,
    visibleAt: step4VisibleAt,
    cardText: resumedText,
    screenshot: path.join(OUT_DIR, "04-continue-back-to-step1.png"),
  };
  console.log("STEP4_OK:", JSON.stringify(result.steps.step4, null, 2));

  result.finishedAt = new Date().toISOString();
  saveJson("part1-steps1-4.json", result);
} finally {
  clearTimeout(abortTimer);
  await ctx.close();
}
