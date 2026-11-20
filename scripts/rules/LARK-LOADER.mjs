import ts from "typescript";

const location = "server/channel/feishu/runtime-loader.ts";
function deferred(node) {
  if (!ts.isCallExpression(node)) return false;
  for (let parent = node.parent; parent; parent = parent.parent) if (ts.isFunctionLike(parent)) return true;
  return false;
}

export default function larkLoader(ctx) {
  for (const file of ctx.product) {
    ctx.cover(file);
    for (const edge of ctx.moduleEdges(file)) {
      if (!edge.typeOnly && /^@larksuiteoapi\/node-sdk(?:\/|$)/.test(edge.spec) && (file !== location || !deferred(edge.node))) ctx.at(file, edge.node, "Use import type / export type for types; load SDK values lazily inside the runtime loader");
    }
  }
}
