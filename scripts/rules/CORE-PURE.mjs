import ts from "typescript";
import { property } from "../project.mjs";

const allowed = new Set([
  "Math", "JSON", "Object", "Array", "String", "Number", "Boolean", "BigInt", "Symbol", "Date",
  "Map", "Set", "WeakMap", "WeakSet", "Promise", "RegExp", "Error", "TypeError", "RangeError",
  "SyntaxError", "Intl", "TextEncoder", "TextDecoder", "Uint8Array", "ArrayBuffer", "DataView",
  "encodeURIComponent", "decodeURIComponent", "encodeURI", "decodeURI", "isFinite", "isNaN",
  "parseInt", "parseFloat", "structuredClone", "undefined", "NaN", "Infinity",
]);

function valueReference(node) {
  const parent = node.parent;
  if (ts.isMetaProperty(parent)) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if ((ts.isJsxOpeningElement(parent) || ts.isJsxClosingElement(parent) || ts.isJsxSelfClosingElement(parent)) && parent.tagName === node) {
    return !ts.isIntrinsicJsxName(node.text);
  }
  if (ts.isShorthandPropertyAssignment(parent) || ts.isExportAssignment(parent)) return true;
  if (ts.isDeclarationName(node) || ts.isIdentifierName(node)) return false;
  return ts.isInExpressionContext(node);
}

function typePosition(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isExpressionWithTypeArguments(parent) && !ts.isPartOfTypeNode(parent)) continue;
    if (ts.isTypeNode(parent) || ts.isInterfaceDeclaration(parent)) return true;
  }
  return false;
}

function localDeclaration(checker, node) {
  const symbol = checker.resolveName(node.text, node, ts.SymbolFlags.Value | ts.SymbolFlags.Alias, false);
  return symbol?.declarations?.find(declaration => declaration.getSourceFile() === node.getSourceFile());
}

function outerExpression(node) {
  while (ts.isOuterExpression(node.parent) && node.parent.expression === node) node = node.parent;
  return node;
}

function permittedDate(node) {
  const value = outerExpression(node);
  const parent = value.parent;
  if (parent.expression !== value) return false;
  if (ts.isNewExpression(parent)) return parent.arguments?.some(argument => !ts.isSpreadElement(argument));
  return ["parse", "UTC"].includes(property(parent));
}

function selectsRandom(pattern) {
  const members = ts.isObjectBindingPattern(pattern) ? pattern.elements :
    ts.isObjectLiteralExpression(pattern) ? pattern.properties : [];
  return members.some(member => {
    const key = ts.isBindingElement(member) ? member.propertyName ?? member.name : member.name;
    if (!key) return true;
    if (ts.isComputedPropertyName(key)) return !ts.isStringLiteralLike(key.expression) || key.expression.text === "random";
    return key.text === "random" || Boolean(member.dotDotDotToken);
  });
}

function referencesMath(checker, expression, seen = new Set()) {
  if (!expression) return false;
  const node = ts.skipOuterExpressions(expression);
  if (!ts.isIdentifier(node)) return false;
  const declaration = localDeclaration(checker, node);
  if (!declaration) return node.text === "Math";
  if (!ts.isVariableDeclaration(declaration) || seen.has(declaration)) return false;
  seen.add(declaration);
  return referencesMath(checker, declaration.initializer, seen);
}

function readsRandom(checker, node) {
  if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && referencesMath(checker, node.expression)) {
    const member = property(node);
    return member === undefined || member === "random";
  }
  if (ts.isVariableDeclaration(node) || ts.isBindingElement(node) || ts.isParameter(node)) {
    return referencesMath(checker, node.initializer) && selectsRandom(node.name);
  }
  return ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    referencesMath(checker, node.right) && selectsRandom(node.left);
}

export default function corePure(ctx) {
  for (const file of ctx.product.filter(file => file.startsWith("server/core/"))) ctx.visit(file, node => {
    if (typePosition(node)) return;
    let forbidden;
    if (ts.isIdentifier(node) && valueReference(node) && !localDeclaration(ctx.checker, node)) {
      if (!allowed.has(node.text) || (node.text === "Date" && !permittedDate(node))) forbidden = node.text;
    }
    if (readsRandom(ctx.checker, node)) forbidden = "Math.random";
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) forbidden = "import()";
    if (forbidden) ctx.at(file, node, "Forbidden core reference: " + forbidden);
  });
}
