import ts from "typescript";
import { property } from "./project.mjs";

function builtin(text) {
  const name = text?.replace(/^node:/, "");
  if (name === "fs/promises") return "fs.promises";
  return ["fs", "process", "console"].includes(name) ? name : undefined;
}

export function binding(ctx, node, seen = new Set()) {
  if (!node || seen.has(node)) return undefined;
  seen.add(node);
  if (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node)) return binding(ctx, node.expression, seen);
  if (ts.isCallExpression(node)) {
    if ((ts.isIdentifier(node.expression) && node.expression.text === "require") || node.expression.kind === ts.SyntaxKind.ImportKeyword) return builtin(node.arguments[0]?.text);
    const callee = binding(ctx, node.expression, seen);
    return callee && callee + "()";
  }
  const member = property(node);
  if (member) {
    const owner = binding(ctx, node.expression, seen);
    return owner && owner + "." + member;
  }
  if (!ts.isIdentifier(node)) return undefined;
  const decl = ctx.checker.getSymbolAtLocation(node)?.declarations?.[0];
  if (!decl) return ["process", "console", "globalThis"].includes(node.text) ? node.text : undefined;
  if (ts.isImportSpecifier(decl) || ts.isNamespaceImport(decl) || ts.isImportClause(decl)) {
    let parent = decl.parent;
    while (parent && !ts.isImportDeclaration(parent)) parent = parent.parent;
    const module = builtin(parent?.moduleSpecifier.text);
    const name = ts.isImportSpecifier(decl) && (decl.propertyName ?? decl.name).text;
    return module && name && name !== "default" ? module + "." + name : module;
  }
  if (ts.isImportEqualsDeclaration(decl) && ts.isExternalModuleReference(decl.moduleReference)) return builtin(decl.moduleReference.expression.text);
  if (ts.isBindingElement(decl)) {
    const owner = binding(ctx, decl.parent.parent.initializer, seen);
    return owner && owner + "." + (decl.propertyName ?? decl.name).text;
  }
  if (ts.isVariableDeclaration(decl)) return binding(ctx, decl.initializer, seen);
}
