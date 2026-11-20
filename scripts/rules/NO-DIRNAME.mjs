import ts from "typescript";

export default function dirname(ctx) {
  for (const file of ctx.product) ctx.visit(file, node => {
    if ((ts.isIdentifier(node) && ["__dirname", "__filename"].includes(node.text)) || (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword)) ctx.at(file, node, "Module location is unavailable in the host bundle");
  });
}
