import type { Approval, ApprovalChoice, Job, PluginState } from "../../shared/state.ts";
import type { AgentProgress, CardAction, PermissionDetailType, PermissionRequest, RespondResult, SendResult } from "./types.ts";
import { backoff } from "./backoff.ts";
import { buttonRow, escapeMarkdown, fillTemplate, header, note, text } from "../../shared/card-kit.ts";

export const APPROVAL_MAX_FAILURES = 3;
export const APPROVAL_RATE_LIMIT_MIN_MS = 5000;
export const APPROVAL_TITLE_MAX = 200;
export const APPROVAL_BODY_MAX = 1500;
export const ALLOW_TASK_CHOICE_ID = "allow_task";

const RATE_LIMIT_MAX_MS = 3_600_000;
const CHOICE_LABEL_MAX = 100;
const ACTION_ID_MAX = 60;
const CHOICE_LIMIT = 4;
const HEX32 = /^[0-9a-f]{32}$/;
const AUTO_DIR_SUFFIX = /-[0-9a-f]{32}$/;

export type RiskLevel = "low" | "medium" | "high";

export type ApprovalPathCheck = {
  /** Filesystem realpath-verified containment (true = verified inside cwd, false = outside/error/non-local). */
  pathWithinCwd?: boolean;
  /** Canonical realpath of cwd when verified locally. */
  resolvedCwd?: string | null;
};

export type ApprovalViewMeta = {
  detailType: PermissionDetailType | null;
  detail: string | null;
  toolName: string | null;
  risk: RiskLevel;
  cwd: string | null;
  autoAllowKey: string | null;
};

/** Single source of truth for high-risk classification, alias canonicalization, and auto-allow guards. */
export const HIGH_RISK_RULES = {
  aliases: {
    rm: "Remove-Item",
    ri: "Remove-Item",
    rmdir: "Remove-Item",
    rd: "Remove-Item",
    del: "Remove-Item",
    erase: "Remove-Item",
    sc: "Set-Content",
    clc: "Clear-Content",
    cli: "Clear-Item",
    rp: "Remove-ItemProperty",
    mi: "Move-Item",
    move: "Move-Item",
    mv: "Move-Item",
    ni: "New-Item",
    iex: "Invoke-Expression",
    iwr: "Invoke-WebRequest",
    curl: "Invoke-WebRequest",
    wget: "Invoke-WebRequest",
    irm: "Invoke-RestMethod",
    saps: "Start-Process",
    start: "Start-Process",
    icm: "Invoke-Command",
  } as const,
  delete: [
    "remove-item",
    "clear-content",
    "clear-item",
    "remove-itemproperty",
    "shred",
    "unlink",
  ] as const,
  git: [
    { sub: "push", flags: ["--force", "-f", "--force-with-lease"] as const, shortFlag: "f" },
    { sub: "reset", flags: ["--hard"] as const },
    { sub: "clean", flags: [] as const },
    { sub: "checkout", flags: ["--"] as const },
    { sub: "branch", flags: ["-D"] as const, combinedFlags: [["-d", "--delete"], ["-f", "--force"]] as const },
  ] as const,
  diskSystem: ["format", "mkfs", "dd", "diskpart", "shutdown", "reboot", "stop-computer", "restart-computer"] as const,
  database: ["DROP TABLE", "DROP DATABASE", "TRUNCATE"] as const,
  pipeRemoteScript: {
    fetch: ["invoke-webrequest", "invoke-restmethod"] as const,
    exec: ["sh", "bash", "zsh", "dash", "ash", "ksh", "fish", "pwsh", "powershell", "invoke-expression"] as const,
  } as const,
  outsideCwdActions: ["edit", "write"] as const,
  nonSimpleTokens: [";", "&&", "||", "|", ">", "<", "`", "$(", "%(", "\n", "\r"] as const,
  wrapperCommands: [
    "sudo",
    "env",
    "command",
    "builtin",
    "nohup",
    "nice",
    "time",
    "exec",
    "xargs",
    "wsl",
  ] as const,
  autoAllowWhitelist: {
    inspect: [
      "ls",
      "dir",
      "get-childitem",
      "cat",
      "type",
      "get-content",
      "pwd",
      "get-location",
      "echo",
      "write-output",
      "rg",
      "grep",
      "findstr",
      "select-string",
      "wc",
      "head",
      "tail",
      "which",
      "where",
      "get-command",
    ] as const,
    devTools: [
      "git",
      "npm",
      "pnpm",
      "yarn",
      "tsc",
      "eslint",
      "prettier",
    ] as const,
  } as const,
  autoAllowEvalFlags: [
    "-c",
    "-e",
    "--eval",
    "--exec",
    "-command",
    "--command",
    "--script-shell",
  ] as const,
  subcommandPrograms: ["git", "npm", "pnpm", "yarn"] as const,
  blockedSubcommands: {
    npm: ["exec", "x", "create", "init"] as const,
    pnpm: ["dlx", "exec", "create"] as const,
    yarn: ["dlx", "exec", "create"] as const,
  } as const,
  gitBlockedGlobalFlags: [
    "-c",
    "-C",
    "--config-env",
    "--exec-path",
    "--git-dir",
    "--work-tree",
  ] as const,
  gitBuiltinSubcommands: [
    "status",
    "diff",
    "log",
    "show",
    "branch",
    "checkout",
    "switch",
    "restore",
    "add",
    "commit",
    "fetch",
    "pull",
    "push",
    "merge",
    "rebase",
    "cherry-pick",
    "revert",
    "reset",
    "stash",
    "tag",
    "remote",
    "rev-parse",
    "rev-list",
    "ls-files",
    "ls-tree",
    "ls-remote",
    "blame",
    "grep",
    "shortlog",
    "describe",
    "reflog",
    "mv",
    "init",
    "clone",
    "worktree",
    "apply",
    "format-patch",
    "am",
    "notes",
    "range-diff",
    "check-ignore",
    "cat-file",
    "hash-object",
    "merge-base",
    "name-rev",
    "show-ref",
    "symbolic-ref",
    "for-each-ref",
    "help",
    "version",
    "whatchanged",
    "sparse-checkout",
  ] as const,
} as const;

const COMMAND_ALIAS_MAP = new Map<string, string>(
  Object.entries(HIGH_RISK_RULES.aliases).map(([alias, target]) => [alias.toLowerCase(), target.toLowerCase()]),
);
const DELETE_COMMANDS = new Set<string>(HIGH_RISK_RULES.delete);
const DISK_SYSTEM_COMMANDS = new Set<string>(HIGH_RISK_RULES.diskSystem);
const REMOTE_FETCH_COMMANDS = new Set<string>(HIGH_RISK_RULES.pipeRemoteScript.fetch);
const SHELL_EXEC_COMMANDS = new Set<string>(HIGH_RISK_RULES.pipeRemoteScript.exec);
const OUTSIDE_CWD_ACTIONS = new Set<string>(HIGH_RISK_RULES.outsideCwdActions);
const WRAPPER_COMMANDS = new Set<string>(HIGH_RISK_RULES.wrapperCommands);
const AUTO_ALLOW_WHITELIST = new Set<string>([
  ...HIGH_RISK_RULES.autoAllowWhitelist.inspect,
  ...HIGH_RISK_RULES.autoAllowWhitelist.devTools,
]);
const SUBCOMMAND_PROGRAMS = new Set<string>(HIGH_RISK_RULES.subcommandPrograms);
const BLOCKED_SUBCOMMANDS = new Map<string, ReadonlySet<string>>(
  Object.entries(HIGH_RISK_RULES.blockedSubcommands).map(([prog, subs]) => [prog, new Set<string>(subs)]),
);
const GIT_BUILTIN_SUBCOMMANDS = new Set<string>(HIGH_RISK_RULES.gitBuiltinSubcommands);
const GIT_SAFE_NOARG_GLOBAL_FLAGS = new Set([
  "--no-pager",
  "--paginate",
  "--no-replace-objects",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
]);
const PKG_SAFE_NOARG_FLAGS = new Set(["-s", "--silent", "-q", "--quiet"]);
const DATABASE_PATTERNS = HIGH_RISK_RULES.database.map(phrase => {
  const body = phrase.trim().split(/\s+/).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
  return new RegExp(`(?<![A-Za-z0-9_.-])${body}(?![A-Za-z0-9_.-])`, "i");
});
const EXEC_EXT_RE = /\.(?:exe|cmd|bat|ps1|com)$/i;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

function resolveCommandAlias(program: string): string {
  return COMMAND_ALIAS_MAP.get(program) ?? program;
}

export type ApprovalTexts = Record<"approvalAllow" | "approvalDeny" | "approvalAllowed" | "approvalDenied" |
  "approvalChosen" | "approvalAnswering" | "approvalElsewhere" | "approvalAnswerInPaseo" | "approvalRetry" |
  "approvalForbidden" | "approvalStale" | "approvalTitleTool" | "approvalTitlePlan" |
  "approvalTitleQuestion" | "approvalAllowTask" | "approvalAllowTaskHint" | "approvalAllowedTask" |
  "approvalRiskLow" | "approvalRiskMedium" | "approvalRiskHigh" | "approvalRiskSep" |
  "approvalActionShell" | "approvalActionEdit" | "approvalActionWrite" | "approvalActionRead" |
  "approvalActionSearch" | "approvalActionFetch" | "approvalInDirRun" | "approvalInDirAction" |
  "approvalQuestionHint" | "approvalPlanPrompt", string>;

export type ActionVerdict =
  | { kind: "ignore" } | { kind: "stale" } | { kind: "forbidden" }
  | { kind: "settled"; approval: Approval }
  | { kind: "accept"; approval: Approval; choice: ApprovalChoice };

function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  let cut = value.slice(0, max - 1);
  const last = cut.length > 0 ? cut.charCodeAt(cut.length - 1) : 0;
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut + "…";
}

function codeFence(content: string): string {
  let maxRun = 0;
  const runs = content.match(/`+/g);
  if (runs) {
    for (const run of runs) if (run.length > maxRun) maxRun = run.length;
  }
  const fence = "`".repeat(Math.max(3, maxRun + 1));
  return fence + "\n" + content + "\n" + fence;
}

// ---------- Pure path normalization & containment (no node:path in server/core) ----------

type ParsedPath = { root: string; segments: string[]; caseInsensitive: boolean; escaped: boolean };

function parsePath(raw: string): { root: string; relative: boolean; parts: string[]; caseInsensitive: boolean } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const slash = trimmed.replaceAll("\\", "/");
  const winDrive = /^([A-Za-z]):(?:\/(.*))?$/.exec(slash);
  if (winDrive) {
    const rest = winDrive[2] ?? "";
    // Drive-relative paths like "C:foo" without a leading slash are treated as ambiguous/untrusted.
    if (slash.length > 2 && slash[2] !== "/") return null;
    return { root: winDrive[1].toLowerCase() + ":", relative: false, parts: rest.split("/"), caseInsensitive: true };
  }
  if (slash.startsWith("//")) {
    const unc = /^\/\/([^/]+)\/([^/]+)(?:\/(.*))?$/.exec(slash);
    if (!unc) return null;
    return {
      root: "//" + unc[1].toLowerCase() + "/" + unc[2].toLowerCase(),
      relative: false,
      parts: (unc[3] ?? "").split("/"),
      caseInsensitive: true,
    };
  }
  if (slash.startsWith("/")) {
    return { root: "/", relative: false, parts: slash.slice(1).split("/"), caseInsensitive: false };
  }
  return { root: "", relative: true, parts: slash.split("/"), caseInsensitive: false };
}

function collapseParts(initial: string[], parts: string[], caseInsensitive: boolean): { segments: string[]; escaped: boolean } {
  const segments = [...initial];
  let escaped = false;
  for (const rawPart of parts) {
    if (!rawPart || rawPart === ".") continue;
    if (rawPart === "..") {
      if (segments.length === 0) escaped = true;
      else segments.pop();
    } else {
      segments.push(caseInsensitive ? rawPart.toLowerCase() : rawPart);
    }
  }
  return { segments, escaped };
}

function normalizeAbsolutePath(raw: string): ParsedPath | null {
  const parsed = parsePath(raw);
  if (!parsed || parsed.relative) return null;
  const { segments, escaped } = collapseParts([], parsed.parts, parsed.caseInsensitive);
  return { root: parsed.root, segments, caseInsensitive: parsed.caseInsensitive, escaped };
}

function resolveAgainstCwd(targetRaw: string, cwdRaw: string): { target: ParsedPath; base: ParsedPath } | null {
  const base = normalizeAbsolutePath(cwdRaw);
  if (!base || base.escaped) return null;
  const parsed = parsePath(targetRaw);
  if (!parsed) return null;
  if (parsed.relative) {
    const { segments, escaped } = collapseParts(base.segments, parsed.parts, base.caseInsensitive);
    return { target: { root: base.root, segments, caseInsensitive: base.caseInsensitive, escaped }, base };
  }
  const { segments, escaped } = collapseParts([], parsed.parts, parsed.caseInsensitive);
  return { target: { root: parsed.root, segments, caseInsensitive: parsed.caseInsensitive, escaped }, base };
}

/** Returns true if targetPath resolves inside cwd, false if outside/invalid, null if either path is missing. */
export function isPathWithinCwd(targetPath: string | null | undefined, cwd: string | null | undefined): boolean | null {
  if (!targetPath?.trim() || !cwd?.trim()) return null;
  const resolved = resolveAgainstCwd(targetPath, cwd);
  if (!resolved) return false;
  const { target, base } = resolved;
  if (target.escaped || target.root !== base.root) return false;
  if (target.segments.length < base.segments.length) return false;
  for (let i = 0; i < base.segments.length; i++) {
    if (target.segments[i] !== base.segments[i]) return false;
  }
  return true;
}

function normalizedCwdKey(cwd: string | null | undefined): string | null {
  if (!cwd?.trim()) return null;
  const norm = normalizeAbsolutePath(cwd);
  if (!norm || norm.escaped) return null;
  return norm.root + "/" + norm.segments.join("/");
}

function shortDirName(cwd: string | null | undefined): string | null {
  if (!cwd?.trim()) return null;
  const base = cwd.trim().split(/[\\/]/).filter(Boolean).pop() ?? "";
  if (!base) return null;
  const stripped = base.replace(AUTO_DIR_SUFFIX, "");
  return stripped || base;
}

// ---------- Pure shell tokenizer & high-risk command detector ----------

function splitPipelines(command: string): { pipelines: string[][]; hasSubstitution: boolean } {
  const pipelines: string[][] = [];
  let currentPipeline: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let hasSubstitution = false;

  const pushSegment = () => {
    const trimmed = current.trim();
    if (trimmed) currentPipeline.push(trimmed);
    current = "";
  };
  const pushPipeline = () => {
    pushSegment();
    if (currentPipeline.length > 0) pipelines.push(currentPipeline);
    currentPipeline = [];
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1];
    if (quote === "'") {
      if (ch === "'") quote = null;
      current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && next === '"') {
        current += ch + next;
        i++;
        continue;
      }
      if (ch === "$" && next === "(") hasSubstitution = true;
      if (ch === "`") hasSubstitution = true;
      if (ch === '"') quote = null;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "$" && next === "(") {
      hasSubstitution = true;
      current += ch;
      continue;
    }
    if (ch === "`") {
      hasSubstitution = true;
      current += ch;
      continue;
    }
    if (ch === "\n" || ch === "\r" || ch === ";") {
      pushPipeline();
      continue;
    }
    if (ch === "&" && next === "&") {
      pushPipeline();
      i++;
      continue;
    }
    if (ch === "|" && next === "|") {
      pushPipeline();
      i++;
      continue;
    }
    if (ch === "|") {
      pushSegment();
      continue;
    }
    if (ch === "&") {
      pushPipeline();
      continue;
    }
    current += ch;
  }
  pushPipeline();
  return { pipelines, hasSubstitution };
}

const UNQUOTED_WIN_EXEC_RE = /^([A-Za-z]:[\\/][^;\r\n|><`&"']+?\.(?:exe|cmd|bat|ps1|com))(?=\s|$)/i;
const UNQUOTED_WIN_PATH_PREFIX_RE = /^[A-Za-z]:[\\/]/;

function tokenizeSegment(segment: string): string[] {
  const leading = segment.trimStart();
  const winExec = UNQUOTED_WIN_EXEC_RE.exec(leading);
  if (winExec) {
    return [winExec[1], ...tokenizeSegment(leading.slice(winExec[1].length))];
  }
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    const next = segment[i + 1];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && next === '"') {
        current += '"';
        i++;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (inToken) tokens.push(current);
  return tokens;
}

function normalizeProgramName(token: string | undefined): string | null {
  if (!token) return null;
  const cleaned = token.replace(/^[({!]+/, "").replace(/[)};]+$/, "").trim();
  if (!cleaned || cleaned.startsWith("-")) return null;
  const base = cleaned.split(/[\\/]/).pop() ?? "";
  if (!base) return null;
  const noExt = base.replace(EXEC_EXT_RE, "").toLowerCase();
  return /[a-z0-9]/.test(noExt) ? noExt : null;
}

const SUDO_ARG_FLAGS = new Set(["-u", "-g", "-p", "-C", "-h", "-r", "-t", "-U"]);
const XARGS_ARG_FLAGS = new Set(["-I", "-L", "-n", "-P", "-s", "-d", "-E", "-a"]);
const WSL_ARG_FLAGS = new Set(["-d", "--distribution", "-u", "--user", "--cd", "--shell-type"]);
const GIT_GLOBAL_ARG_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env"]);

function unwrapCommand(tokens: string[]): { program: string; args: string[] } | null {
  let i = 0;
  while (i < tokens.length) {
    const raw = tokens[i];
    if (raw === "(" || raw === "{" || raw === "!" || ENV_ASSIGN_RE.test(raw)) {
      i++;
      continue;
    }
    const rawProg = normalizeProgramName(raw);
    if (!rawProg) return null;
    const prog = resolveCommandAlias(rawProg);
    if (WRAPPER_COMMANDS.has(prog)) {
      i++;
      while (i < tokens.length) {
        const arg = tokens[i];
        if (arg === "--") { i++; break; }
        const argLower = arg.toLowerCase();
        if (prog === "wsl" && (argLower === "-e" || argLower === "--exec")) { i++; break; }
        if (prog === "env" && ENV_ASSIGN_RE.test(arg)) { i++; continue; }
        if (arg.startsWith("-")) {
          i++;
          if ((prog === "sudo" && SUDO_ARG_FLAGS.has(arg)) ||
              (prog === "xargs" && XARGS_ARG_FLAGS.has(arg)) ||
              (prog === "nice" && arg === "-n") ||
              (prog === "wsl" && WSL_ARG_FLAGS.has(argLower))) {
            i++;
          }
          continue;
        }
        break;
      }
      continue;
    }
    return { program: prog, args: tokens.slice(i + 1) };
  }
  return null;
}

function isHighRiskGit(args: string[]): boolean {
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === "--") return false;
    if (arg.startsWith("-")) {
      i++;
      if (GIT_GLOBAL_ARG_FLAGS.has(arg)) i++;
      continue;
    }
    break;
  }
  const sub = args[i]?.toLowerCase();
  if (!sub) return false;
  const subArgs = args.slice(i + 1);
  for (const rule of HIGH_RISK_RULES.git) {
    if (rule.sub !== sub) continue;
    if (rule.flags.length === 0) return true;
    if ((rule.flags as readonly string[]).includes("--") && subArgs.includes("--")) return true;
    const preDashArgs: string[] = [];
    for (const arg of subArgs) {
      if (arg === "--") break;
      preDashArgs.push(arg);
    }
    for (const arg of preDashArgs) {
      const lower = arg.toLowerCase();
      for (const flag of rule.flags) {
        if (flag === "--") continue;
        const caseSensitiveShort = /^-[A-Z]$/.test(flag);
        if (caseSensitiveShort
          ? arg === flag
          : (lower === flag.toLowerCase() || (flag.startsWith("--") && lower.startsWith(flag.toLowerCase() + "=")))) {
          return true;
        }
      }
      if ("shortFlag" in rule && rule.shortFlag && /^-[a-zA-Z]+$/.test(arg) && lower.includes(rule.shortFlag)) {
        return true;
      }
    }
    if ("combinedFlags" in rule && rule.combinedFlags) {
      const matched = rule.combinedFlags.every(group =>
        preDashArgs.some(arg => group.some(flag => (/^-[A-Z]$/.test(flag) ? arg === flag : arg.toLowerCase() === flag.toLowerCase()))),
      );
      if (matched) return true;
    }
  }
  return false;
}

function extractInlineSubcommands(program: string, args: string[]): string[] {
  const subs: string[] = [];
  if (program === "cmd") {
    for (let i = 0; i < args.length; i++) {
      const lower = args[i].toLowerCase();
      if ((lower === "/c" || lower === "/k") && i + 1 < args.length) {
        subs.push(args.slice(i + 1).join(" "));
        break;
      }
    }
  } else if (program === "sh" || program === "bash" || program === "zsh" || program === "dash" || program === "ash" || program === "ksh") {
    for (let i = 0; i < args.length; i++) {
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(args[i]) && i + 1 < args.length) {
        subs.push(args[i + 1]);
        break;
      }
    }
  } else if (program === "powershell" || program === "pwsh") {
    for (let i = 0; i < args.length; i++) {
      const lower = args[i].toLowerCase();
      if ((lower === "-c" || lower === "-command") && i + 1 < args.length) {
        subs.push(args.slice(i + 1).join(" "));
        break;
      }
    }
  } else if (program === "invoke-expression") {
    if (args.length > 0) subs.push(args.join(" "));
  } else if (program === "start-process") {
    const inner: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const lower = args[i].toLowerCase();
      if (lower === "-filepath" || lower === "-argumentlist" || lower === "-args") continue;
      if (lower.startsWith("-") && inner.length === 0) continue;
      inner.push(args[i]);
    }
    if (inner.length > 0) subs.push(inner.join(" "));
  } else if (program === "find") {
    for (let i = 0; i < args.length; i++) {
      const lower = args[i].toLowerCase();
      if (lower === "-exec" || lower === "-execdir" || lower === "-ok") {
        const inner: string[] = [];
        for (let j = i + 1; j < args.length; j++) {
          if (args[j] === ";" || args[j] === "\\;" || args[j] === "+") break;
          inner.push(args[j]);
        }
        if (inner.length > 0) subs.push(inner.join(" "));
      }
    }
  }
  return subs;
}

function extractSubstitutions(command: string): string[] {
  const found: string[] = [];
  let i = 0;
  while (i < command.length) {
    if (command[i] === "$" && command[i + 1] === "(") {
      let depth = 1;
      let j = i + 2;
      while (j < command.length && depth > 0) {
        if (command[j] === "(") depth++;
        else if (command[j] === ")") depth--;
        j++;
      }
      if (depth === 0) found.push(command.slice(i + 2, j - 1));
      i = j;
      continue;
    }
    if (command[i] === "`") {
      const end = command.indexOf("`", i + 1);
      if (end > i) {
        found.push(command.slice(i + 1, end));
        i = end + 1;
        continue;
      }
    }
    i++;
  }
  return found;
}

function isHighRiskCommand(command: string, depth = 0): boolean {
  if (!command.trim() || depth > 4) return false;
  if (DATABASE_PATTERNS.some(pattern => pattern.test(command))) return true;

  const { pipelines, hasSubstitution } = splitPipelines(command);
  for (const pipeline of pipelines) {
    let sawRemoteFetch = false;
    for (const segment of pipeline) {
      const tokens = tokenizeSegment(segment);
      const unwrapped = unwrapCommand(tokens);
      if (!unwrapped) continue;
      const { program, args } = unwrapped;
      if (sawRemoteFetch && SHELL_EXEC_COMMANDS.has(program)) return true;
      if (REMOTE_FETCH_COMMANDS.has(program)) sawRemoteFetch = true;
      if (DELETE_COMMANDS.has(program)) return true;
      if (DISK_SYSTEM_COMMANDS.has(program) || program.startsWith("mkfs.")) return true;
      if (program === "git" && isHighRiskGit(args)) return true;
      for (const sub of extractInlineSubcommands(program, args)) {
        if (isHighRiskCommand(sub, depth + 1)) return true;
      }
    }
  }

  if (hasSubstitution) {
    for (const inner of extractSubstitutions(command)) {
      if (isHighRiskCommand(inner, depth + 1)) return true;
    }
  }
  return false;
}

function isSimpleCommand(command: string): boolean {
  for (const token of HIGH_RISK_RULES.nonSimpleTokens) {
    if (command.includes(token)) return false;
  }
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (/^[({\[!&]/.test(trimmed)) return false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    const next = trimmed[i + 1];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && next === '"') { i++; continue; }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "&") return false;
  }
  return quote === null;
}

function hasAutoAllowEvalFlag(args: readonly string[]): boolean {
  for (const arg of args) {
    const lower = arg.toLowerCase();
    for (const flag of HIGH_RISK_RULES.autoAllowEvalFlags) {
      if (lower === flag || lower.startsWith(flag + "=")) return true;
    }
  }
  return false;
}

function isBlockedGitGlobalFlag(arg: string): boolean {
  const lower = arg.toLowerCase();
  for (const flag of HIGH_RISK_RULES.gitBlockedGlobalFlags) {
    if (/^-[A-Za-z]$/.test(flag)) {
      if (arg === flag || arg.startsWith(flag)) return true;
    } else {
      const flagLower = flag.toLowerCase();
      if (lower === flagLower || lower.startsWith(flagLower + "=")) return true;
    }
  }
  return false;
}

function extractShellAutoAllow(command: string): { program: string; key: string } | null {
  if (!isSimpleCommand(command)) return null;
  const trimmed = command.trim();
  const tokens = tokenizeSegment(trimmed);
  if (tokens.length === 0) return null;
  if (ENV_ASSIGN_RE.test(tokens[0])) return null;
  // Unquoted Windows path without an executable extension followed by spaces is ambiguous (e.g. C:\Program Files\...).
  if (UNQUOTED_WIN_PATH_PREFIX_RE.test(trimmed) && !EXEC_EXT_RE.test(tokens[0]) && tokens.length > 1) return null;
  const rawProgram = normalizeProgramName(tokens[0]);
  if (!rawProgram) return null;
  const program = resolveCommandAlias(rawProgram);
  if (!AUTO_ALLOW_WHITELIST.has(program)) return null;
  if (DELETE_COMMANDS.has(program) || DISK_SYSTEM_COMMANDS.has(program) || program.startsWith("mkfs.")) return null;

  const args = tokens.slice(1);
  if (hasAutoAllowEvalFlag(args)) return null;

  if (SUBCOMMAND_PROGRAMS.has(program)) {
    let i = 0;
    while (i < args.length) {
      const arg = args[i];
      if (arg === "--") return null;
      if (arg.startsWith("-")) {
        if (program === "git") {
          if (isBlockedGitGlobalFlag(arg) || !GIT_SAFE_NOARG_GLOBAL_FLAGS.has(arg.toLowerCase())) return null;
        } else if (!PKG_SAFE_NOARG_FLAGS.has(arg.toLowerCase())) {
          return null;
        }
        i++;
        continue;
      }
      break;
    }
    const sub = args[i]?.toLowerCase();
    if (!sub || !/^[a-z0-9][a-z0-9-]*$/.test(sub)) return null;
    if (program === "git") {
      if (!GIT_BUILTIN_SUBCOMMANDS.has(sub)) return null;
    } else if (BLOCKED_SUBCOMMANDS.get(program)?.has(sub)) {
      return null;
    }
    return { program, key: `shell:${program}:${sub}` };
  }

  return { program, key: `shell:${program}` };
}

function structuredTargetPath(request: PermissionRequest): string | null {
  return typeof request.targetPath === "string" && request.targetPath.trim().length > 0
    ? request.targetPath
    : null;
}

function structuredShellCommand(request: PermissionRequest): string | null {
  if (request.command !== undefined) {
    return typeof request.command === "string" && request.command.trim().length > 0
      ? request.command
      : null;
  }
  return typeof request.detail === "string" && request.detail.trim().length > 0
    ? request.detail
    : null;
}

// ---------- Exported pure risk & auto-allow classifiers ----------

export function assessApprovalRisk(request: PermissionRequest, cwd?: string | null, pathCheck?: ApprovalPathCheck): RiskLevel {
  const detailType = request.detailType ?? null;
  if (detailType === "read" || detailType === "search") return "low";
  if (detailType === "shell") {
    const candidates = [request.command, request.detail, request.description];
    for (const candidate of candidates) {
      if (typeof candidate === "string" && candidate.trim() && isHighRiskCommand(candidate)) return "high";
    }
    return "medium";
  }
  if (detailType !== null && OUTSIDE_CWD_ACTIONS.has(detailType)) {
    if (pathCheck?.pathWithinCwd === false) return "high";
    if (pathCheck?.pathWithinCwd === true) return "medium";
    const targetPath = structuredTargetPath(request);
    if (targetPath === null) return "high";
    const within = isPathWithinCwd(targetPath, cwd);
    if (within === false) return "high";
    if (within === null && /(?:^|[\\/])\.\.(?:$|[\\/])/.test(targetPath)) return "high";
    return "medium";
  }
  if (detailType === "fetch") return "medium";
  return "medium";
}

export function approvalAutoAllowKey(request: PermissionRequest, cwd?: string | null, pathCheck?: ApprovalPathCheck): string | null {
  if (request.kind !== "tool") return null;
  if (assessApprovalRisk(request, cwd, pathCheck) === "high") return null;
  const detailType = request.detailType ?? null;
  if (detailType === "shell") {
    const command = structuredShellCommand(request);
    if (command === null) return null;
    return extractShellAutoAllow(command)?.key ?? null;
  }
  if (detailType !== null && OUTSIDE_CWD_ACTIONS.has(detailType)) {
    const targetPath = structuredTargetPath(request);
    if (targetPath === null) return null;
    if (pathCheck?.pathWithinCwd === false) return null;
    const effectiveCwd = pathCheck?.resolvedCwd ?? cwd;
    const cwdKey = normalizedCwdKey(effectiveCwd);
    if (cwdKey === null) return null;
    if (pathCheck?.pathWithinCwd === undefined && isPathWithinCwd(targetPath, cwd) !== true) return null;
    return detailType + ":" + cwdKey;
  }
  switch (detailType) {
    case "read": return structuredTargetPath(request) !== null ? "read" : null;
    case "search": return "search";
    case "fetch": return "fetch";
    default: return null;
  }
}

export function approvalAutoAllowTarget(request: PermissionRequest): string {
  if (request.detailType === "shell") {
    const command = structuredShellCommand(request);
    return ((command !== null ? extractShellAutoAllow(command)?.program : null) ?? request.toolName ?? request.name ?? "shell").slice(0, 80);
  }
  if (request.detailType === "read" || (request.detailType !== null && request.detailType !== undefined && OUTSIDE_CWD_ACTIONS.has(request.detailType))) {
    return (structuredTargetPath(request) ?? request.toolName ?? request.name ?? request.detailType).slice(0, 80);
  }
  return (request.detail ?? request.toolName ?? request.name ?? request.detailType ?? "").slice(0, 80);
}

export function approvalViewMeta(request: PermissionRequest, cwd?: string | null, pathCheck?: ApprovalPathCheck): ApprovalViewMeta {
  const botCwd = cwd ?? null;
  const detailType = request.detailType ?? null;
  const risk = assessApprovalRisk(request, botCwd, pathCheck);
  const autoAllowKey = approvalAutoAllowKey(request, botCwd, pathCheck);
  const displayCwd = detailType === "shell" ? (request.cwd ?? botCwd) : botCwd;
  return {
    detailType,
    detail: request.detail ?? null,
    toolName: request.toolName ?? (request.name || null),
    risk,
    cwd: displayCwd,
    autoAllowKey,
  };
}

// ---------- Choices, titles, bodies, and card rendering ----------

function toolChoices(texts: ApprovalTexts, allowTask = false): ApprovalChoice[] {
  const choices: ApprovalChoice[] = [
    { id: "allow", label: texts.approvalAllow, reply: { behavior: "allow" } },
    { id: "deny", label: texts.approvalDeny, reply: { behavior: "deny", message: "Denied in Feishu" } },
  ];
  if (allowTask) {
    choices.push({ id: ALLOW_TASK_CHOICE_ID, label: texts.approvalAllowTask, reply: { behavior: "allow" } });
  }
  return choices;
}

export function approvalChoices(request: PermissionRequest, texts: ApprovalTexts, opts?: { cwd?: string | null; pathCheck?: ApprovalPathCheck }): ApprovalChoice[] {
  if (request.kind === "plan") {
    const actions = request.actions.filter(action => action.id.length <= ACTION_ID_MAX).slice(0, CHOICE_LIMIT);
    if (actions.length === 0) return toolChoices(texts);
    return actions.map(action => ({
      id: "act:" + action.id,
      label: clip(action.label || action.id, CHOICE_LABEL_MAX),
      reply: { behavior: action.behavior, selectedActionId: action.id },
    }));
  }
  if (request.kind === "question") {
    if (request.questions.length !== 1) return [];
    const question = request.questions[0];
    if (question.multiSelect) return [];
    if (question.options.length < 1 || question.options.length > 5) return [];
    const key = question.header !== null && question.header !== "" ? question.header : question.question;
    return question.options.map((option, index) => ({
      id: "opt:" + index,
      label: clip(option || String(index + 1), CHOICE_LABEL_MAX),
      reply: { behavior: "allow", updatedInput: { answers: { [key]: option } } },
    }));
  }
  if (request.kind === "tool") {
    const allowTask = approvalAutoAllowKey(request, opts?.cwd, opts?.pathCheck) !== null;
    return toolChoices(texts, allowTask);
  }
  return toolChoices(texts);
}

function defaultTitle(kind: Approval["kind"], texts: ApprovalTexts): string {
  if (kind === "plan") return texts.approvalTitlePlan;
  if (kind === "question") return texts.approvalTitleQuestion;
  return texts.approvalTitleTool;
}

function actionTitle(detailType: PermissionDetailType | null | undefined, texts: ApprovalTexts): string | null {
  switch (detailType) {
    case "shell": return texts.approvalActionShell;
    case "edit": return texts.approvalActionEdit;
    case "write": return texts.approvalActionWrite;
    case "read": return texts.approvalActionRead;
    case "search": return texts.approvalActionSearch;
    case "fetch": return texts.approvalActionFetch;
    default: return null;
  }
}

function pickTitle(request: PermissionRequest, texts: ApprovalTexts): { title: string; fromQuestion: boolean } {
  if (request.kind === "plan") {
    return { title: clip(texts.approvalPlanPrompt, APPROVAL_TITLE_MAX), fromQuestion: false };
  }
  if (request.kind === "tool") {
    const friendly = actionTitle(request.detailType, texts);
    if (friendly !== null) return { title: clip(friendly, APPROVAL_TITLE_MAX), fromQuestion: false };
  }
  const firstQuestion = request.kind === "question" && request.questions.length > 0 ? request.questions[0].question : "";
  const candidates: { text: string; fromQuestion: boolean }[] = [
    { text: request.title ?? "", fromQuestion: false },
    { text: firstQuestion, fromQuestion: true },
    { text: request.name, fromQuestion: false },
    { text: defaultTitle(request.kind, texts), fromQuestion: false },
  ];
  for (const candidate of candidates) {
    if (candidate.text !== "") return { title: clip(candidate.text, APPROVAL_TITLE_MAX), fromQuestion: candidate.fromQuestion };
  }
  return { title: "", fromQuestion: false };
}

function questionBody(request: PermissionRequest, titleFromQuestion: boolean, hasChoiceButtons: boolean): string {
  if (request.questions.length === 0) return "";
  if (hasChoiceButtons) {
    const first = request.questions[0].question;
    if (titleFromQuestion || request.title?.trim() === first.trim()) return "";
    return first;
  }
  const blocks: string[] = [];
  request.questions.forEach((question, index) => {
    const lines: string[] = [];
    const skipQuestion = titleFromQuestion && index === 0 && request.questions.length === 1;
    if (!skipQuestion) lines.push(question.question);
    for (const option of question.options) lines.push("- " + option);
    if (lines.length > 0) blocks.push(lines.join("\n"));
  });
  if (blocks.length === 0) return request.description ?? "";
  return blocks.join("\n\n");
}

function requestBody(request: PermissionRequest, titleFromQuestion: boolean, hasChoiceButtons: boolean): string {
  if (request.kind === "plan") return clip(request.planText ?? request.description ?? "", APPROVAL_BODY_MAX);
  if (request.kind === "question") return clip(questionBody(request, titleFromQuestion, hasChoiceButtons), APPROVAL_BODY_MAX);
  if (request.detailType && request.detail !== null) return clip(request.detail, APPROVAL_BODY_MAX);
  return clip(request.description ?? request.detail ?? "", APPROVAL_BODY_MAX);
}

export function newApproval(job: Job, request: PermissionRequest, texts: ApprovalTexts, now: string,
  random: () => string, opts?: { cwd?: string | null; pathCheck?: ApprovalPathCheck }): Approval {
  const first = random();
  const second = random();
  if (!HEX32.test(first) || !HEX32.test(second)) throw new Error("INVALID_RANDOM");
  const picked = pickTitle(request, texts);
  const choices = approvalChoices(request, texts, opts);
  return {
    id: "ap_" + first.slice(0, 24),
    jobId: job.id,
    chatId: job.chatId,
    agentId: job.agentId,
    requestId: request.requestId,
    kind: request.kind,
    title: picked.title,
    body: requestBody(request, picked.fromQuestion, request.kind === "question" && choices.length > 0),
    choices,
    nonce: second,
    state: "sending",
    chosen: null,
    note: null,
    messageId: null,
    attempts: 0,
    nextAt: now,
    createdAt: now,
  };
}

function buttonType(choice: ApprovalChoice): string {
  if (choice.id === ALLOW_TASK_CHOICE_ID) return "default";
  const behavior = typeof choice.reply.behavior === "string" ? choice.reply.behavior : "";
  if (behavior === "deny") return "danger";
  if (choice.id === "allow" || (choice.id.startsWith("act:") && behavior === "allow")) return "primary_filled";
  return "default";
}

function button(approval: Approval, choice: ApprovalChoice, disabled: boolean): object {
  const label = { tag: "plain_text", content: choice.label };
  if (disabled) return { tag: "button", text: label, type: buttonType(choice), disabled: true };
  return { tag: "button", text: label, type: buttonType(choice),
    behaviors: [{ type: "callback", value: { fb: 1, a: approval.id, n: approval.nonce, c: choice.id } }] };
}

function buttonGroup(approval: Approval, choices: ApprovalChoice[], disabled: boolean): object {
  const buttons = choices.map(choice => button(approval, choice, disabled));
  if (buttons.length === 2) return buttonRow(...buttons);
  return { tag: "column_set", flex_mode: "flow", horizontal_spacing: "8px",
    columns: buttons.map(item => ({ tag: "column", width: "auto", elements: [item] })) };
}

function kindTitle(approval: Approval, texts: ApprovalTexts): string {
  return approval.kind === "plan" ? texts.approvalTitlePlan
    : approval.kind === "question" ? texts.approvalTitleQuestion
    : texts.approvalTitleTool;
}

function riskBadge(risk: RiskLevel, texts: ApprovalTexts): string {
  const [color, label] = risk === "low" ? ["green", texts.approvalRiskLow]
    : risk === "high" ? ["red", texts.approvalRiskHigh]
    : ["orange", texts.approvalRiskMedium];
  return `${texts.approvalRiskSep}<text_tag color='${color}'>${label}</text_tag>`;
}

// 标题栏写处理状态：待处理橙色写要你做什么，提交中蓝色，已允许或已选绿色，已拒绝、别处处理、已失效灰色。
function approvalHeader(approval: Approval, texts: ApprovalTexts): object {
  if (approval.state === "sending" || approval.state === "open") return header("approval", kindTitle(approval, texts));
  if (approval.state === "answering") return header("progress", texts.approvalAnswering, { icon: "loading_outlined" });
  if (approval.state === "answered") {
    if (approval.chosen === "deny") return header("ended", texts.approvalDenied, { icon: "reject_filled" });
    if (approval.chosen === ALLOW_TASK_CHOICE_ID) return header("success", texts.approvalAllowedTask);
    if (approval.chosen === "allow") return header("success", texts.approvalAllowed);
    const choice = approval.choices.find(item => item.id === approval.chosen);
    return header("success", texts.approvalChosen + (choice !== undefined ? choice.label : approval.chosen ?? ""));
  }
  if (approval.state === "elsewhere") return header("ended", texts.approvalElsewhere);
  return header("ended", kindTitle(approval, texts));
}

export function renderApprovalCard(approval: Approval, texts: ApprovalTexts, meta?: ApprovalViewMeta | null): object {
  const elements: object[] = [];
  if (approval.kind === "plan") {
    const planTitle = approval.title.trim() === "" || approval.title === "ExitPlanMode" ? texts.approvalPlanPrompt : approval.title;
    elements.push({ tag: "markdown", content: "**" + escapeMarkdown(planTitle, texts.approvalPlanPrompt) + "**" });
    if (approval.body !== "") elements.push(text(approval.body));
  } else if (approval.kind === "question") {
    elements.push({ tag: "markdown", content: "**" + escapeMarkdown(approval.title, texts.approvalTitleQuestion) + "**" });
    if (approval.body !== "") elements.push(text(approval.body));
  } else {
    const risk: RiskLevel = meta?.risk ?? "medium";
    elements.push({
      tag: "markdown",
      content: "**" + escapeMarkdown(approval.title, kindTitle(approval, texts)) + "**" + riskBadge(risk, texts),
    });
    if (meta?.detailType === "shell" && meta.detail) {
      elements.push({ tag: "markdown", content: codeFence(clip(meta.detail, APPROVAL_BODY_MAX)) });
      const dir = shortDirName(meta.cwd);
      if (dir !== null) elements.push(note(fillTemplate(texts.approvalInDirRun, { dir })));
    } else if (meta?.detailType && meta.detail) {
      elements.push(text(clip(meta.detail, APPROVAL_BODY_MAX)));
      const dir = meta.detailType !== "fetch" ? shortDirName(meta.cwd) : null;
      if (dir !== null) elements.push(note(fillTemplate(texts.approvalInDirAction, { dir })));
    } else if (approval.body !== "") {
      elements.push(text(approval.body));
    }
  }

  const allowTaskChoice = approval.kind === "tool" && (meta?.risk ?? "medium") !== "high"
    ? approval.choices.find(choice => choice.id === ALLOW_TASK_CHOICE_ID)
    : undefined;
  const primaryChoices = approval.choices.filter(choice => choice.id !== ALLOW_TASK_CHOICE_ID);

  if (approval.state === "sending" || approval.state === "open") {
    if (approval.choices.length === 0) {
      elements.push(note(texts.approvalAnswerInPaseo));
    } else if (approval.kind === "question") {
      elements.push(note(texts.approvalQuestionHint));
      for (const choice of primaryChoices) {
        elements.push({ ...button(approval, choice, false), width: "fill" });
      }
      if (approval.note === "retry") {
        elements.push({ tag: "markdown", text_size: "notation", icon: { tag: "standard_icon", token: "warning_filled", color: "orange" },
          content: texts.approvalRetry });
      }
    } else {
      if (primaryChoices.length > 0) elements.push(buttonGroup(approval, primaryChoices, false));
      if (allowTaskChoice !== undefined) {
        elements.push({ ...button(approval, allowTaskChoice, false), width: "fill" });
        elements.push(note(texts.approvalAllowTaskHint));
      }
      if (approval.note === "retry") {
        elements.push({ tag: "markdown", text_size: "notation", icon: { tag: "standard_icon", token: "warning_filled", color: "orange" },
          content: texts.approvalRetry });
      }
    }
  } else if (approval.state === "answering") {
    if (approval.kind === "question") {
      for (const choice of primaryChoices) {
        elements.push({ ...button(approval, choice, true), width: "fill" });
      }
    } else if (primaryChoices.length > 0) {
      elements.push(buttonGroup(approval, primaryChoices, true));
      if (allowTaskChoice !== undefined) {
        elements.push({ ...button(approval, allowTaskChoice, true), width: "fill" });
      }
    }
  } else if (approval.state === "failed" || approval.state === "dropped") {
    elements.push(note(texts.approvalAnswerInPaseo));
  }
  return { schema: "2.0", config: { update_multi: true, width_mode: "fill" }, header: approvalHeader(approval, texts), body: { elements } };
}

export function judgeAction(state: PluginState, action: CardAction): ActionVerdict {
  const value = action.value;
  if (typeof value !== "object" || value === null) return { kind: "ignore" };
  const fields = value as Record<string, unknown>;
  if (fields.fb !== 1) return { kind: "ignore" };
  const id = fields.a;
  const nonce = fields.n;
  const choiceId = fields.c;
  if (typeof id !== "string" || typeof nonce !== "string" || typeof choiceId !== "string") return { kind: "ignore" };
  const approval = state.approvals.find(item => item.id === id);
  if (approval === undefined) return { kind: "stale" };
  if (approval.chatId !== action.chatId || approval.messageId === null ||
      approval.messageId !== action.messageId) return { kind: "stale" };
  const binding = state.bindings.find(item => item.chatId === approval.chatId);
  if (binding === undefined || binding.ownerOpenId !== action.operatorOpenId) return { kind: "forbidden" };
  if (nonce !== approval.nonce) return { kind: "stale" };
  if (approval.state !== "open") return { kind: "settled", approval };
  const choice = approval.choices.find(item => item.id === choiceId);
  if (choice === undefined) return { kind: "stale" };
  return { kind: "accept", approval, choice };
}

function timestamp(now: string): number {
  const time = Date.parse(now);
  if (!Number.isFinite(time)) throw new Error("INVALID_TIME");
  return time;
}

function at(time: number, delta: number): string {
  return new Date(time + delta).toISOString();
}

export function markApprovalSent(approval: Approval, result: SendResult, now: string): Approval {
  if (approval.state !== "sending") return approval;
  const time = timestamp(now);
  if (result.kind === "sent") {
    return { ...approval, state: "open", messageId: result.messageId, attempts: 0, nextAt: now };
  }
  if (result.kind === "rate_limited") {
    const raw = result.retryAfterMs ?? 0;
    const hint = Number.isFinite(raw) || raw === Infinity ? raw : 0;
    const wait = Math.min(RATE_LIMIT_MAX_MS, Math.max(hint, APPROVAL_RATE_LIMIT_MIN_MS));
    return { ...approval, nextAt: at(time, wait) };
  }
  const attempts = approval.attempts + 1;
  const nextAt = at(time, backoff(approval.attempts));
  if (attempts >= APPROVAL_MAX_FAILURES) return { ...approval, attempts, nextAt, state: "dropped" };
  return { ...approval, attempts, nextAt };
}

export function markAnswering(approval: Approval, choiceId: string): Approval {
  if (approval.state !== "open") return approval;
  const choice = approval.choices.find(item => item.id === choiceId);
  if (choice === undefined) return approval;
  return { ...approval, state: "answering", chosen: choiceId, note: null, attempts: 0 };
}

export function applyRespond(approval: Approval, result: RespondResult, now: string): Approval {
  if (approval.state !== "answering") return approval;
  if (result.kind === "resolved") return { ...approval, state: "answered" };
  if (result.kind === "gone") return { ...approval, state: "elsewhere" };
  if (result.kind === "invalid") {
    return { ...approval, state: "open", chosen: null, note: "retry", attempts: 0 };
  }
  if (result.kind === "busy") return approval;
  const time = timestamp(now);
  const attempts = approval.attempts + 1;
  const nextAt = at(time, backoff(approval.attempts));
  if (attempts >= APPROVAL_MAX_FAILURES) {
    return { ...approval, state: "open", chosen: null, note: "retry", attempts: 0, nextAt };
  }
  return { ...approval, attempts, nextAt };
}

// P022-B4: states in which the plugin knows the agent no longer waits on that request.
const SETTLED_APPROVAL_STATES = new Set<Approval["state"]>(["answered", "elsewhere"]);

/**
 * P022-B4: re-check a waiting progress result against the latest approval records.
 * A progress read lists pending requests first and walks the timeline afterwards, so its
 * result can arrive after the user already answered. Waiting stays only while some listed
 * request is not known to be settled; unknown ids (no list) keep the flag as read.
 */
export function openWaiting(progress: AgentProgress | null, approvals: readonly Approval[], agentId: string): AgentProgress | null {
  if (progress === null || !progress.waiting || progress.pendingIds === undefined) return progress;
  const settled = (requestId: string) => requestId !== "" && approvals.some(row =>
    row.agentId === agentId && row.requestId === requestId && SETTLED_APPROVAL_STATES.has(row.state));
  return progress.pendingIds.every(settled) ? { ...progress, waiting: false } : progress;
}

export function reconcileApprovals(approvals: Approval[], agentId: string, pendingIds: string[]): Approval[] {
  const pending = new Set(pendingIds);
  return approvals.map((approval): Approval => {
    if (approval.agentId !== agentId) return approval;
    if (pending.has(approval.requestId)) return approval;
    if (approval.state === "sending" || approval.state === "open") return { ...approval, state: "elsewhere" };
    if (approval.state === "answering") {
      if (approval.chosen === ALLOW_TASK_CHOICE_ID) return { ...approval, state: "elsewhere" };
      return { ...approval, state: "answered" };
    }
    return approval;
  });
}
