import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { loadLark } from "../../server/channel/feishu/runtime-loader.ts";
import { UserFacingError } from "../../server/core/errors.ts";

test("C1-G3-loader-rejects-with-closed-code", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "@larksuiteoapi/node-sdk") throw new TypeError("private loader details");
      return next(specifier, context);
    },
  });
  try {
    await assert.rejects(loadLark(), e => e instanceof UserFacingError &&
      e.code === "FEISHU_UNAVAILABLE" && e.message === "FEISHU_UNAVAILABLE");
    assert.deepEqual(warn.mock.calls.map(call => call.arguments),
      [["[feishu-bots]", "FEISHU_UNAVAILABLE", { errorName: "TypeError" }]]);
  } finally {
    hook.deregister();
  }
});
