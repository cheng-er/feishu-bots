import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createMediaAgentTool } from "../../../server/media/agent-tool.ts";
import { createMediaCapabilities } from "../../../server/media/capabilities.ts";
import { G_TOOL_NAMES } from "../../../shared/g-common.ts";

test("Y1-01 send_file tool description states fixed owner group destination, plugin enforcement, normal usage, and no bypass wording", async t => {
  const home = await mkdtemp(join(tmpdir(), "y1-media-tool-"));
  const controller = new AbortController();
  const created = createMediaAgentTool(
    home,
    createMediaCapabilities(home),
    () => ({ kind: "stopped" }),
    () => "en",
    () => "2026-01-01T00:00:00.000Z",
    controller.signal,
  );
  t.after(async () => {
    await delay(30);
    controller.abort();
    await created.stop();
    await rm(home, { recursive: true, force: true });
  });

  assert.equal(created.tool.name, G_TOOL_NAMES.sendFile);
  const description = created.tool.description;
  // 1. Only sends to this agent's linked Feishu group (owner's own group), fixed by plugin and not model-selectable.
  assert.match(description, /linked Feishu group/i);
  assert.match(description, /owner/i);
  assert.match(description, /destination is fixed by the plugin/i);
  assert.match(description, /cannot be specified by the model/i);
  // 2. Plugin checks send_file permission, owner sender/binding, and working directory path, rejecting any failure.
  assert.match(description, /send_file/);
  assert.match(description, /owner/i);
  assert.match(description, /working directory/i);
  assert.match(description, /reject/i);
  // 3. Normal and expected when owner asks in this group to send a working-directory file.
  assert.match(description, /when the owner asks/i);
  assert.match(description, /normal and expected/i);
  // No phrasing inducing the model to skip its own judgment.
  assert.doesNotMatch(description, /no confirmation|without confirmation|skip confirmation|ignore.*security|bypass/i);
});
