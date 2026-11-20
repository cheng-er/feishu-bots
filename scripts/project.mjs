import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

export const entries = ["index.server.ts", "index.client.tsx"];
export const isCode = file => /\.(?:[cm]?[jt]sx?)$/i.test(file);
export const tooling = file => /^(?:scripts|tests|docs)\//.test(file);
export const inFixture = file => file.startsWith("scripts/fixtures/");
export const relative = (root, absolute) => path.relative(root, absolute).split(path.sep).join("/");
export const textAt = (root, file) => readFileSync(path.join(root, file), "utf8");
export const readJson = (root, file) => {
  try { return JSON.parse(textAt(root, file)); }
  catch { throw new Error("Cannot read JSON: " + file); }
};

export function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, child => { walk(child, visit); });
}

export function property(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
}

function imports(source) {
  const edges = [];
  walk(source, node => {
    let specifier, typeOnly = false;
    if (ts.isImportDeclaration(node)) {
      specifier = node.moduleSpecifier;
      const clause = node.importClause;
      const names = clause?.namedBindings;
      typeOnly = !!clause?.isTypeOnly || (!clause?.name && names && ts.isNamedImports(names) && names.elements.length > 0 && names.elements.every(item => item.isTypeOnly));
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      specifier = node.moduleSpecifier;
      const names = node.exportClause;
      typeOnly = node.isTypeOnly || (names && ts.isNamedExports(names) && names.elements.length > 0 && names.elements.every(item => item.isTypeOnly));
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      specifier = node.moduleReference.expression;
      typeOnly = node.isTypeOnly;
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      specifier = node.argument.literal;
      typeOnly = true;
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      specifier = node.arguments[0];
      if (!specifier) { edges.push({ node, typeOnly: false }); return; }
    } else return;
    edges.push({ node, spec: ts.isStringLiteralLike(specifier) ? specifier.text : undefined, typeOnly: !!typeOnly });
  });
  return edges;
}

function inventory(root) {
  const files = [], links = [];
  function descend(folder) {
    for (const item of readdirSync(path.join(root, folder), { withFileTypes: true })) {
      const file = folder ? folder + "/" + item.name : item.name;
      if (["node_modules", ".git", ".local"].includes(item.name)) continue;
      if (item.isSymbolicLink()) links.push(file);
      else if (item.isFile()) files.push(file);
      else if (item.isDirectory() && file !== "scripts/fixtures") descend(file);
    }
  }
  descend("");
  return { files: files.sort(), links };
}

export function project(root) {
  const { files, links } = inventory(root);
  const available = new Set(files);
  const configs = entries.map((entry, index) => {
    if (!available.has(entry)) throw new Error("Missing entry: " + entry);
    const file = index ? "tsconfig.client.json" : "tsconfig.server.json";
    const filename = path.join(root, file);
    if (!existsSync(filename)) throw new Error("Missing config: " + file);
    const parsed = ts.getParsedCommandLineOfConfigFile(filename, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() { throw new Error("Invalid config: " + file); } });
    if (!parsed || parsed.errors.length) throw new Error("Invalid config: " + file);
    return parsed.options;
  });
  const sources = new Map();
  for (const file of files.filter(isCode)) {
    const source = ts.createSourceFile(path.join(root, file), textAt(root, file), ts.ScriptTarget.Latest, true);
    const problem = source.parseDiagnostics[0];
    if (problem) throw new Error(file + ":" + (source.getLineAndCharacterOfPosition(problem.start).line + 1) + " syntax error TS" + problem.code);
    sources.set(file, source);
  }
  const product = [...sources.keys()].filter(file => !tooling(file));
  const host = { fileExists: name => available.has(relative(root, name)), readFile: name => available.has(relative(root, name)) ? readFileSync(name, "utf8") : undefined };
  const cache = new Map();
  function edges(file, index) {
    const key = index + ":" + file;
    if (cache.has(key)) return cache.get(key);
    const list = imports(sources.get(file)).map(edge => {
      const spec = edge.spec;
      if (!spec) return { ...edge, problem: "Module name must be a literal" };
      const absolute = path.join(root, file);
      const target = ts.resolveModuleName(spec, absolute, configs[index], host).resolvedModule;
      if (target) return { ...edge, local: relative(root, target.resolvedFileName) };
      if (spec.startsWith(".") || path.isAbsolute(spec) || spec.startsWith("file:")) {
        const exact = relative(root, path.resolve(path.dirname(absolute), spec));
        if (available.has(exact)) return { ...edge, local: exact };
        return { ...edge, problem: "Missing or outside-root import: " + spec };
      }
      return edge;
    });
    cache.set(key, list);
    return list;
  }
  const graphs = entries.map((entry, index) => {
    const seen = new Set();
    function visit(file) {
      if (seen.has(file)) return;
      seen.add(file);
      if (sources.has(file)) for (const edge of edges(file, index)) if (edge.local) visit(edge.local);
    }
    visit(entry);
    return seen;
  });
  const compilerHost = ts.createCompilerHost({});
  compilerHost.getSourceFile = filename => sources.get(relative(root, filename));
  const checker = ts.createProgram([...sources.values()].map(source => source.fileName), { noResolve: true, noLib: true, types: [], allowJs: true }, compilerHost).getTypeChecker();
  return { root, files, links, sources, product, edges, graphs, checker };
}
