import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

const { chromium } = createRequire("D:/CCSwitch/_iso/ui-probe/package.json")("playwright-core");

const PROFILE_DIR = "D:/CCSwitch/AI-bot/jobs/2026-11-25-multi-bot/effect-test/feishu-web-profile";
const OUT_DIR = "D:/CCSwitch/AI-bot/jobs/2026-11-25-multi-bot/impl/M6e";
const STATE_PATH = "C:/Users/USER/.paseo/plugin-data/feishu-bots/state.json";

const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
  headless: false,
  viewport: { width: 1200, height: 820 },
  locale: "zh-CN",
});

try {
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page.goto("https://www.feishu.cn/messenger/", {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  });
  await delay(7000);

  // Read-only check of 「程环宇」 test group — DO NOT SEND ANY MESSAGE!
  await page.getByText("程环宇", { exact: true }).first().click({ timeout: 20_000 });
  await delay(3000);
  await page.screenshot({ path: path.join(OUT_DIR, "06-bound-group-readonly.png") });
  const body = await page.locator("body").innerText();
  const state = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  const out = {
    checkedAt: new Date().toISOString(),
    sentAnyMessage: false,
    groupShowsBot: body.includes("飞书Bot"),
    groupShowsM6dNewReply: body.includes("M6d 新版核对"),
    stateBindingsCount: (state.bindings ?? []).length,
    screenshot: path.join(OUT_DIR, "06-bound-group-readonly.png"),
  };
  fs.writeFileSync(path.join(OUT_DIR, "step6-group-readonly.json"), JSON.stringify(out, null, 2) + "\n", "utf8");
  console.log("GROUP_READONLY_OK:", JSON.stringify(out, null, 2));
} finally {
  await ctx.close();
}
