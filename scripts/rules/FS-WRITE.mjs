import ts from "typescript";
import { binding, checkModuleAccess } from "../node-bindings.mjs";

const writes = new Set(["writeFile", "appendFile", "rename", "mkdir", "rm", "unlink", "createWriteStream",
  "copyFile", "cp", "rmdir", "truncate", "ftruncate", "symlink", "link", "mkdtemp",
  "chmod", "chown", "lchown", "utimes", "lutimes", "writev"]);
function readOnly(ctx, flags) {
  if (!flags) return true;
  if (ts.isStringLiteralLike(flags)) return ["r", "rs", "sr"].includes(flags.text);
  if (ts.isNumericLiteral(flags)) return Number(flags.text) === 0;
  return binding(ctx, flags) === "fs.constants.O_RDONLY";
}

export default function fsWrite(ctx) {
  for (const file of ctx.product) ctx.visit(file, node => {
    checkModuleAccess(ctx, file, node);
    if (file.startsWith("server/store/")) return;
    if (ts.isExportDeclaration(node) && /^(?:node:)?fs(?:\/promises)?$/.test(node.moduleSpecifier?.text)) {
      const clause = node.exportClause;
      if (!clause || ts.isNamespaceExport(clause)) ctx.at(file, node, "Do not forward the fs module outside server/store/");
      else for (const item of clause.elements) {
        const name = (item.propertyName ?? item.name).text;
        if (writes.has(name.replace(/Sync$/, "")) || ["promises", "default"].includes(name)) ctx.at(file, item, "Do not forward fs." + name);
      }
    }
    if (ts.isImportSpecifier(node) || ts.isBindingElement(node) || ts.isExportSpecifier(node) && !node.parent.parent.moduleSpecifier) {
      const name = binding(ctx, node.propertyName && ts.isExportSpecifier(node) ? node.propertyName : node.name);
      if (/^fs\.(?:promises\.)?/.test(name) && writes.has(name.split(".").at(-1).replace(/Sync$/, ""))) ctx.at(file, node, "Do not bind " + name + " outside server/store/");
    }
    if (!ts.isCallExpression(node)) {
      const value = ts.isVariableDeclaration(node) ? binding(ctx, node.initializer) : undefined;
      if (value?.startsWith("fs.") && writes.has(value.split(".").at(-1).replace(/Sync$/, ""))) ctx.at(file, node, "Do not bind " + value + " outside server/store/");
      return;
    }
    const target = binding(ctx, node.expression);
    const method = target?.match(/^fs\.(?:promises\.)?(?:open\(\)\.)?(\w+?)(?:Sync)?$/)?.[1];
    if (writes.has(method) || (method === "open" && !readOnly(ctx, node.arguments[1]))) ctx.at(file, node, "Use server/store/ for fs." + method);
  });
}
