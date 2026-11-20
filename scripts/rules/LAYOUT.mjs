import path from "node:path";
import { entries, isCode, tooling } from "../project.mjs";

export default function layout(ctx) {
  for (const file of [...ctx.files, ...ctx.links]) {
    ctx.cover(file);
    if (isCode(file) && !entries.includes(file) && !tooling(file) && !/^(?:server|client|shared)\//.test(file)) ctx.issue(file, 1, "Code outside plugin layers");
  }
  for (const [index, graph] of ctx.graphs.entries()) for (const file of graph) {
    if (tooling(file)) ctx.issue(file, 1, "Development file reachable from entry");
    if (!ctx.sources.has(file)) continue;
    for (const edge of ctx.edges(file, index)) {
      if (edge.problem && edge.spec?.startsWith(".") && tooling(path.posix.join(path.posix.dirname(file), edge.spec))) ctx.at(file, edge.node, "Import points into a development directory");
    }
  }
}
