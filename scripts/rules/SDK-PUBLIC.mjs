import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import ts from "typescript";
import { property } from "../project.mjs";

const require = createRequire(import.meta.url);
const name = "@getpaseo/plugin";
const sdk = JSON.parse(readFileSync(path.resolve(path.dirname(require.resolve(name)), "../package.json"), "utf8"));
const allowed = new Set(Object.keys(sdk.exports).filter(key => !key.startsWith("./internal/")).map(key => name + key.slice(1)));
const banned = new Set(["DaemonClient", "invokePluginRpc"]);

export default function sdkPublic(ctx) {
  for (const file of ctx.product) {
    ctx.cover(file);
    for (const edge of ctx.moduleEdges(file)) {
      if ((edge.spec?.startsWith("@getpaseo/") && !allowed.has(edge.spec)) || /(?:^|\/)daemon-client(?:\/|$)/.test(edge.spec)) ctx.at(file, edge.node, "Not a public Paseo plugin SDK export: " + edge.spec);
    }
    ctx.visit(file, node => {
      const member = ts.isIdentifier(node) ? node.text : ts.isElementAccessExpression(node) ? property(node) : undefined;
      if (banned.has(member)) ctx.at(file, node, "Private SDK member: " + member);
    });
  }
}
