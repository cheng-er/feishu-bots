import ts from "typescript";

export default function hermes(ctx) {
  for (const file of ctx.graphs[1]) {
    if (!ctx.sources.has(file)) continue;
    ctx.visit(file, node => {
      if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) ctx.at(file, node, "Class in client import graph");
      if (ts.isRegularExpressionLiteral(node) && node.text.slice(node.text.lastIndexOf("/") + 1).includes("v")) {
        ctx.at(file, node, "RegExp v flag in client import graph");
      }
    });
  }
}
