import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as plugin from "@getpaseo/plugin";
import * as zod from "zod";
import { build } from "esbuild";

test("C6-C1-host-bundle-contribute-load-and-construct", async t => {
  // Paseo 0.16.2 compiler-build.js:210-212,294-319. The test entry exposes
  // the loader alongside the unchanged server contribution in the same bundle.
  const result = await build({
    stdin: {
      contents: 'export { default } from "./index.server.ts"; export { loadLark } from "./server/channel/feishu/runtime-loader.ts";',
      resolveDir: fileURLToPath(new URL("../", import.meta.url)),
    },
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "node20",
    jsx: "automatic",
    loader: { ".svg": "text" },
    external: ["@getpaseo/plugin", "@getpaseo/plugin/*", "zod"],
    write: false,
  });
  // bundle-evaluator.js:9-28,30-40. The host supplies its public modules
  // directly and resolves all other requests relative to its own location.
  const hostRequire = createRequire(join(tmpdir(), "paseo-host", "bundle-evaluator.js"));
  const factory = globalThis.eval(`(function(require) {
    const module = { exports: {} };
    const exports = module.exports;
    ${result.outputFiles[0].text}
    return module.exports;
  })`);
  const probes = [];
  const entry = factory(name => {
    if (name === "@getpaseo/plugin") return plugin;
    if (name === "zod") return zod;
    if (name === "fs" || name === "node:fs") {
      const fs = hostRequire(name);
      return { ...fs, readFileSync(path, ...args) {
        if (typeof path === "string" && path.endsWith("package.json")) probes.push(path);
        return fs.readFileSync(path, ...args);
      } };
    }
    assert.notEqual(name, "@larksuiteoapi/node-sdk", "The host does not supply Lark");
    return hostRequire(name);
  });
  let registered = false;
  const cleanup = entry.default({ handle() { registered = true; } });
  assert.equal(registered, true);
  try {
    assert.equal("__dirname" in globalThis, false);
    const lark = await entry.loadLark();
    assert.equal("__dirname" in globalThis, false);
    assert.ok(new lark.Client({ appId: "test", appSecret: "test", loggerLevel: lark.LoggerLevel.error }));
    await t.test("C1-G4-sdk-version-probes-unusable-absolute-paths", () => {
      assert.equal(probes.length, 2);
      for (const path of probes) {
        assert.ok(isAbsolute(path));
        assert.ok(path.includes("feishu-bots\0"));
      }
    });
  } finally {
    await cleanup();
  }
});
