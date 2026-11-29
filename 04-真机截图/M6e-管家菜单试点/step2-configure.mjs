import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

const { chromium } = createRequire("D:/CCSwitch/_iso/ui-probe/package.json")("playwright-core");

const PROFILE_DIR = "D:/CCSwitch/AI-bot/jobs/2026-11-25-multi-bot/effect-test/feishu-web-profile";
const OUT_DIR = "D:/CCSwitch/AI-bot/jobs/2026-11-25-multi-bot/impl/M6e";
const APP_ID = "cli_REDACTED";

const EXPECTED_OLD_EVENTS = [
  "im.chat.member.bot.added_v1",
  "im.chat.member.bot.deleted_v1",
  "im.message.receive_v1",
];

const report = {
  startedAt: new Date().toISOString(),
  appId: APP_ID,
  events: {},
  callbacks: {},
  menu: {},
};

const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
  headless: false,
  viewport: { width: 1200, height: 820 },
  locale: "zh-CN",
});

try {
  const page = ctx.pages()[0] ?? (await ctx.newPage());

  // ===== 2.1 Add application.bot.menu_v6 on /event =====
  await page.goto(`https://open.feishu.cn/app/${APP_ID}/event`, {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  });
  await page.getByText("im.message.receive_v1", { exact: false }).first().waitFor({ timeout: 30_000 });
  await page.getByText("长连接", { exact: false }).first().waitFor({ timeout: 30_000 });
  await delay(1000);
  if (page.url().includes("/baseinfo")) throw new Error("Safety abort: /baseinfo");

  let evBody = await page.locator("body").innerText();
  if (!evBody.includes("长连接")) throw new Error("Expected 长连接 on /event");

  if (!evBody.includes("application.bot.menu_v6")) {
    await page.getByRole("button", { name: "添加事件" }).first().click({ timeout: 15_000 });
    await delay(3000);

    // Inspect visible inputs anywhere on page (Feishu Open Platform uses semi/ud drawers)
    const visibleInputs = page.locator("input").filter({ visible: true });
    const inpCount = await visibleInputs.count();
    const inpInfo = [];
    for (let i = 0; i < inpCount; i++) {
      const ph = await visibleInputs.nth(i).getAttribute("placeholder").catch(() => null);
      const tp = await visibleInputs.nth(i).getAttribute("type").catch(() => null);
      inpInfo.push({ i, tp, ph });
    }
    console.log("ADD_EVENT_INPUTS:", JSON.stringify(inpInfo));

    const searchIdx = inpInfo.find((x) => x.tp !== "checkbox" && x.tp !== "radio" && x.ph === "搜索")?.i
      ?? [...inpInfo].reverse().find((x) => x.tp !== "checkbox" && x.tp !== "radio" && /搜索|事件|search/i.test(x.ph ?? "") && !(x.ph ?? "").includes("文档关键词"))?.i;
    if (searchIdx === undefined) {
      await page.screenshot({ path: path.join(OUT_DIR, "02-add-event-modal-debug.png") });
      throw new Error(`No search input found after clicking 添加事件: ${JSON.stringify(inpInfo)}`);
    }

    await visibleInputs.nth(searchIdx).fill("application.bot.menu_v6");
    await page.keyboard.press("Enter");
    await delay(2500);

    // Wait for "机器人自定义菜单事件" to appear, then click its checkbox directly
    const menuEvTitle = page.getByText("机器人自定义菜单事件", { exact: false }).filter({ visible: true }).first();
    await menuEvTitle.waitFor({ timeout: 10_000 });
    const titleBox = await menuEvTitle.boundingBox();
    // Click the checkbox (~16px to the left of "机器人自定义菜单事件")
    if (titleBox) {
      await page.mouse.click(titleBox.x - 16, titleBox.y + titleBox.height / 2);
      await delay(800);
    }
    let modalTextCheck = await page.locator("body").innerText();
    if (!modalTextCheck.includes("已选择 1 个事件")) {
      // Fallback: click the label or checkbox input directly
      const cb = page.locator('input[type="checkbox"]').last();
      await cb.click({ force: true });
      await delay(800);
      modalTextCheck = await page.locator("body").innerText();
    }
    console.log("SELECTED_ONE_EVENT:", modalTextCheck.includes("已选择 1 个事件"));
    await page.screenshot({ path: path.join(OUT_DIR, "02-add-event-selected.png") });
    if (!modalTextCheck.includes("已选择 1 个事件")) {
      throw new Error("Checkbox did not toggle to 已选择 1 个事件");
    }

    // Confirm add
    const confirmBtn = page.locator("button").filter({ hasText: /^(确认添加|确认|确定|添加)$/ }).filter({ visible: true }).last();
    await confirmBtn.click({ timeout: 10_000 });
    await delay(4000);
  }

  // Reload /event to be 100% sure it persisted
  await page.goto(`https://open.feishu.cn/app/${APP_ID}/event`, {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  });
  await page.getByText("im.message.receive_v1", { exact: false }).first().waitFor({ timeout: 30_000 });
  await page.getByText("长连接", { exact: false }).first().waitFor({ timeout: 30_000 });
  await delay(1000);
  evBody = await page.locator("body").innerText();
  const eventKeys = [...new Set(evBody.match(/[a-z][a-z0-9_]*\.[a-z0-9_.]+_v\d+/g) ?? [])];
  await page.screenshot({ path: path.join(OUT_DIR, "02-after-add-event.png"), fullPage: true });
  fs.writeFileSync(path.join(OUT_DIR, "02-after-add-event.txt"), evBody, "utf8");

  for (const oldKey of EXPECTED_OLD_EVENTS) {
    if (!eventKeys.includes(oldKey)) throw new Error(`Existing event missing after add: ${oldKey}`);
  }
  if (!eventKeys.includes("application.bot.menu_v6")) {
    throw new Error(`Failed to add application.bot.menu_v6! Current keys: ${JSON.stringify(eventKeys)}`);
  }

  report.events = {
    verifiedAt: new Date().toISOString(),
    subscriptionLongConn: evBody.includes("长连接"),
    eventKeys,
    allOldPreserved: true,
    hasMenuEvent: true,
    screenshot: path.join(OUT_DIR, "02-after-add-event.png"),
  };
  console.log("STEP2_EVENTS_OK:", JSON.stringify(report.events));

  // ===== 2.2 Verify callbacks (/event?tab=callback) =====
  await page.getByText("回调配置", { exact: true }).first().click({ timeout: 15_000 });
  await page.getByText("card.action.trigger", { exact: false }).first().waitFor({ timeout: 25_000 });
  await delay(1000);
  const cbBody = await page.locator("body").innerText();
  await page.screenshot({ path: path.join(OUT_DIR, "02-verify-callbacks.png"), fullPage: true });
  fs.writeFileSync(path.join(OUT_DIR, "02-verify-callbacks.txt"), cbBody, "utf8");
  if (!cbBody.includes("长连接") || !cbBody.includes("card.action.trigger")) {
    throw new Error("Callbacks verification failed: missing 长连接 or card.action.trigger");
  }
  report.callbacks = {
    verifiedAt: new Date().toISOString(),
    subscriptionLongConn: true,
    hasCardActionTrigger: true,
    screenshot: path.join(OUT_DIR, "02-verify-callbacks.png"),
  };
  console.log("STEP2_CALLBACKS_OK:", JSON.stringify(report.callbacks));

  // ===== 2.3 Configure two floating menus on /bot =====
  async function openMenuEditMode() {
    await page.goto(`https://open.feishu.cn/app/${APP_ID}/bot`, {
      waitUntil: "domcontentloaded",
      timeout: 60_000,
    });
    await delay(5000);
    const heading = page.getByText("机器人自定义菜单", { exact: true }).first();
    await heading.waitFor({ timeout: 20_000 });
    await heading.scrollIntoViewIfNeeded();
    await delay(1000);

    // Click the edit icon next to "机器人自定义菜单"
    const clickedEdit = await page.evaluate(() => {
      const nodes = [...document.querySelectorAll("*")].filter(
        (el) => el.children.length === 0 && el.textContent?.trim() === "机器人自定义菜单"
      );
      for (const h of nodes) {
        const hr = h.getBoundingClientRect();
        if (hr.width === 0 || hr.height === 0) continue;
        // Walk up 1..3 levels and find an icon/button/svg near the heading
        let container = h.parentElement;
        for (let depth = 0; depth < 3 && container; depth++) {
          const candidates = [...container.querySelectorAll('button, [role="button"], svg, span[class*="icon" i], a')].filter(
            (el) => {
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0 && r.left >= hr.right - 5 && Math.abs(r.top - hr.top) < 35;
            }
          );
          if (candidates.length > 0) {
            const target = candidates[0].closest("button, [role='button'], span") ?? candidates[0];
            target.click();
            return { ok: true, depth, tag: target.tagName, cls: target.className?.toString?.().slice(0, 80) };
          }
          container = container.parentElement;
        }
      }
      return { ok: false };
    });
    console.log("CLICK_EDIT_ICON:", JSON.stringify(clickedEdit));
    if (!clickedEdit.ok) {
      await page.screenshot({ path: path.join(OUT_DIR, "02-edit-icon-not-found.png") });
      throw new Error("Could not find edit icon next to 机器人自定义菜单");
    }
    await page.getByText("菜单状态", { exact: true }).waitFor({ timeout: 15_000 });
    await delay(1000);
  }

  await openMenuEditMode();
  await page.screenshot({ path: path.join(OUT_DIR, "02-edit-opened.png"), fullPage: true });

  // Select 菜单状态 -> 开启
  await page.getByText("开启", { exact: true }).filter({ visible: true }).first().click({ timeout: 10_000 });
  await delay(800);

  // Select 展示形式 -> 悬浮菜单
  const floatOption = page.getByText("悬浮菜单", { exact: true }).filter({ visible: true }).first();
  if ((await floatOption.count()) > 0) {
    await floatOption.click({ timeout: 10_000 });
    await delay(800);
  }

  // Delete any pre-existing draft menu items if "删除" is visible in 主菜单配置
  for (let guard = 0; guard < 10; guard++) {
    const delBtn = page.locator("button, span, a").filter({ hasText: /^删除$/ }).filter({ visible: true });
    if ((await delBtn.count()) === 0) break;
    // Only click delete if it is below "主菜单配置" (not "删除能力" at top)
    const clickedDel = await page.evaluate(() => {
      const cfg = [...document.querySelectorAll("*")].find((el) => el.children.length === 0 && el.textContent?.trim() === "主菜单配置");
      if (!cfg) return false;
      const cr = cfg.getBoundingClientRect();
      const dels = [...document.querySelectorAll("button, span, a")].filter(
        (el) => el.textContent?.trim() === "删除" && el.getBoundingClientRect().top >= cr.top - 20 && el.getBoundingClientRect().top <= cr.top + 80
      );
      if (dels.length > 0) {
        dels[0].click();
        return true;
      }
      return false;
    });
    if (!clickedDel) break;
    await delay(600);
    // Confirm deletion popover if any
    const confirmDel = page.locator('.ud__popconfirm button, [role="dialog"] button').filter({ hasText: /确定|确认|删除/ }).filter({ visible: true }).last();
    if ((await confirmDel.count()) > 0) {
      await confirmDel.click({ timeout: 5000 }).catch(() => {});
      await delay(600);
    }
  }

  async function addAndFillMenuItem(name, eventId, shotName) {
    // Scroll down so the entire menu preview & 主菜单配置 form is in viewport
    await page.getByText("菜单配置", { exact: true }).first().scrollIntoViewIfNeeded();
    await delay(500);

    // Click the "+" button strictly INSIDE the left phone preview box (left of "主菜单配置", x < 510, y > phoneHint.top)
    const clickedPlus = await page.evaluate(() => {
      const phoneHint = [...document.querySelectorAll("*")].find((el) =>
        el.children.length === 0 && el.textContent?.includes("手机端展示效果")
      );
      const pr = phoneHint?.getBoundingClientRect();
      if (!pr) return { ok: false, reason: "no phoneHint" };
      // Search buttons/icons strictly in the phone preview column (x within [pr.left - 180, pr.right + 180] and x < 510)
      // and below phoneHint.bottom (where the bottom menu bar of the phone preview sits)
      const btns = [...document.querySelectorAll('button, [role="button"], div, span')].filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0 || r.width > 120 || r.height > 60) return false;
        if (r.right > 510 || r.left < 90) return false;
        if (r.top < pr.bottom || r.top > pr.bottom + 360) return false;
        const txt = el.textContent?.trim() ?? "";
        const cls = el.className?.toString?.() ?? "";
        const hasAddSvg = el.querySelector('svg[class*="add" i], svg[data-icon*="add" i], [class*="add" i], [class*="plus" i]') !== null;
        return txt === "+" || (txt === "" && (hasAddSvg || /add|plus/i.test(cls)));
      });
      // Prefer elements lower in the preview bar (the bottom menu strip), smallest area
      btns.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return (rb.top - ra.top) || (ra.width * ra.height - rb.width * rb.height);
      });
      if (btns.length > 0) {
        const chosen = btns[0].closest("button, [role='button']") ?? btns[0];
        const r = chosen.getBoundingClientRect();
        chosen.click();
        return { ok: true, count: btns.length, tag: chosen.tagName, cls: chosen.className?.toString?.().slice(0, 80), x: Math.round(r.x), y: Math.round(r.y) };
      }
      return { ok: false, reason: "no plus in phone preview" };
    });
    console.log(`CLICK_PLUS_${eventId}:`, JSON.stringify(clickedPlus));
    if (!clickedPlus.ok) {
      await page.screenshot({ path: path.join(OUT_DIR, `02-plus-not-found-${eventId}.png`), fullPage: true });
      throw new Error(`Could not find + button for ${eventId}: ${JSON.stringify(clickedPlus)}`);
    }
    await delay(1000);

    // Fill 名称* (textarea inside 主菜单配置 on the right half)
    const nameField = page.locator("textarea").filter({ visible: true }).first();
    await nameField.waitFor({ timeout: 10_000 });
    await nameField.fill(name);
    await delay(500);

    // Click radio 推送事件
    const pushRadio = page.getByText("推送事件", { exact: true }).filter({ visible: true }).first();
    await pushRadio.scrollIntoViewIfNeeded();
    await pushRadio.click({ timeout: 10_000 });
    await delay(800);

    // Fill the exact Event ID input (Playwright scrolls it into viewport automatically!)
    const eventInput = page.locator('input[placeholder="请填写自定义的事件 ID"]').filter({ visible: true }).first();
    await eventInput.waitFor({ timeout: 10_000 });
    await eventInput.scrollIntoViewIfNeeded();
    await eventInput.fill(eventId);
    const typedVal = await eventInput.inputValue();
    console.log(`FILLED_EVENT_ID_${eventId}:`, JSON.stringify(typedVal));
    if (typedVal !== eventId) {
      throw new Error(`Event ID fill mismatch: expected ${eventId}, got ${typedVal}`);
    }
    await delay(800);
    await page.screenshot({ path: path.join(OUT_DIR, shotName), fullPage: true });
  }

  await addAndFillMenuItem("我的机器人", "list_bots", "02-menu-item1-list_bots.png");
  await addAndFillMenuItem("新建机器人", "new_bot", "02-menu-item2-new_bot.png");

  // Click 保存 and wait for edit mode to close (or 保存成功)
  const saveBtn = page.getByRole("button", { name: "保存" }).filter({ visible: true }).first();
  await saveBtn.scrollIntoViewIfNeeded();
  await saveBtn.click({ timeout: 10_000 });
  await delay(4000);
  await page.screenshot({ path: path.join(OUT_DIR, "02-menu-saved.png"), fullPage: true });
  const savedBody = await page.locator("body").innerText();
  fs.writeFileSync(path.join(OUT_DIR, "02-menu-saved.txt"), savedBody, "utf8");
  console.log("SAVED_BANNER_HAS_UNPUBLISHED:", savedBody.includes("版本发布后"));
  if (savedBody.includes("请填写自定义的事件 ID") || savedBody.includes("请至少配置一个菜单")) {
    throw new Error("Menu save validation error! See 02-menu-saved.txt");
  }

  // ===== 2.4 Refresh /bot, re-enter edit mode, verify EVERY field of both menu items, then click 取消 =====
  await openMenuEditMode();
  await page.getByText("菜单配置", { exact: true }).first().scrollIntoViewIfNeeded();
  await delay(500);

  async function verifyMenuItem(expectedName, expectedEventId, shotName) {
    // Click the menu item button in the left phone preview bar
    const itemBtn = page.getByText(expectedName, { exact: true }).filter({ visible: true }).first();
    await itemBtn.scrollIntoViewIfNeeded();
    await itemBtn.click({ timeout: 10_000 });
    await delay(1000);

    const nameVal = await page.locator("textarea").filter({ visible: true }).first().inputValue();
    const eventInput = page.locator('input[placeholder="请填写自定义的事件 ID"]').filter({ visible: true }).first();
    await eventInput.scrollIntoViewIfNeeded();
    const eventVal = await eventInput.inputValue();

    const pushRadioChecked = await page.evaluate(() => {
      const labels = [...document.querySelectorAll("label")].filter((l) => l.textContent?.includes("推送事件"));
      for (const l of labels) {
        const radio = l.querySelector('input[type="radio"]');
        if (radio && radio.checked) return true;
        if (l.className?.includes("checked")) return true;
      }
      return false;
    });

    await page.screenshot({ path: path.join(OUT_DIR, shotName), fullPage: true });
    console.log(`REVERIFY_${expectedEventId}:`, JSON.stringify({ nameVal, eventVal, pushRadioChecked }));

    if (nameVal !== expectedName || eventVal !== expectedEventId || !pushRadioChecked) {
      throw new Error(`Re-verification mismatch for ${expectedEventId}: got name=${nameVal}, eventId=${eventVal}, pushRadioChecked=${pushRadioChecked}`);
    }
    return { name: nameVal, action: "推送事件", eventId: eventVal, pushRadioChecked, screenshot: path.join(OUT_DIR, shotName) };
  }

  const verifiedList = await verifyMenuItem("我的机器人", "list_bots", "02-reverify-list_bots.png");
  const verifiedNew = await verifyMenuItem("新建机器人", "new_bot", "02-reverify-new_bot.png");

  // Click 取消 to exit edit mode cleanly
  const cancelBtn = page.getByRole("button", { name: "取消" }).filter({ visible: true }).first();
  if ((await cancelBtn.count()) > 0) {
    await cancelBtn.click({ timeout: 10_000 });
    await delay(1500);
  }

  report.menu = {
    verifiedAt: new Date().toISOString(),
    status: "开启",
    displayType: "悬浮菜单",
    items: [verifiedList, verifiedNew],
    savedScreenshot: path.join(OUT_DIR, "02-menu-saved.png"),
  };
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(OUT_DIR, "step2-configure.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log("STEP2_ALL_OK:", JSON.stringify(report, null, 2));
} finally {
  await ctx.close();
}
