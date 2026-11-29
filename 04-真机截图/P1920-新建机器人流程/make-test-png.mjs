import path from "node:path";
import { createRequire } from "node:module";

const { chromium } = createRequire("D:/CCSwitch/_iso/ui-probe/package.json")("playwright-core");
const outPath = "D:/CCSwitch/AI-bot/jobs/2026-11-25-multi-bot/impl/P1920/test.png";

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 760, height: 180 }, deviceScaleFactor: 1 });
  await page.setContent(`
    <!doctype html>
    <html>
      <head>
        <meta charset="utf-8" />
        <style>
          body {
            margin: 0;
            width: 760px;
            height: 180px;
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 28px;
            background: #ffffff;
            font-family: "Microsoft YaHei", "PingFang SC", "SimHei", sans-serif;
            border: 4px solid #e5e7eb;
            box-sizing: border-box;
          }
          .label {
            font-size: 38px;
            font-weight: 800;
            color: #111827;
            letter-spacing: 1px;
          }
          .blue-box {
            width: 88px;
            height: 88px;
            background: #0057ff;
            border-radius: 6px;
          }
        </style>
      </head>
      <body>
        <div class="label">P1920 图片测试 蓝色方块</div>
        <div class="blue-box"></div>
      </body>
    </html>
  `);
  await page.screenshot({ path: outPath });
  console.log("Wrote:", path.resolve(outPath));
} finally {
  await browser.close();
}
