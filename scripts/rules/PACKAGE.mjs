import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { entries, readJson, textAt } from "../project.mjs";

const automatic = /^(?:package\.json|readme(?:\.[^/]*)?|licen[cs]e(?:\.[^/]*)?)$/i;
const allowedRoot = new Set([...entries, "paseo-plugin.json", "npm-shrinkwrap.json", "OVERVIEW.md", "OVERVIEW.zh-CN.md"]);
const runtimeDependencies = new Set(["@larksuiteoapi/node-sdk", "@getpaseo/client"]);
function publicFile(file) {
  const hidden = file.split("/").some(part => part.startsWith("."));
  if (file.includes("\\") || hidden) return false;
  return automatic.test(file) || allowedRoot.has(file) || /^(?:server|shared|assets|client)(?:\/|$)/.test(file);
}

function isRange(semver, value) {
  if (typeof value !== "string" || !value.trim() || !semver.validRange(value)) return false;
  return new semver.Range(value).set.some(group =>
    group.length !== 1 || group[0].operator !== "" || group[0].value === ""
  );
}

function npmCli() {
  const bin = path.dirname(process.execPath);
  const candidates = [process.env.npm_execpath, path.join(bin, "node_modules/npm/bin/npm-cli.js"), path.resolve(bin, "../lib/node_modules/npm/bin/npm-cli.js")];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const npm = path.join(dir, "npm");
    if (existsSync(npm)) candidates.push(realpathSync(npm), path.join(dir, "node_modules/npm/bin/npm-cli.js"));
  }
  const cli = candidates.find(file => file && path.basename(file) === "npm-cli.js" && existsSync(file));
  if (!cli) throw new Error("PACKAGE: npm CLI not found");
  return cli;
}

export default function packaging(ctx) {
  const cli = npmCli();
  const semver = createRequire(cli)("semver");
  const required = ["paseo-plugin.json", "package.json", "npm-shrinkwrap.json"];
  for (const file of required) {
    ctx.cover(file);
    if (!ctx.files.includes(file)) ctx.issue(file, 1, "Missing package metadata");
  }
  if (!required.every(file => ctx.files.includes(file))) return;
  const [manifest, pkg, lock] = required.map(file => readJson(ctx.root, file));
  if ([manifest, pkg, lock].some(value => !value || typeof value !== "object" || Array.isArray(value))) throw new Error("PACKAGE: expected metadata objects");
  const issue = (file, reason) => ctx.issue(file, 1, reason);
  const nonempty = value => typeof value === "string" && value.trim().length > 0;
  const range = manifest?.requirements?.paseo;
  if (!isRange(semver, range)) issue(required[0], "Expected a Paseo version range");
  if (manifest?.id !== "feishu-bots" || !nonempty(manifest.name) || !nonempty(manifest.description)) issue(required[0], "Invalid manifest identity");
  if (JSON.stringify(manifest.build) !== JSON.stringify([["npm", "ci", "--omit=dev", "--ignore-scripts"]])) issue(required[0], "Unexpected build command");
  if (manifest.translations !== undefined) {
    const translations = manifest.translations;
    const isMap = translations && typeof translations === "object" && !Array.isArray(translations);
    if (!isMap || Object.values(translations).some(item => !nonempty(item?.name) || !nonempty(item?.description))) {
      issue(required[0], "Invalid translated identity");
    }
  }
  if (pkg.name !== manifest.id || !semver.valid(pkg.version) || pkg.private === true) issue(required[1], "Invalid public package identity");
  const whitelist = Array.isArray(pkg.files) ? pkg.files : [];
  if (!whitelist.length || whitelist.some(file => !nonempty(file) || !publicFile(file))) issue(required[1], "Expected a public files whitelist");
  const deps = pkg.dependencies ?? {};
  const extraDeps = [pkg.optionalDependencies, pkg.peerDependencies].some(group => Object.keys(group ?? {}).length > 0);
  const names = Object.keys(deps);
  if (extraDeps || names.length !== runtimeDependencies.size || names.some(name => !runtimeDependencies.has(name))) {
    issue(required[1], "Unexpected runtime dependency set");
  }
  for (const [name, version] of Object.entries(deps)) {
    if (typeof version !== "string" || semver.valid(version) !== version) issue(required[1], "Runtime dependency is not pinned: " + name);
    if (lock.packages?.["node_modules/" + name]?.version !== version) issue(required[2], "Dependency pin mismatch: " + name);
  }
  if (lock.name !== pkg.name || lock.version !== pkg.version || !lock.packages?.[""]) issue(required[2], "Invalid shrinkwrap root");
  for (const field of ["dependencies", "devDependencies"]) {
    const locked = lock.packages?.[""]?.[field] ?? {};
    const declared = pkg[field] ?? {};
    if (Object.keys(locked).length !== Object.keys(declared).length || Object.keys(declared).some(name => locked[name] !== declared[name])) issue(required[2], "Root mismatch: " + field);
  }
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    if (key && (!entry?.resolved?.startsWith("https://registry.npmjs.org/") || !/^sha(?:1|256|384|512)-[A-Za-z0-9+/]+=*$/.test(entry?.integrity) || !entry.version)) issue(required[2], "Missing npmjs source or integrity: " + key);
  }
  for (const file of ctx.files.filter(file => /^OVERVIEW(?:\.[^/]+)?\.md$/i.test(file))) {
    if (/\bpaseo\s+plugin\s+(?:add|install)\b|\bnpm\s+(?:i|install|add)\b|\b(?:pnpm|yarn)\s+add\b/i.test(textAt(ctx.root, file))) issue(file, "Listing must omit installation commands");
  }
  let artifact;
  try {
    const output = execFileSync(process.execPath, [cli, "pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: ctx.root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 });
    [artifact] = JSON.parse(output);
  } catch { throw new Error("PACKAGE: npm pack --dry-run failed"); }
  const packed = new Set(artifact.files.map(item => item.path));
  for (const file of packed) {
    ctx.cover(file);
    const listed = whitelist.some(pattern => typeof pattern === "string" && (file === pattern || file.startsWith(pattern.replace(/\/$/, "") + "/") || path.posix.matchesGlob(file, pattern)));
    if (!publicFile(file) || (!automatic.test(file) && !listed)) issue(file, "Unexpected packed file");
  }
  for (const asset of [manifest.icon, ...(Array.isArray(manifest.media) ? manifest.media : [])].filter(value => value !== undefined)) {
    if (typeof asset !== "string" || !publicFile(asset) || !packed.has(asset)) issue(required[0], "Manifest asset missing from public package");
  }
  if (manifest.media !== undefined && !Array.isArray(manifest.media)) issue(required[0], "Expected a media list");
  for (const file of [...required, ...entries, "README.md"]) if (!packed.has(file)) issue(file, "Required file not packed");
  for (const file of packed) {
    if (!ctx.sources.has(file)) continue;
    const index = file.startsWith("client/") || file === entries[1] ? 1 : 0;
    for (const edge of ctx.edges(file, index)) {
      if (edge.problem || (edge.local && !packed.has(edge.local))) ctx.at(file, edge.node, edge.problem ?? "Local import not packed: " + edge.local);
    }
  }
}
