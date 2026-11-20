import ts from "typescript";
import { binding } from "../node-bindings.mjs";

const forbidden = new Set(["setTimeout", "setInterval", "setImmediate", "queueMicrotask", "fetch", "process", "globalThis", "require"]);

export default function corePure(ctx) {
  for (const file of ctx.product.filter(file => file.startsWith("server/core/"))) ctx.visit(file, node => {
    const target = binding(ctx, node);
    if ((ts.isIdentifier(node) && forbidden.has(node.text)) || ["Date.now", "Math.random"].includes(target) ||
        (ts.isNewExpression(node) && binding(ctx, node.expression) === "Date" && !node.arguments?.length) ||
        (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)) {
      ctx.at(file, node, "Inject time, randomness and external effects into core");
    }
  });
}
