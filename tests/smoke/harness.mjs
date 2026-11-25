import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { get } from "node:http";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const installed = "C:\\Program Files\\Paseo";
const executable = path.join(installed, "Paseo.exe");
const resources = path.join(installed, "resources");
const installedCli = path.join(resources, "bin", "paseo.cmd");
const archive = path.join(resources, "app.asar");
const runner = path.join(resources, "app.asar.unpacked", "dist", "daemon", "node-entrypoint-runner.js");
const cliEntry = path.join(archive, "node_modules", "@getpaseo", "cli", "dist", "index.js");
const npm = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
const repo = fileURLToPath(new URL("../../../", import.meta.url));
const proxyUrl = "http://127.0.0.1:9";
const quote = value => "'" + value.replaceAll("'", "''") + "'";
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const digest = (value, algorithm = "sha256") => createHash(algorithm).update(value).digest("hex");
const fileHash = file => digest(fs.readFileSync(file));
export function redact(value, env = process.env) {
  for (const key of ["USERPROFILE", "COMPUTERNAME"]) {
    const real = env[key];
    if (!real) continue;
    const pattern = real.split(/[\\/]/).map(part => RegExp.escape(part)).join("[\\\\/]");
    value = value.replace(new RegExp(pattern, "gi"), "%" + key + "%");
  }
  return value;
}
const emit = (step, evidence = {}) => console.log(JSON.stringify({ step, ...evidence },
  (_key, value) => typeof value === "string" ? redact(value) : value));
const timeout = 120_000;
const launchClockSkewMs = 1000;

export function guardRoot(root) {
  assert.match(root, /^D:\\CCSwitch\\_iso\\f8-[a-zA-Z0-9][a-zA-Z0-9-]{0,39}$/, "expected a fresh F8 run root");
}

export function guardPort(port) {
  assert(Number.isInteger(port) && port > 1023 && port < 65536, "invalid dedicated TCP port");
  assert.notEqual(port, 16868, "reserved port");
}

export function guardCli(args, home) {
  const homes = args.filter(arg => arg === "--home");
  assert.equal(homes.length, 1, "expected exactly one --home");
  assert(!args.some(arg => /^--(?:host|home=|listen|port)/.test(arg)), "daemon target override");
  guardRoot(path.dirname(home));
  assert.equal(home, path.join(path.dirname(home), "home"), "expected an isolated home");
  assert.equal(args[args.indexOf("--home") + 1], home, "expected the isolated home");
}

export function isolatedEnv(root, parent = process.env) {
  const base = Object.fromEntries(Object.entries(parent).filter(([key]) =>
    /^(Path|PATHEXT|SystemRoot|SystemDrive|windir|ComSpec|ProgramFiles(?:\(x86\))?|ProgramW6432|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|OS)$/i.test(key)));
  const profile = path.join(root, "profile");
  const local = path.join(profile, "local");
  return {
    ...base,
    USERPROFILE: profile, HOME: profile, HOMEDRIVE: "D:", HOMEPATH: profile.slice(2),
    APPDATA: path.join(profile, "appdata"), LOCALAPPDATA: local,
    TEMP: path.join(profile, "temp"), TMP: path.join(profile, "temp"),
    XDG_CONFIG_HOME: path.join(profile, "appdata"), XDG_CACHE_HOME: local,
    PASEO_HOME: path.join(root, "home"),
    HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl, NO_PROXY: "127.0.0.1",
    NODE_USE_ENV_PROXY: "1",
    npm_config_cache: path.join(root, "cache"), npm_config_offline: "true",
    npm_config_ignore_scripts: "true", npm_config_audit: "false", npm_config_fund: "false",
    npm_config_userconfig: path.join(profile, "empty.npmrc"),
    npm_config_globalconfig: path.join(profile, "global.npmrc"),
  };
}

export function browserTarget(value, port) {
  const url = new URL(value);
  return ["http:", "ws:"].includes(url.protocol) && url.hostname === "127.0.0.1" &&
    url.port === String(port) && !url.username && !url.password;
}

export function guardLiveBaseline(before, after) {
  assert.deepEqual(after, before, "BLOCKED: production baseline changed");
  return { result: "pass" };
}

export function scenarioChecks(scenario, mode, port, larkPort) {
  assert(["base", "lark", "mock", "full"].includes(scenario), "invalid scenario");
  const lark = scenario === "lark" || scenario === "full";
  const mock = scenario === "mock" || scenario === "full";
  if (mock) assert.equal(mode, "development", "mock scenario requires development mode");
  if (lark) {
    assert(larkPort !== undefined, "Lark scenario requires --lark-port");
    guardPort(larkPort);
    assert.notEqual(larkPort, port, "daemon and Lark ports must differ");
  } else {
    assert(larkPort === undefined, "--lark-port is only valid with lark or full");
  }
  return { lark, mock };
}

function command(exe, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(exe, args, {
      cwd: options.cwd ?? repo, env: options.env, windowsHide: true, timeout,
      maxBuffer: 4 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error("command failed (" + (error.code ?? error.signal) + "): " +
          (stderr || stdout || error.message).trim().slice(-3000)));
      } else resolve(stdout.trim());
    });
    options.onSpawn?.(child.pid);
  });
}

function ps(script, options) {
  const body = "$ErrorActionPreference='Stop'\n[Console]::OutputEncoding=[Text.Encoding]::UTF8\n" + script;
  return command(path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(body, "utf16le").toString("base64")], options);
}

// Get-Item also rejects junctions and other Windows reparse points that are
// not necessarily reported as symbolic links by lstat.
async function plainPaths(paths) {
  const ancestors = new Set();
  for (const value of paths) {
    for (let item = value; !ancestors.has(item); item = path.dirname(item)) ancestors.add(item);
  }
  await ps("foreach($p in @(" + [...ancestors].map(quote).join(",") + ")) {\n" +
    " $i=Get-Item -LiteralPath $p -Force\n" +
    " if ($i.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw \"reparse path: $p\" }\n}");
}

async function listeners() {
  // netstat is an OS read and avoids touching any daemon endpoint.
  const stdout = await command(path.join(process.env.SystemRoot, "System32", "netstat.exe"), ["-ano"]);
  return stdout.split(/\r?\n/).flatMap(line => {
    const match = /^\s*TCP\s+(\S+):(\d+)\s+(?:0\.0\.0\.0:0|\[::\]:0)\s+\S+\s+(\d+)\s*$/.exec(line);
    return match ? [{ address: match[1], port: Number(match[2]), pid: Number(match[3]) }] : [];
  });
}

async function processes(filter = "") {
  const data = await ps("$items=Get-CimInstance Win32_Process " + filter + "\n" +
    "@($items | ForEach-Object { @{pid=[int]$_.ProcessId; parent=[int]$_.ParentProcessId; " +
    "started=$_.CreationDate.ToUniversalTime().ToString('o'); " +
    (filter ? "entry=$_.CommandLine; exe=$_.ExecutablePath; " : "") +
    "name=$_.Name} }) | ConvertTo-Json -Compress");
  return data ? [JSON.parse(data)].flat() : [];
}

function tree(snapshot, pid) {
  const parent = snapshot.find(proc => proc.pid === pid);
  if (!parent) return [];
  // Win32_Process can keep the numeric parent ID after that PID is recycled.
  const children = snapshot.filter(item => item.pid !== pid && item.parent === pid &&
    item.started >= parent.started);
  return children.flatMap(child => [child, ...tree(snapshot.filter(proc => proc.pid !== pid), child.pid)]);
}

async function liveIdentity() {
  const home = path.join(process.env.USERPROFILE, ".paseo");
  const lockFile = path.join(home, "paseo.pid");
  const config = path.join(home, "config.json");
  await plainPaths([lockFile, ...(fs.existsSync(config) ? [config] : [])]);
  const lock = read(lockFile);
  assert(Number.isSafeInteger(lock.pid) && lock.pid > 0, "production supervisor identity unavailable");
  const running = (await processes()).find(proc => proc.pid === lock.pid);
  assert(running, "production supervisor PID is not running");
  // Hash non-loopback addresses in the shared evidence while retaining an exact comparison.
  const ports = (await listeners()).filter(row => row.port === 16868 || row.pid === lock.pid)
    .map(row => ({ ...row, address: row.address === "127.0.0.1" ? row.address : digest(row.address) }))
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  assert(ports.some(row => row.address === "127.0.0.1" && row.port === 16868), "production loopback listener unavailable");
  return {
    supervisor: { pid: lock.pid, started: running.started, listen: lock.listen },
    listeners: ports,
    hashes: { "paseo.pid": fileHash(lockFile), "config.json": fs.existsSync(config) ? fileHash(config) : null },
  };
}

async function archivedPlugin(opts, env) {
  const { root, source, commit, npmCache } = opts;
  const tar = path.join(root, "src", "source.tar");
  assert.equal(await command("git.exe", ["rev-parse", commit + "^{commit}"]), commit, "source commit unavailable");
  await command("git.exe", ["archive", "--format=tar", "-o", tar, commit, "feishu-bots"]);
  await command("tar.exe", ["-xf", tar, "-C", path.dirname(source)]);
  await plainPaths([source]);
  const lockFile = path.join(source, "npm-shrinkwrap.json");
  const packages = read(lockFile).packages;
  const missed = [];
  const copied = new Set();
  for (const [name, dependency] of Object.entries(packages)) {
    if (!name || dependency.dev) continue;
    const match = /^sha512-([A-Za-z0-9+/]{86}==)$/.exec(dependency.integrity ?? "");
    assert(match, "unverifiable production tarball: " + name);
    const hex = Buffer.from(match[1], "base64").toString("hex");
    if (copied.has(hex)) continue;
    const key = path.join("_cacache", "content-v2", "sha512", hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
    const blob = path.join(npmCache, key);
    if (!fs.existsSync(blob)) { missed.push(name); continue; }
    // The read-only seed is restricted to the production tarballs named by the lock.
    const data = fs.readFileSync(blob);
    assert.equal(digest(data, "sha512"), hex, "corrupt cache tarball: " + name);
    const target = path.join(env.npm_config_cache, key);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data, { flag: "wx" });
    copied.add(hex);
  }
  assert.equal(missed.length, 0, "offline npm cache missing production dependencies: " + missed.join(", "));
  await command(process.execPath, [npm, "ci", "--offline", "--omit=dev", "--ignore-scripts"], { cwd: source, env });
  const require = createRequire(path.join(source, "package.json"));
  const sdk = read(path.join(source, "node_modules", "@larksuiteoapi", "node-sdk", "package.json")).version;
  assert.equal(sdk, "1.76.0");
  emit("F8c-10 offline directory prepared", {
    source, commit, sha256: fileHash(tar), lockSha256: fileHash(lockFile), npmCache, productionTarballs: copied.size, sdk,
  });
  return require;
}

function rejectProxy() {
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
    socket.setTimeout(2000, () => socket.destroy());
    socket.once("data", () => socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"));
  });
  return {
    async start() {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(9, "127.0.0.1", resolve);
      });
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}

async function proxyProbe() {
  const status = await new Promise((resolve, reject) => {
    const request = get({
      hostname: "127.0.0.1", port: 9, path: "http://f8-probe.invalid/", timeout: 2000,
    }, response => { response.resume(); resolve(response.statusCode); });
    request.on("error", reject);
    request.on("timeout", () => request.destroy(new Error("proxy probe timed out")));
  });
  assert.equal(status, 503);
  emit("F8c-11 synthetic HTTP proxy target rejected", { status });
}

function pipeNames(home) {
  const prefix = "paseo-tw-" + digest(path.resolve(home)).slice(0, 16) + "-";
  return fs.readdirSync("\\\\.\\pipe\\").filter(name => name.startsWith(prefix));
}

export async function preflight(opts) {
  const { root, source, cli, port, mode, commit, npmCache, playwright, browser: browserPath, injectFailure,
    scenario = "base", larkPort } = opts;
  const checks = scenarioChecks(scenario, mode, port, larkPort);
  return runIsolatedSession(
    {
      root, source, cli, port, mode, commit, npmCache, playwright, browser: browserPath,
      scenario, larkPort, enableLark: checks.lark, seedSyntheticBinding: true, clientId: "feishu-f8c-preflight",
    },
    async ({ page, fakeLark, credentials, client, workspace, stateFile, emit }) => {
      const visible = label => page.getByText(label, { exact: true }).filter({ visible: true }).first();
      if (fakeLark) {
        assert.equal(fakeLark.snapshot().ws.openCount, 0, "WebSocket opened before saving credentials");
        await page.getByPlaceholder("cli_…").fill(credentials.appId);
        await page.locator('input[type="password"]').fill(credentials.appSecret);
        await page.getByRole("button", { name: "保存并连接", exact: true }).click();
        const accepted = (route, filter = () => true) => fakeLark.waitForRequest(request =>
          request.routeKey === route && request.responseStatus === 200 &&
          request.responseSummary.code === 0 && filter(request), 20_000);
        const token = await accepted("POST /open-apis/auth/v3/tenant_access_token/internal");
        const bot = await accepted("GET /open-apis/bot/v3/info", request => request.auth.valid);
        const endpoint = await accepted("POST /callback/ws/endpoint");
        assert(token.seq < bot.seq && bot.seq < endpoint.seq, "Feishu setup requests were out of order");
        await fakeLark.waitForWsOpen(20_000);
        await visible("运行中").waitFor();
        const [ping] = await fakeLark.waitForPing(1, 20_000);
        const { ws } = fakeLark.snapshot();
        assert(ws.activeConnections > 0, "fake Feishu WebSocket is no longer active");
        emit("F8c-25 WebUI saved and Feishu WS ready", {
          tokenSeq: token.seq, botInfoSeq: bot.seq, wsEndpointSeq: endpoint.seq,
          openCount: ws.openCount, activeConnections: ws.activeConnections, pingConnectionId: ping.connectionId,
          webUiStatus: "运行中",
        });
      }
      if (checks.mock) {
        // The browser's workspace view starts Git watches on newly created agents.
        // The mock check uses the authenticated client and needs no workspace view.
        await page.goto("about:blank");
        const { runMockAgents } = await import("./mock-agent.mjs");
        await runMockAgents(client, workspace, emit);
      }
      if (injectFailure) throw new Error("F8c-17 injected failure with browser, sockets and daemon active");
    },
  );
}

export async function finalizeIsolatedSession({
  root,
  before,
  errors = [],
  runErrors = [],
  cleanupActions = [],
  verifyResources,
  readLiveIdentity = liveIdentity,
  emit: safeEmit = emit,
  scrub = redact,
  sensitiveValues = [],
  sdkVersion = "1.76.0",
  paseoVersion = "0.17.4",
  onFinalize,
}) {
  const cleanupErrors = [];
  const cleanupSteps = [];
  let resourceCheckPassed = false;
  let productionComparison = "fail";
  let productionComparisonExecuted = false;
  let productionComparisonEvidence = {
    executed: false,
    result: "fail",
    beforeSupervisorPid: before?.supervisor?.pid ?? null,
    afterSupervisorPid: null,
    beforeDigest: digest(JSON.stringify(before)),
    afterDigest: null,
  };

  const attempt = async (name, action) => {
    try {
      await action();
      cleanupSteps.push({ step: name, result: "pass" });
      safeEmit(name, { result: "pass" });
    } catch (error) {
      const msg = error?.message ?? String(error);
      errors.push(new Error(name + ": " + msg));
      cleanupErrors.push({ step: name, message: msg });
      cleanupSteps.push({ step: name, result: "fail" });
    }
  };

  for (const entry of cleanupActions) {
    await attempt(entry.name, entry.action);
  }
  await attempt("F8c-18 isolated cleanup verified", async () => {
    if (verifyResources) await verifyResources();
    resourceCheckPassed = true;
  });

  const cleanupPassed = resourceCheckPassed && cleanupErrors.length === 0;

  try {
    const after = await readLiveIdentity();
    safeEmit("production after", after);
    const compared = guardLiveBaseline(before, after);
    assert.equal(compared?.result, "pass", "production comparison did not return pass");
    safeEmit("production comparison", compared);
    productionComparison = compared.result;
    productionComparisonExecuted = true;
    productionComparisonEvidence = {
      executed: true,
      result: compared.result,
      beforeSupervisorPid: before?.supervisor?.pid ?? null,
      afterSupervisorPid: after?.supervisor?.pid ?? null,
      beforeDigest: digest(JSON.stringify(before)),
      afterDigest: digest(JSON.stringify(after)),
    };
  } catch (error) {
    const msg = error?.message ?? String(error);
    productionComparison = "fail";
    productionComparisonExecuted = false;
    productionComparisonEvidence = {
      executed: false,
      result: "fail",
      beforeSupervisorPid: before?.supervisor?.pid ?? null,
      afterSupervisorPid: null,
      beforeDigest: digest(JSON.stringify(before)),
      afterDigest: null,
      error: msg,
    };
    errors.push(new Error("production comparison: " + msg));
  }

  if (onFinalize) {
    try {
      await onFinalize({
        root,
        errors,
        runErrors,
        cleanupErrors,
        cleanupSteps,
        cleanupPassed,
        resourceCheckPassed,
        productionComparison,
        productionComparisonExecuted,
        productionComparisonEvidence,
        emit: safeEmit,
        sensitiveValues: [...sensitiveValues],
        sdkVersion,
        paseoVersion,
      });
    } catch (error) {
      errors.push(new Error("finalize: " + (error?.message ?? String(error))));
    }
  }

  if (errors.length) {
    const message = scrub(errors.map(error => error.message).join("\n"));
    throw new Error(message);
  }

  return {
    cleanupPassed,
    cleanupErrors,
    cleanupSteps,
    resourceCheckPassed,
    productionComparison,
    productionComparisonExecuted,
    productionComparisonEvidence,
  };
}

export async function runIsolatedSession(opts, runBody) {
  const {
    root, source, cli, port, mode, commit, npmCache, playwright, browser: browserPath,
    scenario, larkPort, enableLark = false, seedSyntheticBinding = false,
    clientId = "feishu-f8-smoke", onFinalize,
  } = opts;
  assert.equal(process.platform, "win32", "preflight requires Windows");
  assert.equal(process.version, "v24.22.2", "preflight requires pinned Node");
  guardRoot(root);
  guardPort(port);
  assert.equal(cli, installedCli, "expected installed Paseo CLI");
  assert.equal(source, path.join(root, "src", "feishu-bots"), "source must be the isolated archive destination");
  assert.match(commit, /^[0-9a-f]{40}$/, "expected full Git commit");
  assert(["production", "development"].includes(mode), "invalid daemon mode");
  const checks = scenario !== undefined
    ? scenarioChecks(scenario, mode, port, larkPort)
    : (() => {
        if (enableLark) {
          assert(larkPort !== undefined, "Lark scenario requires --lark-port");
          guardPort(larkPort);
          assert.notEqual(larkPort, port, "daemon and Lark ports must differ");
        }
        return { lark: Boolean(enableLark), mock: mode === "development" };
      })();
  const dedicatedPorts = checks.lark ? [9, port, larkPort] : [9, port];
  if (checks.lark) {
    await command("git.exe", ["merge-base", "--is-ancestor", "bc46a41a691e43e96ba7e2108124bf4a4b2f64cf", commit]);
  }
  const home = path.join(root, "home");
  const lockFile = path.join(home, "paseo.pid");
  const logPath = path.join(home, "daemon.log");
  const listen = "127.0.0.1:" + port;
  const origin = "http://" + listen;
  const config = {
    daemon: { listen, relay: { enabled: false }, enableTerminalAgentHooks: false },
    features: { webUi: { enabled: true } }, pluginsEnabled: true,
    agents: { providers: Object.fromEntries(["claude", "codex", "copilot", "opencode", "pi", "omp", "goose", "hermes", "antigravity", "fx", "hoplite", "muse"]
      .map(id => [id, { enabled: false }])) },
  };
  assert(!fs.existsSync(lockFile), "existing daemon lock");
  assert(!fs.existsSync(root), "run root already exists");
  for (const input of [npmCache, playwright, browserPath]) assert(path.isAbsolute(input), "dependency path must be absolute");
  const dependencies = [process.execPath, npm, cli, executable, archive, runner, npmCache, playwright, browserPath];
  for (const dependency of dependencies) {
    assert(fs.existsSync(dependency), "missing dependency path: " + redact(dependency));
  }
  await plainPaths([path.dirname(root), fs.realpathSync(process.execPath), fs.realpathSync(npm),
    cli, executable, archive, runner, npmCache, playwright, browserPath]);
  const version = await ps("(Get-Item -LiteralPath " + quote(executable) + ").VersionInfo.FileVersion");
  assert.equal(version, "0.17.4", "unsupported Paseo version");
  const { chromium } = createRequire(import.meta.url)(playwright);
  assert.equal(typeof chromium.launchPersistentContext, "function", "Playwright Chromium is missing");
  const checkPorts = async () => {
    const all = await listeners();
    assert(!all.some(item => dedicatedPorts.includes(item.port)), "a dedicated smoke port is already occupied");
  };
  await checkPorts();

  const sensitiveValues = new Set();
  const registerRedaction = value => {
    if (typeof value === "string" && value.length >= 4) sensitiveValues.add(value);
  };
  const scrubText = value => {
    let out = redact(String(value));
    const ordered = [...sensitiveValues].sort((a, b) => b.length - a.length);
    for (const secret of ordered) {
      if (out.includes(secret)) out = out.split(secret).join("[REDACTED]");
    }
    return out;
  };
  const safeEmit = (step, evidence = {}) => console.log(JSON.stringify({ step, ...evidence },
    (_key, value) => typeof value === "string" ? scrubText(value) : value));

  const before = await liveIdentity();
  safeEmit("production before", before);
  fs.mkdirSync(root);
  const env = isolatedEnv(root);
  for (const folder of [home, env.APPDATA, env.LOCALAPPDATA, env.TEMP, path.dirname(source), path.join(root, "workspace")]) {
    fs.mkdirSync(folder, { recursive: true });
  }
  fs.writeFileSync(env.npm_config_userconfig, "", { flag: "wx" });
  fs.writeFileSync(env.npm_config_globalconfig, "", { flag: "wx" });
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify(config), { flag: "wx" });
  safeEmit("F8c-12 isolated launch inputs", {
    cli, executable, runner, node: process.execPath, nodeRealPath: fs.realpathSync(process.execPath), version, root: fs.realpathSync(root), config,
    mode, ...(scenario !== undefined ? { scenario } : {}), larkPort, home, profile: env.USERPROFILE, appdata: env.APPDATA, temp: env.TEMP,
    cache: env.npm_config_cache, proxy: proxyUrl, cliTimeoutMs: timeout, daemonTimeoutSeconds: 45,
    browserTimeoutMs: 20_000, browserPath, playwright,
  });

  const proxy = rejectProxy();
  const credentials = checks.lark ? {
    appId: "cli_f8f8f8f8" + randomBytes(4).toString("hex"),
    appSecret: "F8-SYNTHETIC-" + randomBytes(24).toString("hex"),
  } : undefined;
  if (credentials) registerRedaction(credentials.appSecret);
  const credentialFile = path.join(home, "plugin-data", "feishu-bots", "secrets", "app.json");
  let context, client, launchPid, launchTime, supervisor, worker, fakeLark;
  const owned = new Map();
  const browserPids = new Map();
  const base = new Map((await processes()).map(proc => [proc.pid, proc.started]));
  const runCli = async (args, start = false) => {
    guardCli(args, home);
    await plainPaths([home, path.join(home, "config.json"), ...(fs.existsSync(lockFile) ? [lockFile] : [])]);
    safeEmit("isolated CLI", { command: args.slice(0, 2), mode: start ? mode : "production", home });
    if (start) {
      launchTime = Date.now();
      return command(executable, ["--disable-warning=DEP0040", runner, "node-script", cliEntry, ...args], {
        cwd: path.join(root, "workspace"), env: {
          ...env, ELECTRON_RUN_AS_NODE: "1", PASEO_NODE_ENV: mode, PASEO_CLI: cli, PASEO_NODE_INSPECT: "0",
          ...(fakeLark ? { FEISHU_BOTS_F8_ORIGIN: fakeLark.origin } : {}),
        },
        onSpawn: pid => { launchPid = pid; },
      });
    }
    return ps("& " + [cli, ...args].map(quote).join(" ") + "\nexit $LASTEXITCODE", {
      cwd: path.join(root, "workspace"), env,
    });
  };
  const cliJson = async (...args) => JSON.parse(await runCli([...args, "--json", "--home", home]));
  const ownedSupervisor = async () => {
    const candidates = (await processes()).filter(proc =>
      proc.parent === launchPid && proc.name === "Paseo.exe" && base.get(proc.pid) !== proc.started &&
      Date.parse(proc.started) >= launchTime - launchClockSkewMs);
    assert(candidates.length <= 1, "ambiguous supervisor process ownership");
    if (!candidates.length) return undefined;
    const [proc] = await processes("-Filter 'ProcessId = " + candidates[0].pid + "'");
    assert(proc?.exe?.toLowerCase() === executable.toLowerCase() &&
      /app\.asar[\\/].*supervisor-entrypoint\.js/i.test(proc.entry) &&
      proc.started === candidates[0].started, "supervisor entry or process identity mismatch");
    return proc;
  };
  const recordTree = async () => {
    const snapshot = await processes();
    const top = snapshot.find(proc => proc.pid === supervisor?.pid && proc.started === supervisor.started);
    assert(top, "isolated supervisor disappeared");
    const children = tree(snapshot, top.pid);
    for (const item of [top, ...children]) owned.set(item.pid, item);
    return children;
  };

  const recordTerminalWorkers = async () => {
    const pipes = pipeNames(home);
    for (const name of pipes) {
      const pid = Number(name.split("-")[3]);
      assert(Number.isSafeInteger(pid) && pid > 0, "isolated terminal PID is invalid");
      const recordPath = path.join(home, "terminal-worker", pid + ".json");
      await plainPaths([recordPath]);
      const { pid: recordPid, recordId, socketPath } = read(recordPath);
      const [proc] = await processes("-Filter 'ProcessId = " + pid + "'");
      assert.equal(recordPid, pid);
      assert.equal(socketPath, "\\\\.\\pipe\\" + name);
      assert.equal(name.split("-").slice(4).join("-"), recordId);
      assert(proc?.exe?.toLowerCase() === executable.toLowerCase() &&
        proc.entry?.includes("--paseo-terminal-worker") && proc.entry.includes(recordId) &&
        proc.entry.toLowerCase().includes(home.toLowerCase() + "\\terminal-worker\\") &&
        base.get(pid) !== proc.started && Date.parse(proc.started) >= launchTime - launchClockSkewMs,
        "detached terminal process ownership is ambiguous");
      owned.set(pid, { pid, parent: proc.parent, started: proc.started, name: proc.name });
    }
    return pipes;
  };

  const errors = [];
  const runErrors = [];
  let finalResult = null;
  try {
    const require = await archivedPlugin(opts, env);
    const { createHostClient } = await import(pathToFileURL(require.resolve("@getpaseo/client/node")));
    await checkPorts();
    await proxy.start();
    await proxyProbe();
    if (checks.lark) {
      const { startFakeLark } = await import("./fake-lark-server.mjs");
      fakeLark = await startFakeLark({ host: "127.0.0.1", port: larkPort, credentials });
      assert.equal(fakeLark.boundAddress, "127.0.0.1");
      assert.equal(fakeLark.origin, "http://127.0.0.1:" + larkPort);
      safeEmit("F8c-21 fake Feishu listening", { origin: fakeLark.origin });
    }
    context = await chromium.launchPersistentContext(path.join(env.USERPROFILE, "browser"), {
      headless: true, executablePath: browserPath, env, timeout: 20_000,
      proxy: { server: proxyUrl, bypass: "127.0.0.1" },
      args: ["--disable-background-networking", "--no-first-run"],
      locale: "zh-CN", viewport: { width: 1280, height: 800 }, serviceWorkers: "block",
    });
    const browserSnapshot = await processes();
    for (const proc of tree(browserSnapshot, process.pid).filter(proc => proc.name.toLowerCase() === path.basename(browserPath).toLowerCase())) {
      browserPids.set(proc.pid, proc);
    }
    assert(browserPids.size > 0, "browser processes must be attributable to this driver");
    context.setDefaultTimeout(20_000);
    await context.route(url => !browserTarget(url.href, port), route => route.abort());
    await context.routeWebSocket(url => !browserTarget(url.href, port), route => route.close());
    assert(!(await listeners()).some(row => row.port === port), "daemon port already occupied");
    assert(!fs.existsSync(lockFile), "isolated lock appeared before startup");
    const started = JSON.parse(await runCli(["daemon", "start", "--timeout", "45", "--json", "--home", home], true));
    supervisor = await ownedSupervisor();
    assert(supervisor, "isolated supervisor PID is not attributable to the launcher");
    const lock = read(lockFile);
    assert.equal(started.action, "started");
    assert.equal(started.home, home);
    assert.equal(started.logPath, logPath);
    assert.equal(started.listen, listen);
    assert.equal(lock.listen, listen);
    assert.equal(started.pid, supervisor.pid);
    assert.equal(lock.pid, supervisor.pid);
    assert(fs.statSync(logPath).isFile(), "isolated daemon log missing");
    const workers = await recordTree();
    const tcp = (await listeners()).filter(row => row.port === port);
    assert.equal(tcp.length, 1);
    assert.equal(tcp[0].address, "127.0.0.1");
    worker = workers.find(proc => proc.pid === tcp[0].pid);
    assert(worker && worker.parent === supervisor.pid, "isolated listener does not belong to supervisor");
    const terminalPipes = await recordTerminalWorkers();
    safeEmit("F8c-13 running supervisor and dedicated listener", {
      launchPid, supervisor: owned.get(supervisor.pid), worker, lock: lockFile, logPath, tcp, terminalPipes,
    });

    const credentialPath = path.join(home, "local-credential");
    await plainPaths([credentialPath]);
    const localCredential = fs.readFileSync(credentialPath, "utf8").trim();
    assert.match(localCredential, /^[A-Za-z0-9_-]{43}$/);
    registerRedaction(localCredential);
    client = createHostClient("tcp://" + listen, {
      clientId, clientType: "cli", localCredential: async () => localCredential,
      connectTimeoutMs: 8000, reconnect: { enabled: false }, logger: { debug() {}, info() {}, warn() {}, error() {} },
    });
    await client.connect();
    assert.equal(client.getLastServerInfoMessage()?.features?.agentRequestReceipts, true);
    const status = await client.getDaemonStatus();
    assert.equal(status.relayEnabled ?? status.relay?.enabled, false, "runtime relay must be disabled");
    const mock = await client.listProviderModels("mock", { cwd: path.join(root, "workspace") });
    const mockModelIds = (mock.models ?? []).map(model => model.id);
    const mockAvailable = mockModelIds.includes("ten-second-stream");

    safeEmit("F8c-14 authenticated client", { agentRequestReceipts: true, relayEnabled: false, mockAvailable, mockModelIds });
    assert.equal(mockAvailable, mode === "development", "mock provider mode mismatch");

    const dataRoot = path.join(home, "plugin-data", "feishu-bots");
    const stateFile = path.join(dataRoot, "state.json");
    if (seedSyntheticBinding) {
      fs.mkdirSync(dataRoot, { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify({
        version: 1, seen: [], jobs: [], bindings: [{
          chatId: "oc_f8_synthetic", ownerOpenId: "ou_f8_synthetic", agentId: "f8-synthetic-absent",
          boundAt: "2026-11-24T00:00:00.000Z",
        }],
      }), { flag: "wx" });
    }
    await cliJson("plugin", "install", source);
    const listing = await cliJson("plugin", "ls");
    const plugin = listing.find(item => item.id === "feishu-bots");
    assert.equal(plugin?.status, "running", "plugin ls must report running");
    const installedSource = read(path.join(home, "config.json")).plugins["feishu-bots"];
    assert.equal(installedSource.source, "directory");
    assert.equal(path.resolve(installedSource.path), source);
    const children = await recordTree();
    const pluginWorkers = [];
    for (const child of children.filter(proc => proc.parent === worker.pid)) {
      const [details] = await processes("-Filter 'ProcessId = " + child.pid + "'");
      if (details?.started === child.started && /[\\/]plugins[\\/]plugin-process\.js/i.test(details.entry)) {
        pluginWorkers.push({ ...child, entry: details.entry });
      }
    }
    assert.equal(pluginWorkers.length, 1, "plugin worker entry must be attributable to daemon worker");
    safeEmit("F8c-15 real directory plugin running", { plugin: plugin.id, status: plugin.status, source, pluginWorkers });

    const [page] = context.pages();
    await page.goto(origin + "/");
    const visible = label => page.getByText(label, { exact: true }).filter({ visible: true }).first();
    const settings = page.getByRole("button", { name: "设置", exact: true }).first();
    const skip = visible("跳过设置");
    await skip.or(settings).first().waitFor();
    if (await skip.isVisible()) await skip.click();
    await settings.click();
    await page.getByTestId("settings-add-host").click();
    await page.getByTestId("add-host-method-direct").click();
    await page.getByTestId("direct-host-input").fill("127.0.0.1");
    await page.getByTestId("direct-port-input").fill(String(port));
    await page.getByTestId("direct-host-submit").click();
    await page.getByTestId("add-host-modal").waitFor({ state: "hidden" });
    // Registering the first host opens the host onboarding wizard in 0.17.4.
    await skip.click();
    try {
      const pluginsTab = page.getByTestId("settings-host-section-plugins");
      if (!(await pluginsTab.isVisible())) await settings.click();
      await pluginsTab.click();
      await page.getByTestId("plugin-row-feishu-bots").click();
      await visible("未配置").waitFor();
    } catch (error) {
      const text = await page.locator("body").innerText({ timeout: 2000 });
      throw new Error(error.message + "\nWebUI URL: " + page.url().split(/[?#]/, 1)[0] + "\n" + text.slice(-1800));
    }
    assert(!fs.existsSync(credentialFile), "unexpected plugin credential file");
    if (seedSyntheticBinding) {
      await visible("已绑定 · 1 / 500").waitFor();
      await page.screenshot({ path: path.join(root, "unconfigured.png"), animations: "disabled" });
      safeEmit("F8c-16 real WebUI unconfigured", { stateFile, syntheticBindingCount: 1, credentialFilePresent: false });
    }
    await runBody?.({
      root,
      home,
      workspace: path.join(root, "workspace"),
      dataRoot,
      stateFile,
      credentialFile,
      origin,
      port,
      larkPort,
      page,
      context,
      client,
      fakeLark,
      credentials,
      emit: safeEmit,
      registerRedaction,
      cliJson,
      sdkVersion: "1.76.0",
      paseoVersion: version,
    });
  } catch (error) {
    errors.push(error);
    runErrors.push(error);
  } finally {
    const cleanupActions = [
      {
        name: "browser close",
        action: async () => {
          try {
            const snapshot = await processes();
            const browserName = path.basename(browserPath).toLowerCase();
            for (const proc of tree(snapshot, process.pid).filter(proc => proc.name.toLowerCase() === browserName)) {
              browserPids.set(proc.pid, proc);
            }
            const [activePage] = context?.pages() ?? [];
            if (activePage && activePage.url() !== "about:blank") {
              await activePage.goto("about:blank", { timeout: 3000 }).catch(() => {});
            }
          } finally {
            await context?.close();
          }
        },
      },
      { name: "authenticated WebSocket close", action: async () => { await client?.close(); } },
      {
        name: "isolated daemon stop",
        action: async () => {
          if (!launchPid) return;
          supervisor ??= await ownedSupervisor();
          if (!supervisor) {
            assert(!fs.existsSync(lockFile), "lock exists with unknown supervisor ownership");
            return;
          }
          await recordTree();
          await recordTerminalWorkers();
          assert.equal(read(lockFile).pid, supervisor.pid, "lock does not belong to this run");
          const tcp = (await listeners()).filter(row => row.port === port);
          assert(tcp.every(row => row.address === "127.0.0.1" && owned.has(row.pid)), "listener ownership changed");
          await cliJson("daemon", "stop", "--timeout", "20");
        },
      },
      ...(fakeLark
        ? [
            {
              name: "fake Feishu WS closed by daemon",
              action: async () => {
                const { openCount } = fakeLark.snapshot().ws;
                if (!openCount) return;
                await fakeLark.waitForWsClose(5000, openCount);
                assert.equal(fakeLark.activeResourceCounts().wsClients, 0);
                safeEmit("fake Feishu WS close evidence", { openCount, closeCount: fakeLark.snapshot().ws.closeCount });
              },
            },
            { name: "fake Feishu HTTP close", action: () => fakeLark.close() },
          ]
        : []),
      { name: "rejection HTTP server close", action: () => proxy.close() },
    ];

    const verifyResources = async () => {
      const expires = Date.now() + 8000;
      let remaining;
      do {
        remaining = (await processes()).filter(proc =>
          owned.get(proc.pid)?.started === proc.started || browserPids.get(proc.pid)?.started === proc.started);
        if (remaining.length) await delay(250);
      } while (remaining.length && Date.now() < expires);
      assert.deepEqual(remaining, [], "owned processes survived");
      assert(!fs.existsSync(lockFile), "isolated PID lock survived");
      assert.deepEqual(pipeNames(home), [], "isolated named pipes survived");
      const tcp = (await listeners()).filter(row => dedicatedPorts.includes(row.port));
      assert.deepEqual(tcp, [], "dedicated listeners survived");
      if (fakeLark) {
        const resources = fakeLark.activeResourceCounts();
        assert.deepEqual(resources, { sockets: 0, wsClients: 0, waiters: 0 }, "fake Feishu resources survived");
        safeEmit("fake Feishu resources released", resources);
      }
      safeEmit("owned process evidence", { daemon: [...owned.values()], browser: [...browserPids.values()] });
      for (const file of [path.join(home, "local-credential"), path.join(home, "daemon-keypair.json"), credentialFile]) {
        if (!fs.existsSync(file)) continue;
        await plainPaths([file]);
        fs.unlinkSync(file);
      }
    };

    finalResult = await finalizeIsolatedSession({
      root,
      before,
      errors,
      runErrors,
      cleanupActions,
      verifyResources,
      readLiveIdentity: liveIdentity,
      emit: safeEmit,
      scrub: scrubText,
      sensitiveValues,
      sdkVersion: "1.76.0",
      paseoVersion: version,
      onFinalize,
    });
  }
  return finalResult;
}
