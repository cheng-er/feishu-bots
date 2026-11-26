import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const api = await import("../../server/store/provision-directory.ts").catch(() => ({})) as Record<string, any>;

test("M3d-01 preset directory must exist and be a real directory without aliases", async () => {
  assert.equal(typeof api.validatePresetDirectory, "function");
  const root = await mkdtemp(join(tmpdir(), "m3d-preset-"));
  try {
    const dir = join(root, "work"); await mkdir(dir);
    assert.equal(await api.validatePresetDirectory(dir), dir);
    await writeFile(join(root, "file"), "x");
    await assert.rejects(api.validatePresetDirectory(join(root, "file")));
    await assert.rejects(api.validatePresetDirectory(join(root, "missing")));
    await assert.rejects(api.validatePresetDirectory(`${dir}\\..`));
    const link = join(root, "link"); await symlink(dir, link, "junction");
    await assert.rejects(api.validatePresetDirectory(link));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("M3d-02 auto paths are deterministic, isolated, recoverable and reject conflicts", async () => {
  assert.equal(typeof api.planAutoDirectory, "function");
  const root = await mkdtemp(join(tmpdir(), "m3d-auto-"));
  try {
    const path = await api.planAutoDirectory(root, "助手", "operation-1");
    assert.equal(await api.planAutoDirectory(root, "助手", "operation-1"), path);
    assert.notEqual(await api.planAutoDirectory(root, "助手", "operation-2"), path);
    await assert.rejects(api.planAutoDirectory(root, "CON", "operation-1"));
    await assert.rejects(api.planAutoDirectory(root, "../outside", "../bad"));
    await api.createAutoDirectory(root, path, "operation-1");
    await api.createAutoDirectory(root, path, "operation-1");
    await assert.rejects(api.createAutoDirectory(root, path, "operation-2"));
    const conflict = await api.planAutoDirectory(root, "other", "operation-3");
    await mkdir(conflict);
    await assert.rejects(api.createAutoDirectory(root, conflict, "operation-3"));
  } finally { await rm(root, { recursive: true, force: true }); }
});

