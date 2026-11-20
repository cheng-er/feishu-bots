import ts from "typescript";
import { inFixture, property } from "../project.mjs";

function urlValue(ctx, node, seen = new Set()) {
  if (!node || seen.has(node)) return false;
  seen.add(node);
  if (ts.isNewExpression(node)) return ts.isIdentifier(node.expression) && node.expression.text === "URL";
  if (ts.isParenthesizedExpression(node)) return urlValue(ctx, node.expression, seen);
  if (ts.isIdentifier(node)) return urlValue(ctx, ctx.checker.getSymbolAtLocation(node)?.valueDeclaration?.initializer, seen);
  return false;
}

export default function windows(ctx) {
  for (const file of ctx.sources.keys()) {
    if (!/^(?:scripts|tests)\//.test(file) || inFixture(file)) continue;
    ctx.visit(file, node => {
      if (property(node) === "pathname" && urlValue(ctx, node.expression)) ctx.at(file, node, "Convert file URLs with fileURLToPath");
    });
  }
}
