import assert from "node:assert/strict";
import test from "node:test";
import { logDiagnostic, redact } from "../../server/diag/log.ts";

test("A8-redact-synthetic-credentials-and-user-paths", () => {
  const user = "fictional tester";
  const credential = "fake-value";
  for (const text of [
    ["C:", "Users", user, "file"].join("\\"),
    ["", "home", user, "file"].join("/"),
    ["", "Users", user, "file"].join("/"),
    "Bearer " + credential, "sk-" + credential,
    "token=Bearer " + credential, "token=Token " + credential, "Token " + credential, "token=" + credential, JSON.stringify({ appSecret: credential + " more" }),
  ]) {
    const cleaned = redact(text);
    for (const privateText of [user, credential, " more"]) assert.ok(!cleaned.includes(privateText));
  }
  assert.equal(redact("plain diagnostic"), "plain diagnostic");
});

test("A8-diagnostic-redacts-values-and-keeps-safe-context", t => {
  const warnings = t.mock.method(console, "warn", () => {});
  logDiagnostic("INTERNAL", { message: "Bearer " + "synthetic", count: 3, active: true });
  const args = JSON.stringify(warnings.mock.calls[0].arguments);
  for (const safe of ["INTERNAL", "3", "true"]) assert.ok(args.includes(safe));
  assert.ok(!args.includes("synthetic"));
});
