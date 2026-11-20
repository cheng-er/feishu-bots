import ts from "typescript";

export default function dirname(ctx) {
  for (const file of ctx.product) ctx.visit(file, node => {
    const namedLocation = (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) &&
      ["__dirname", "__filename"].includes(node.text);
    if (namedLocation || (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword)) {
      ctx.at(file, node, "Module location is unavailable in the host bundle");
    }
  });
}
