import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { project, walk } from "./project.mjs";
import layout from "./rules/LAYOUT.mjs";
import hermes from "./rules/HERMES.mjs";
import imports from "./rules/IMPORT.mjs";
import sdkPublic from "./rules/SDK-PUBLIC.mjs";
import larkLoader from "./rules/LARK-LOADER.mjs";
import dirname from "./rules/NO-DIRNAME.mjs";
import diag from "./rules/DIAG.mjs";
import fsWrite from "./rules/FS-WRITE.mjs";
import i18n from "./rules/I18N.mjs";
import corePure from "./rules/CORE-PURE.mjs";
import personal, { localPatterns } from "./rules/PERSONAL.mjs";
import packaging from "./rules/PACKAGE.mjs";
import windows from "./rules/WINDOWS.mjs";
import { keyOf, readLedger, reconcile } from "./rules/ALLOW.mjs";

const rules = {
  LAYOUT: layout, HERMES: hermes, IMPORT: imports, "SDK-PUBLIC": sdkPublic, "LARK-LOADER": larkLoader,
  "NO-DIRNAME": dirname, DIAG: diag, "FS-WRITE": fsWrite, I18N: i18n,
  PERSONAL: personal, PACKAGE: packaging, WINDOWS: windows, "CORE-PURE": corePure,
};
const ids = [...Object.keys(rules), "ALLOW"];
const emit = record => console.log(JSON.stringify(record));

function diagnostics(model, rule) {
  const covered = new Set(), hits = [], seen = new Set(), notices = [];
  const cover = file => covered.add(file);
  function issue(file, line, reason) {
    const row = { rule, file, line, reason };
    const key = JSON.stringify(row);
    if (!seen.has(key) || reason === "STALE_ALLOW") hits.push(row);
    seen.add(key);
  }
  function at(file, node, reason) {
    const source = model.sources.get(file);
    issue(file, source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, reason);
  }
  function visit(file, callback) { cover(file); walk(model.sources.get(file), callback); }
  function moduleEdges(file) { return model.edges(file, file === "index.client.tsx" || file.startsWith("client/") ? 1 : 0); }
  return { ...model, covered, hits, notices, cover, issue, at, visit, moduleEdges, notice: notice => notices.push({ rule, notice }) };
}

export function run() {
  const { values } = parseArgs({ options: { root: { type: "string" }, rule: { type: "string" } } });
  if (values.rule !== undefined && !ids.includes(values.rule)) throw new Error("Unknown rule: " + values.rule);
  const root = values.root === undefined ? fileURLToPath(new URL("../", import.meta.url)) : path.resolve(values.root);
  const local = localPatterns(root);
  function redact(value) {
    for (const [name, regex] of local ?? []) value = value.replace(new RegExp(regex, "gu"), () => "[personal:" + name + "]");
    return value;
  }
  try {
    return checkRules({ ...project(root), local }, values.rule, redact);
  } catch (error) {
    throw new Error(redact(error.message));
  }
}

function checkRules(model, selectedRule, redact) {
  const selected = new Set(selectedRule ? [selectedRule] : ids);
  const required = new Set(selected);
  const allow = diagnostics(model, "ALLOW");
  const ledger = readLedger(allow, ids);
  if (selected.has("ALLOW")) for (const item of ledger.values()) required.add(item.rule);
  const checked = new Set(), matched = new Set(), results = new Map();
  for (const [id, rule] of Object.entries(rules)) {
    if (!required.has(id)) continue;
    const ctx = diagnostics(model, id);
    rule(ctx);
    checked.add(id);
    ctx.hits = ctx.hits.filter(hit => {
      const key = keyOf(id, hit.file);
      if (!ledger.has(key)) return true;
      matched.add(key);
      return false;
    });
    results.set(id, ctx);
  }
  reconcile(allow, ledger, checked, matched);
  if (allow.hits.length) selected.add("ALLOW");
  results.set("ALLOW", allow);
  let failed = false, empty = false;
  for (const [rule, ctx] of results) {
    if (!selected.has(rule)) continue;
    for (const row of [...ctx.notices, ...ctx.hits]) emit(row.file ? { ...row, file: redact(row.file), reason: redact(row.reason) } : row);
    emit({ rule, covered: ctx.covered.size, violations: ctx.hits.length });
    if (!ctx.covered.size) { emit({ error: rule + ": zero covered files" }); empty = true; }
    if (ctx.hits.length) failed = true;
  }
  return empty ? 2 : failed ? 1 : 0;
}
