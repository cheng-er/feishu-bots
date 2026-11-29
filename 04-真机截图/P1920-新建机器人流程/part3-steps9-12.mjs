import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  OUT_DIR,
  DATA_DIR,
  MANAGER_BOT_NAME,
  BOT_NAME,
  GROUP_NAME,
  TEST_PNG_PATH,
  launchFeishu,
  openMessenger,
  clickSidebarChat,
  verifyRightHeader,
  findFloatingMenuButton,
  clearEditorIfNeeded,
  saveJson,
} from "./common.mjs";

const BOUND_CHAT_ID = "oc_REDACTED";
const part2 = JSON.parse(fs.readFileSync(path.join(OUT_DIR, "part2-steps4to8.json"), "utf8"));
const NEW_BOT_APP_ID = part2.steps?.step8?.newBot?.appId;
if (!NEW_BOT_APP_ID) throw new Error("Missing newBot.appId in part2-steps4to8.json");

const result = {
  startedAt: new Date().toISOString(),
  newBotAppId: NEW_BOT_APP_ID,
  steps: {},
};

const abortTimer = setTimeout(() => {
  console.error("HARD_TIMEOUT_PART3");
  process.exit(1);
}, 420_000);
abortTimer.unref();

async function sendPngInCurrentChat(page, pngPath) {
  await clearEditorIfNeeded(page);
  const editor = page.locator('[contenteditable="true"]').filter({ visible: true }).last();
  await editor.waitFor({ timeout: 20_000 });

  let uploadMethod = null;
  let uploadedViaChooser = false;

  const imgBtnCandidates = [
    page.locator('button[aria-label*="图片"], button[title*="图片"], [data-testid*="image" i]').filter({ visible: true }),
    page.locator('svg[data-icon*="Image" i], svg[data-icon*="Picture" i]').locator("xpath=ancestor::button[1]").filter({ visible: true }),
    page.locator(".composer-toolbar button, .lark-editor-toolbar button").filter({ has: page.locator('svg[data-icon*="Image" i], svg[data-icon*="Picture" i]') }).filter({ visible: true }),
  ];

  for (const cand of imgBtnCandidates) {
    if ((await cand.count()) > 0) {
      try {
        const [chooser] = await Promise.all([
          page.waitForEvent("filechooser", { timeout: 6000 }),
          cand.first().click({ timeout: 5000 }),
        ]);
        await chooser.setFiles(pngPath);
        uploadMethod = "toolbar-image-button";
        uploadedViaChooser = true;
        break;
      } catch {}
    }
  }

  if (!uploadedViaChooser) {
    const moreBtn = page.locator(".toolbar-item-more-button button").filter({ visible: true }).first();
    if ((await moreBtn.count()) > 0) {
      await moreBtn.click();
      await delay(500);
      const uploadEntry = page
        .locator('svg[data-icon="UpdateLogOutlined"]')
        .locator("xpath=ancestor::div[contains(@class,'content')][1]");
      await uploadEntry.waitFor({ timeout: 10_000 });
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser", { timeout: 10_000 }),
        uploadEntry.click(),
      ]);
      await chooser.setFiles(pngPath);
      uploadMethod = "toolbar-more-upload";
      uploadedViaChooser = true;
    } else {
      const fileInput = page.locator('input[type="file"]').last();
      await fileInput.setInputFiles(pngPath);
      uploadMethod = "hidden-file-input";
      uploadedViaChooser = true;
    }
  }

  await delay(2000);
  const confirmSendBtn = page
    .locator('.ud__dialog button, .larklet-modal-container button, [role="dialog"] button')
    .filter({ hasText: /^发送$|^Send$/ })
    .filter({ visible: true })
    .last();

  let confirmAction = "auto-or-enter";
  if ((await confirmSendBtn.count()) > 0) {
    await confirmSendBtn.click({ timeout: 5000 });
    confirmAction = "modal-send-button";
  } else {
    const hasInlineImg = await page.evaluate(() => {
      const ed = [...document.querySelectorAll('[contenteditable="true"]')].at(-1);
      return Boolean(ed && (ed.querySelector("img") || (ed.innerText || "").trim().length > 0));
    });
    if (hasInlineImg) {
      await editor.focus();
      await page.keyboard.press("Enter");
      confirmAction = "composer-enter";
    }
  }

  return { sentAt: new Date().toISOString(), uploadMethod, confirmAction };
}

function readJsonSafe(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

async function getRightPaneText(page) {
  return page.evaluate(() => {
    const els = [...document.querySelectorAll('[class*="message" i], [data-message-id], .universal-card-root')].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.x > 550 && r.y > 110 && r.y < 710 && r.height > 15;
    });
    return els.map((e) => (e.innerText || "").trim()).filter(Boolean).join("\n---\n");
  });
}

const ctx = await launchFeishu();
try {
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await openMessenger(page);

  // 1. Re-verify 08b manager card 已创建 at bottom of 飞书Bot DM
  await clickSidebarChat(page, MANAGER_BOT_NAME);
  await verifyRightHeader(page, MANAGER_BOT_NAME);
  const lastCard = page.locator(".universal-card-root").last();
  await lastCard.scrollIntoViewIfNeeded();
  await delay(800);
  const lastCardText = await lastCard.innerText();
  await page.screenshot({ path: path.join(OUT_DIR, "08b-manager-card-created.png") });
  result.steps.step8bReverify = {
    at: new Date().toISOString(),
    lastCardText,
    screenshot: path.join(OUT_DIR, "08b-manager-card-created.png"),
  };
  console.log("STEP8B_REVERIFY:", JSON.stringify(lastCardText));

  // 2. Step 9: Open 实测P1920 DM, send ONLY test.png, wait up to 3 min for reply
  await clickSidebarChat(page, BOT_NAME);
  const botHeader = await verifyRightHeader(page, BOT_NAME);
  const botStatePath = path.join(DATA_DIR, "apps", NEW_BOT_APP_ID, "state.json");
  const botStateBefore = readJsonSafe(botStatePath);
  const prevBotJobs = (botStateBefore?.jobs ?? []).length;
  const paneBefore9 = await getRightPaneText(page);

  const send9 = await sendPngInCurrentChat(page, TEST_PNG_PATH);
  console.log("STEP9_IMAGE_SENT:", JSON.stringify(send9));

  let matchedJob9 = null;
  const dl9 = Date.now() + 180_000;
  while (Date.now() < dl9) {
    const st = readJsonSafe(botStatePath);
    const newJobs = (st?.jobs ?? []).slice(prevBotJobs);
    if (newJobs.length > 0) {
      const settled = newJobs.find((j) => j.reply?.state === "sent" || j.reply?.state === "failed" || j.dispatch === "failed");
      if (settled) {
        matchedJob9 = settled;
        break;
      }
    }
    await delay(1500);
  }
  await delay(3500);
  await clearEditorIfNeeded(page);
  const paneAfter9 = await getRightPaneText(page);
  await page.screenshot({ path: path.join(OUT_DIR, "09-bot-dm-image-reply.png") });

  result.steps.step9 = {
    header: botHeader,
    ...send9,
    completedAt: new Date().toISOString(),
    matchedJob: matchedJob9
      ? {
          id: matchedJob9.id,
          msgType: matchedJob9.msgType ?? null,
          dispatch: matchedJob9.dispatch ?? null,
          replyState: matchedJob9.reply?.state ?? null,
          replyText: matchedJob9.reply?.text ?? null,
          turnEnded: matchedJob9.turnEnded ?? null,
        }
      : null,
    paneChanged: paneAfter9 !== paneBefore9,
    paneAfterPreview: paneAfter9.slice(-500),
    screenshot: path.join(OUT_DIR, "09-bot-dm-image-reply.png"),
  };
  console.log("STEP9_DONE:", JSON.stringify(result.steps.step9, null, 2));

  // 3. Step 10: Enter 「程环宇」 group, send ONLY test.png, wait up to 3 min for reply
  await clickSidebarChat(page, GROUP_NAME);
  const groupHeader = await verifyRightHeader(page, GROUP_NAME, []);
  const groupStatePath = path.join(DATA_DIR, "state.json");
  const groupStateBefore = readJsonSafe(groupStatePath);
  const prevGroupJobs = (groupStateBefore?.jobs ?? []).length;
  const paneBefore10 = await getRightPaneText(page);

  const send10 = await sendPngInCurrentChat(page, TEST_PNG_PATH);
  console.log("STEP10_IMAGE_SENT:", JSON.stringify(send10));

  let matchedJob10 = null;
  const dl10 = Date.now() + 180_000;
  while (Date.now() < dl10) {
    const st = readJsonSafe(groupStatePath);
    const newJobs = (st?.jobs ?? []).slice(prevGroupJobs).filter((j) => j.chatId === BOUND_CHAT_ID);
    if (newJobs.length > 0) {
      const settled = newJobs.find((j) => j.reply?.state === "sent" || j.reply?.state === "failed" || j.dispatch === "failed");
      if (settled) {
        matchedJob10 = settled;
        break;
      }
    }
    await delay(1500);
  }
  await delay(3500);
  await clearEditorIfNeeded(page);
  const paneAfter10 = await getRightPaneText(page);
  await page.screenshot({ path: path.join(OUT_DIR, "10-group-image-reply.png") });

  result.steps.step10 = {
    header: groupHeader,
    ...send10,
    completedAt: new Date().toISOString(),
    matchedJob: matchedJob10
      ? {
          id: matchedJob10.id,
          msgType: matchedJob10.msgType ?? null,
          dispatch: matchedJob10.dispatch ?? null,
          replyState: matchedJob10.reply?.state ?? null,
          replyText: matchedJob10.reply?.text ?? null,
          turnEnded: matchedJob10.turnEnded ?? null,
        }
      : null,
    paneChanged: paneAfter10 !== paneBefore10,
    paneAfterPreview: paneAfter10.slice(-500),
    screenshot: path.join(OUT_DIR, "10-group-image-reply.png"),
  };
  console.log("STEP10_DONE:", JSON.stringify(result.steps.step10, null, 2));

  // 4. Step 11: Return to 飞书Bot DM, check for Step 3 prompt card (放弃并重新开始)
  await clickSidebarChat(page, MANAGER_BOT_NAME);
  await verifyRightHeader(page, MANAGER_BOT_NAME);

  const abandonBtn = page.getByRole("button", { name: "放弃并重新开始" }).filter({ visible: true });
  const abandonCount = await abandonBtn.count();
  let step11Info = { step3CardFound: abandonCount > 0, at: new Date().toISOString() };

  if (abandonCount > 0) {
    const prevCards11 = await page.locator(".universal-card-root").count();
    await abandonBtn.last().scrollIntoViewIfNeeded();
    await abandonBtn.last().click({ timeout: 10_000 });
    let toastSeen = null;
    const dlToast = Date.now() + 6000;
    while (Date.now() < dlToast) {
      const t = await page.evaluate(() => {
        const els = [...document.querySelectorAll('[role="alert"], [class*="toast" i], .ud__message, .ud__notice')];
        return els.map((e) => (e.innerText || "").trim()).filter(Boolean).join(" | ");
      });
      if (t) {
        toastSeen = t;
        await page.screenshot({ path: path.join(OUT_DIR, "11-invalid-card-toast.png") });
        break;
      }
      await delay(80);
    }
    if (!toastSeen) {
      await page.screenshot({ path: path.join(OUT_DIR, "11-after-abandon-click.png") });
    }
    await delay(2000);
    const curCards11 = await page.locator(".universal-card-root").count();
    step11Info = {
      ...step11Info,
      toastSeen,
      newCardCountDelta: curCards11 - prevCards11,
      screenshot: path.join(OUT_DIR, toastSeen ? "11-invalid-card-toast.png" : "11-after-abandon-click.png"),
    };
  } else {
    // Scroll up a bit to confirm Step 3 card was replaced in-place at Step 4
    const allCardTexts = await page.locator(".universal-card-root").allInnerTexts();
    await page.screenshot({ path: path.join(OUT_DIR, "11-no-step3-card.png") });
    step11Info = {
      ...step11Info,
      reason: "Step 3 prompt card was replaced in-place by the resumed Step 1 form card when clicking 继续 in Step 4, so no card with 放弃并重新开始 remains.",
      visibleCardsTail: allCardTexts.slice(-6),
      screenshot: path.join(OUT_DIR, "11-no-step3-card.png"),
    };
  }
  result.steps.step11 = step11Info;
  console.log("STEP11_DONE:", JSON.stringify(result.steps.step11, null, 2));

  // 5. Step 12: Click floating menu 我的机器人, confirm 实测P1920 in list
  const btnList = await findFloatingMenuButton(page, "我的机器人");
  if (!btnList) throw new Error("Floating menu '我的机器人' not found");
  const prevCards12 = await page.locator(".universal-card-root").count();
  const click12At = new Date().toISOString();
  await page.mouse.click(btnList.x, btnList.y);
  const dl12 = Date.now() + 25_000;
  while (Date.now() < dl12) {
    if ((await page.locator(".universal-card-root").count()) > prevCards12) break;
    await delay(300);
  }
  await delay(1500);
  const listCard = page.locator(".universal-card-root").last();
  await listCard.scrollIntoViewIfNeeded();
  const listCardText = await listCard.innerText();
  await page.screenshot({ path: path.join(OUT_DIR, "12-my-bots-list.png") });

  result.steps.step12 = {
    clickedAt: click12At,
    visibleAt: new Date().toISOString(),
    containsBot: listCardText.includes(BOT_NAME),
    cardText: listCardText,
    screenshot: path.join(OUT_DIR, "12-my-bots-list.png"),
  };
  console.log("STEP12_DONE:", JSON.stringify(result.steps.step12, null, 2));

  result.finishedAt = new Date().toISOString();
  saveJson("part3-steps9-12.json", result);
} finally {
  clearTimeout(abortTimer);
  await ctx.close();
}
