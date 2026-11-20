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

test("A8-bare-secret", t => {
  const s = "AbCdEfGhIjKlMnOpQrStUvWxYz012345";
  const warn = t.mock.method(console, "warn", () => {});
  const samples = [s, "secret=" + s, String.raw`{\"app_secret\":\"${s}\"}`,
    JSON.stringify(JSON.stringify({ app_secret: 'short "quote" marker' })),
    "secret=short-marker", String.raw`{\"app_secret\":\"short marker\"}`];
  for (const text of samples) {
    assert.doesNotMatch(redact(text), /AbCd|short|marker/);
    logDiagnostic("INTERNAL", { detail: text, secret: "short-marker" });
  }
  assert.doesNotMatch(JSON.stringify(warn.mock.calls.map(c => c.arguments)), /AbCd|short|marker/);
  for (const prefix of ["oc_", "ou_", "om_"]) {
    const id = prefix + "0123456789abcdef".repeat(2);
    assert.equal(redact(id), id);
  }
});

test("A8-preserve-diagnostic-prose", () => {
  for (const text of ["the bearer of", "invalid token provided", "token count: 42"]) {
    assert.equal(redact(text), text);
  }
  const home = ["", "home", "eve"].join("/");
  assert.equal(redact("'" + home + "': permission denied"), "'/home/[redacted]': permission denied");
  assert.equal(redact("Token " + "12345678"), "[redacted]");
});

test("A8-github-slack-tokens", () => {
  for (const prefix of ["ghp_", "github_pat_", "xoxb-", "xoxp-"]) {
    assert.equal(redact("before " + prefix + "synthetic-123_45 after"), "before [redacted] after");
  }
});
