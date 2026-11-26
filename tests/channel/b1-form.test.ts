import { test } from "node:test";
import assert from "node:assert/strict";
import * as provision from "../../shared/provision.ts";

const api = provision as Record<string, any>;
const profiles = [{ id: "fast", name: "Fast", config: { provider: "one", model: "a" } },
  { id: "deep", name: "Deep", config: { model: "b" } }];
const dirs = { version: 1, directories: [{ key: "work", name: "Work", path: "C:\\Work" }], autoCreateRoot: "C:\\Bots" };

test("B1-02 valid Feishu form normalizes role and resolves only trusted keys", () => {
  assert.equal(typeof api.createSetupSnapshot, "function");
  const snapshot = api.createSetupSnapshot(profiles, dirs);
  const result = api.validateSetupForm({ role: "  Translator  ", profile: "fast", cwd: "work" }, snapshot, profiles, dirs);
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { role: "Translator", profileId: "fast", directory: { kind: "preset", key: "work", path: "C:\\Work" } });
  const auto = api.validateSetupForm({ role: "X", profile: "deep", cwd: "__auto__" }, snapshot, profiles, dirs);
  assert.deepEqual(auto.value.directory, { kind: "auto", root: "C:\\Bots" });
});

test("B1-03 missing and tampered values are rejected without accepting submitted paths", () => {
  assert.equal(typeof api.createSetupSnapshot, "function");
  const snapshot = api.createSetupSnapshot(profiles, dirs);
  for (const form of [null, {}, { role: " ", profile: "fast", cwd: "work" },
    { role: "x", profile: ["fast"], cwd: "work" }, { role: "x", profile: "unknown", cwd: "work" },
    { role: "x", profile: "fast", cwd: "C:\\Work" }, { role: "a".repeat(201), profile: "fast", cwd: "work" }]) {
    assert.equal(api.validateSetupForm(form, snapshot, profiles, dirs).ok, false);
  }
  const noAuto = { version: 1, directories: dirs.directories };
  assert.equal(api.validateSetupForm({ role: "x", profile: "fast", cwd: "__auto__" }, api.createSetupSnapshot(profiles, noAuto), profiles, noAuto).ok, false);
});

test("B1-04 any profile or directory definition change requires a fresh form", () => {
  assert.equal(typeof api.createSetupSnapshot, "function");
  const snapshot = api.createSetupSnapshot(profiles, dirs);
  const form = { role: "X", profile: "fast", cwd: "work" };
  const changedProfiles = structuredClone(profiles); changedProfiles[0].config.model = "new";
  const changedDirs = structuredClone(dirs); changedDirs.directories[0].path = "C:\\New";
  for (const [p, d] of [[changedProfiles, dirs], [profiles, changedDirs], [profiles.slice(1), dirs]]) {
    assert.deepEqual(api.validateSetupForm(form, snapshot, p, d), { ok: false, reason: "stale" });
  }
  const equivalent = structuredClone(profiles);
  equivalent[0].config = { model: "a", provider: "one" };
  assert.equal(api.validateSetupForm(form, snapshot, equivalent, dirs).ok, true);
});
