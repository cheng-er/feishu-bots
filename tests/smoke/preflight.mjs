import assert from "node:assert/strict";

const root = "D:\\CCSwitch\\_iso\\f8-contract";
const home = root + "\\home";

async function selfTest() {
  // Load without launching or using the installed Paseo executable.
  const driver = await import("./harness.mjs");
  const baseline = {
    supervisor: { pid: 4100, started: "2026-11-24T00:00:00.000Z", listen: "127.0.0.1:18000" },
    listeners: [{ address: "127.0.0.1", port: 18000, pid: 4101 }],
    hashes: { "paseo.pid": "a".repeat(64), "config.json": "b".repeat(64) },
  };
  const baselineChanged = /BLOCKED: production baseline changed/;
  const tests = [
    ["F8c-01 missing home is rejected", () => assert.throws(
      () => driver.guardCli(["daemon", "stop"], home), /exactly one --home/)],
    ["F8c-02 foreign and relative homes are rejected", () => {
      for (const value of [".paseo", "C:\\test\\.paseo"]) assert.throws(
        () => driver.guardCli(["daemon", "stop", "--home", value], home), /isolated home/);
    }],
    ["F8c-03 endpoint and duplicate home overrides are rejected", () => {
      for (const extra of [["--host=127.0.0.1:16868"], ["--home=" + home]]) assert.throws(
        () => driver.guardCli(["daemon", "stop", "--home", home, ...extra], home), /override/);
    }],
    ["F8c-04 operational path rejects F2b, traversal and production port", () => {
      for (const value of ["D:\\CCSwitch\\_iso\\feishu-ui-home", root + "\\..\\f8-other"]) {
        assert.throws(() => driver.guardRoot(value), /fresh F8 run root/);
      }
      assert.throws(() => driver.guardPort(16868), /reserved port/);
    }],
    ["F8c-05 isolated environment drops inherited credentials and overrides", () => {
      const env = driver.isolatedEnv(root, {
        Path: "C:\\tools", PASEO_HOME: "C:\\test\\.paseo", APPDATA: "C:\\test",
        OPENAI_API_KEY: "synthetic-key", FEISHU_BOTS_F8_ORIGIN: "https://example.invalid",
        HTTPS_PROXY: "https://example.invalid", NODE_OPTIONS: "--unsafe",
      });
      assert.equal(env.PASEO_HOME, home);
      assert.equal(env.USERPROFILE, root + "\\profile");
      assert.equal(env.APPDATA, root + "\\profile\\appdata");
      assert.equal(env.TEMP, root + "\\profile\\temp");
      assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:9");
      assert.equal(env.HTTP_PROXY, "http://127.0.0.1:9");
      assert.equal(env.npm_config_offline, "true");
      assert.equal(env.OPENAI_API_KEY, undefined);
      assert.equal(env.NODE_OPTIONS, undefined);
      assert.equal(env.FEISHU_BOTS_F8_ORIGIN, undefined);
    }],
    ["F8c-06 browser rejects non-loopback and foreign loopback endpoints", () => {
      for (const url of ["https://example.invalid", "http://127.0.0.1:16868", "ws://localhost:16891/"]) {
        assert.equal(driver.browserTarget(url, 16891), false);
      }
      assert.equal(driver.browserTarget("http://127.0.0.1:16891/", 16891), true);
      assert.equal(driver.browserTarget("ws://127.0.0.1:16891/ws", 16891), true);
    }],
    ["F8c-R1-01 identical production snapshots are accepted", () => {
      assert.doesNotThrow(() => driver.guardLiveBaseline(baseline, structuredClone(baseline)));
    }],
    ["F8c-R1-02 changed supervisor PID blocks the run", () => {
      const after = structuredClone(baseline);
      after.supervisor.pid = 4102;
      assert.throws(() => driver.guardLiveBaseline(baseline, after), baselineChanged);
    }],
    ["F8c-R1-03 changed listener blocks the run", () => {
      const after = structuredClone(baseline);
      after.listeners[0].port = 18001;
      assert.throws(() => driver.guardLiveBaseline(baseline, after), baselineChanged);
    }],
    ["F8c-R1-04 changed stable file hash blocks the run", () => {
      const after = structuredClone(baseline);
      after.hashes["config.json"] = "c".repeat(64);
      assert.throws(() => driver.guardLiveBaseline(baseline, after), baselineChanged);
    }],
    ["F8c-R1-05 redaction ignores case and accepts either path separator", () => {
      const env = { USERPROFILE: "C:\\Profiles\\F8.Test", COMPUTERNAME: "F8-Host" };
      assert.equal(
        driver.redact("c:/profiles/F8.TEST/out C:\\PROFILES\\f8.test\\out c:/Profiles\\F8.Test/out f8-HOST C:/Profiles/F8XTest/out", env),
        "%USERPROFILE%/out %USERPROFILE%\\out %USERPROFILE%/out %COMPUTERNAME% C:/Profiles/F8XTest/out",
      );
    }],
    ["F8c-S1-01 comparison evidence is returned only after comparing snapshots", () => {
      assert.deepEqual(driver.guardLiveBaseline(baseline, structuredClone(baseline)), { result: "pass" });
      assert.throws(() => driver.guardLiveBaseline(baseline, { ...baseline, listeners: [] }), baselineChanged);
    }],
    ["F8c-S1-02 scenario selects only the requested checks", () => {
      assert.deepEqual(driver.scenarioChecks("base", "production", 16891), { lark: false, mock: false });
      assert.deepEqual(driver.scenarioChecks("lark", "development", 16891, 16892), { lark: true, mock: false });
      assert.deepEqual(driver.scenarioChecks("mock", "development", 16891), { lark: false, mock: true });
      assert.deepEqual(driver.scenarioChecks("full", "development", 16891, 16892), { lark: true, mock: true });
    }],
    ["F8c-S1-03 invalid scenario, listener and mock mode are rejected", () => {
      assert.throws(() => driver.scenarioChecks("unknown", "development", 16891), /invalid scenario/);
      assert.throws(() => driver.scenarioChecks("full", "production", 16891, 16892), /requires development/);
      assert.throws(() => driver.scenarioChecks("lark", "development", 16891), /requires --lark-port/);
      assert.throws(() => driver.scenarioChecks("lark", "development", 16891, 16868), /reserved port/);
      assert.throws(() => driver.scenarioChecks("lark", "development", 16891, 16891), /must differ/);
      assert.throws(() => driver.scenarioChecks("base", "development", 16891, 16892), /only valid with/);
    }],
  ];

  // Report each independent assertion and preserve all failures.
  for (const [name, test] of tests) {
    try { test(); console.log("PASS", name); }
    catch (error) { process.exitCode = 1; console.log("FAIL", name, error.message); }
  }

}

const argumentNames = {
  "--cli": "cli", "--run-root": "root", "--source": "source", "--commit": "commit",
  "--npm-cache": "npmCache", "--port": "port", "--mode": "mode",
  "--playwright": "playwright", "--browser": "browser", "--scenario": "scenario", "--lark-port": "larkPort",
};

function parseArgs(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const key = arg === "--inject-failure" ? "injectFailure" : argumentNames[arg];
    assert(key && !Object.hasOwn(options, key), "unknown or duplicate option: " + arg);
    if (key === "injectFailure") options[key] = true;
    else {
      assert(args[i + 1] && !args[i + 1].startsWith("--"), "missing value: " + arg);
      options[key] = args[++i];
    }
  }
  for (const [arg, key] of Object.entries(argumentNames)) {
    if (key !== "scenario" && key !== "larkPort") assert(options[key], "missing option: " + arg);
  }
  for (const key of ["port", "larkPort"]) {
    if (options[key] === undefined) continue;
    assert.match(options[key], /^[0-9]+$/, "port must be a decimal integer");
    options[key] = Number(options[key]);
  }
  return options;
}

try {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--self-test") await selfTest();
  else {
    const options = parseArgs(args);
    const { preflight } = await import("./harness.mjs");
    await preflight(options);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
