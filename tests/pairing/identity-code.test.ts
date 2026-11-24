import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { generateIdentityCode, hashIdentityCode } from "../../server/pairing/identity-code.ts";

test("F6c-02 generates distinct 12-byte codes and independent public UUID v4 identifiers", () => {
  for (const appId of ["cli_current", "cli_other"]) {
    const first = generateIdentityCode(appId);
    const second = generateIdentityCode(appId);
    for (const result of [first, second]) {
      assert.match(result.codeText, /^F6-ID [0-9a-f]{24}$/);
      assert.equal(result.codeText.length, 30);
      assert.match(result.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      const hex = result.codeText.slice(6).toLowerCase();
      const expectedHash = createHash("sha256").update("f6-identity-v1:" + appId + ":" + hex).digest("hex");
      assert.equal(result.codeHash, expectedHash, "Generated hash must match the returned code and App ID");
    }
    assert.notEqual(first.codeText, second.codeText);
    assert.notEqual(first.id, second.id);
    assert.notEqual(first.codeHash, second.codeHash);
  }
});

test("F6c-03 hashes the lowercased suffix with the identity domain and App ID", () => {
  assert.equal(hashIdentityCode("cli_current", "0123456789abcdef01234567"),
    "f25903b1e8b7e7412002a497c1d07774fc87f7180d9ed0e07285c7a69c3ae8bc");
  assert.equal(hashIdentityCode("cli_current", "0123456789ABCDEF01234567"),
    "f25903b1e8b7e7412002a497c1d07774fc87f7180d9ed0e07285c7a69c3ae8bc");
  assert.equal(hashIdentityCode("cli_other", "0123456789abcdef01234567"),
    "35dae20e7e2862a361a9fb3832db3da596002f56bb00efd82edba223408eb802");
});
