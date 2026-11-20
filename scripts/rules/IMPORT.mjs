import { entries } from "../project.mjs";

function permits(file, { spec, local }) {
  const shared = local?.startsWith("shared/");
  if (file === entries[1] || file.startsWith("client/")) return local ? shared || local.startsWith("client/") : ["react", "react-native", "zod"].includes(spec) || /^@getpaseo\/plugin\/client(?:\/|$)/.test(spec);
  if (file.startsWith("shared/")) return local ? shared : ["zod", "@getpaseo/plugin"].includes(spec);
  if (file.startsWith("server/core/")) return local ? shared || local.startsWith("server/core/") : spec === "zod";
  return local ? local !== entries[1] && !local.startsWith("client/") : !/^@getpaseo\/plugin\/client(?:\/|$)/.test(spec);
}

export default function imports(ctx) {
  function inspect(file, index) {
    if (!ctx.sources.has(file)) return;
    ctx.cover(file);
    for (const edge of ctx.edges(file, index)) {
      if (edge.problem || !permits(file, edge)) ctx.at(file, edge.node, edge.problem ?? "Forbidden dependency: " + edge.spec);
    }
  }
  for (const [index, graph] of ctx.graphs.entries()) for (const file of graph) inspect(file, index);
  for (const file of ctx.product) {
    if (!ctx.graphs.some(graph => graph.has(file))) inspect(file, file.startsWith("client/") ? 1 : 0);
  }
}
