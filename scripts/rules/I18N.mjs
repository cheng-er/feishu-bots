import ts from "typescript";
import { inFixture } from "../project.mjs";

const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
export default function i18n(ctx) {
  for (const file of ctx.sources.keys()) {
    if (file === "shared/i18n/zh-CN.ts" || /^(?:tests|docs)\//.test(file) || inFixture(file)) continue;
    ctx.visit(file, node => {
      if ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) && cjk.test(node.text)) ctx.at(file, node, "Move CJK text to shared/i18n/zh-CN.ts");
    });
  }
}
