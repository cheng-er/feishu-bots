import ts from "typescript";
import { binding } from "../node-bindings.mjs";
import { property } from "../project.mjs";

export default function diagnostics(ctx) {
  for (const file of ctx.product) ctx.visit(file, node => {
    if (!file.startsWith("server/rpc/") && (property(node) === "handle" || ts.isBindingElement(node) && (node.propertyName ?? node.name).text === "handle")) ctx.at(file, node, "Register RPCs in server/rpc/");
    if (file.startsWith("server/diag/")) return;
    if (binding(ctx, node)?.replace(/^globalThis\./, "") === "process.emitWarning") ctx.at(file, node, "Use server/diag/ for warnings");
    if (!ts.isCallExpression(node)) return;
    const target = binding(ctx, node.expression)?.replace(/^globalThis\./, "");
    if (target?.startsWith("console.")) ctx.at(file, node, "Use server/diag/ for console output");
    const pipeTarget = property(node.expression) === "pipe" && binding(ctx, node.arguments[0]);
    if (/^process\.(?:stdout|stderr)\.(?:write|end)$/.test(target) || /^process\.(?:stdout|stderr)$/.test(pipeTarget)) ctx.at(file, node, "Use server/diag/ for process output");
  });
}
