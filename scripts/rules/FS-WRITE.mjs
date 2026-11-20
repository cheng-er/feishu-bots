import ts from "typescript";
import { binding } from "../node-bindings.mjs";

const writes = new Set(["writeFile", "appendFile", "rename", "mkdir", "rm", "unlink", "createWriteStream"]);
function readOnly(ctx, flags) {
  if (!flags) return true;
  if (ts.isStringLiteralLike(flags)) return ["r", "rs", "sr"].includes(flags.text);
  if (ts.isNumericLiteral(flags)) return Number(flags.text) === 0;
  return binding(ctx, flags) === "fs.constants.O_RDONLY";
}

export default function fsWrite(ctx) {
  for (const file of ctx.product) ctx.visit(file, node => {
    if (file.startsWith("server/store/") || !ts.isCallExpression(node)) return;
    const target = binding(ctx, node.expression);
    const method = target?.match(/^fs\.(?:promises\.)?(?:open\(\)\.)?(\w+?)(?:Sync)?$/)?.[1];
    if (writes.has(method) || (method === "open" && !readOnly(ctx, node.arguments[1]))) ctx.at(file, node, "Use server/store/ for fs." + method);
  });
}
