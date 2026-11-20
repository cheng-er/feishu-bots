import ts from "typescript";
import { inFixture, textAt, walk } from "../project.mjs";

const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
export default function i18n(ctx) {
  for (const file of ctx.files) {
    if (!/^(?:server|client|shared)\/.*\.json$/i.test(file) || file.split("/").includes("i18n")) continue;
    ctx.cover(file);
    const source = ts.parseJsonText(file, textAt(ctx.root, file));
    if (source.parseDiagnostics.length) throw new Error("Invalid JSON: " + file);
    walk(source, node => {
      if (ts.isStringLiteralLike(node) && cjk.test(node.text)) ctx.issue(file, source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, "Move CJK JSON text to i18n");
    });
  }
  for (const file of ctx.sources.keys()) {
    if (file === "shared/i18n/zh-CN.ts" || /^(?:tests|docs)\//.test(file) || inFixture(file)) continue;
    ctx.visit(file, node => {
      if ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isRegularExpressionLiteral(node) || ts.isJsxText(node)) && cjk.test(node.text)) ctx.at(file, node, "Move CJK text to shared/i18n/zh-CN.ts");
    });
  }
}
