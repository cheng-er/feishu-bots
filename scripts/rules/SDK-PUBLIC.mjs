import ts from "typescript";
import { property } from "../project.mjs";
import { forbiddenPath } from "../sdk-policy.mjs";

const banned = new Set(["DaemonClient", "invokePluginRpc"]);

export function publicClient(file, spec) {
  return file.startsWith("server/paseo/") && (spec === "@getpaseo/client" || spec === "@getpaseo/client/node");
}

export default function sdkPublic(ctx) {
  for (const file of ctx.product) {
    ctx.cover(file);
    for (const edge of ctx.moduleEdges(file)) {
      if (!publicClient(file, edge.spec) && forbiddenPath(edge.spec)) ctx.at(file, edge.node, "Not a public Paseo plugin SDK export: " + edge.spec);
    }
    ctx.visit(file, node => {
      const member = ts.isIdentifier(node) ? node.text : ts.isElementAccessExpression(node) ? property(node) : undefined;
      if (banned.has(member)) ctx.at(file, node, "Private SDK member: " + member);
    });
  }
}
