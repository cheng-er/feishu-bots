import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

export const { chromium } = createRequire("D:/CCSwitch/_iso/ui-probe/package.json")("playwright-core");

export const PROFILE_DIR = "D:/CCSwitch/AI-bot/jobs/2026-11-25-multi-bot/effect-test/feishu-web-profile";
export const OUT_DIR = "D:/CCSwitch/AI-bot/jobs/2026-11-25-multi-bot/impl/P1920";
export const DATA_DIR = "C:/Users/USER/.paseo/plugin-data/feishu-bots";
export const MANAGER_BOT_NAME = "飞书Bot";
export const BOT_NAME = "实测P1920";
export const GROUP_NAME = "程环宇";
export const TEST_PNG_PATH = path.join(OUT_DIR, "test.png");

export async function launchFeishu() {
  return chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false,
    viewport: { width: 1200, height: 820 },
    locale: "zh-CN",
  });
}

export async function openMessenger(page) {
  await page.goto("https://www.feishu.cn/messenger/", {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  });
  await page.locator(".a11y_feed_card_item, [class*='feedCard' i], [class*='feed-card' i]").first().waitFor({ timeout: 45_000 });
  await delay(3000);
}

export async function clickSidebarChat(page, exactTitle, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await page.evaluate((target) => {
      const items = [...document.querySelectorAll(".a11y_feed_card_item, [class*='feedCard' i], [class*='feed-card' i]")];
      for (const it of items) {
        const r = it.getBoundingClientRect();
        if (r.x > 100 && r.x < 520 && r.height > 20) {
          const lines = (it.innerText || "").split("\n").map((s) => s.trim()).filter(Boolean);
          const titleLines = lines.filter((l) => !/^\d+\+?$/.test(l)).slice(0, 2);
          if (titleLines.some((l) => l === target || l.startsWith(target + " "))) {
            return { matched: titleLines[0], lines, cx: r.x + r.width / 2, cy: r.y + r.height / 2 };
          }
        }
      }
      return null;
    }, exactTitle);
    if (found) {
      await page.mouse.click(found.cx, found.cy);
      await delay(2500);
      return found;
    }
    await delay(1500);
  }
  throw new Error(`Could not find chat '${exactTitle}' in sidebar within ${timeoutMs}ms`);
}

export async function verifyRightHeader(page, mustInclude, allowedExtras = []) {
  const forbidden = ["问答", "编码", "助理", "资讯"].filter((w) => !allowedExtras.includes(w));
  let summary = "";
  for (let i = 0; i < 8; i++) {
    summary = await page.evaluate(() => {
      const els = [...document.querySelectorAll("*")].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.x > 500 && r.y >= 0 && r.y <= 115 && r.width > 0 && r.height > 10 && r.height < 65;
      });
      return [...new Set(els.map((e) => (e.innerText || "").trim().replace(/\s+/g, " ")).filter((t) => t && t.length < 80))].join(" | ").slice(0, 400);
    });
    if (summary.includes(mustInclude) && !forbidden.some((w) => summary.includes(w))) {
      return summary;
    }
    await delay(800);
  }
  throw new Error(`Safety abort: unexpected chat header '${summary}', expected '${mustInclude}'`);
}

export async function findFloatingMenuButton(page, text) {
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

export async function clearEditorIfNeeded(page) {
  const ed = page.locator('[contenteditable="true"]').filter({ visible: true }).last();
  if ((await ed.count()) === 0) return;
  const txt = ((await ed.innerText().catch(() => "")) || "").replace(/[\u200b\u200c\ufeff]/g, "").trim();
  const hasImg = await ed.locator("img").count().catch(() => 0);
  if (txt || hasImg > 0) {
    await ed.click();
    await page.keyboard.press("Control+A");
    await page.keyboard.press("Backspace");
    await delay(300);
  }
}

export function saveJson(name, data) {
  fs.writeFileSync(path.join(OUT_DIR, name), JSON.stringify(data, null, 2) + "\n", "utf8");
}
