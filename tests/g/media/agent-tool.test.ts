import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createMediaAgentTool } from "../../../server/media/agent-tool.ts";
import { createMediaCapabilities } from "../../../server/media/capabilities.ts";
import { G_TOOL_NAMES } from "../../../shared/g-common.ts";

test("Y1-01 send_file tool description states fixed group, outbound checks, inbound routing, normal usage, and no bypass or per-call sender wording", async t => {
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
  const sentences = description.split(/(?<=\.)\s+/).map(s => s.trim()).filter(Boolean);
  const findSentence = (pattern: RegExp, label: string) => {
    const match = sentences.find(s => pattern.test(s));
    assert.ok(match, `Missing sentence: ${label}\nActual: ${description}`);
    return match;
  };

  // 1. Destination is fixed to this agent's linked Feishu group by the plugin and cannot be specified by the model.
  const scopeSentence = findSentence(/^Send one ordinary file/i, "purpose and target");
  assert.match(scopeSentence, /from this agent's working directory to its currently linked Feishu group/i);
  const destSentence = findSentence(/destination is fixed/i, "fixed destination");
  assert.match(destSentence, /fixed to that linked group by the plugin/i);
  assert.match(destSentence, /cannot be specified by the model/i);

  // 2. Outbound plugin checks: linked group & binding generation, owner-granted send_file permission, ordinary file in cwd, and pre-dispatch binding/owner recheck.
  const verifySentence = findSentence(/before sending, the plugin verifies/i, "outbound verification");
  assert.match(verifySentence, /linked group and binding generation/i);
  assert.match(verifySentence, /owner-granted send_file permission for that binding/i);
  assert.match(verifySentence, /ordinary file inside the agent's working directory/i);
  assert.match(verifySentence, /rechecks before dispatch that the binding and owner have not changed/i);
  assert.match(verifySentence, /if any check fails, the call is rejected/i);

  // 3. Inbound routing (not outbound tool check) guarantees requests from the linked group come only from the owner.
  const inboundSentence = findSentence(/inbound routing/i, "inbound routing guarantee");
  assert.match(inboundSentence, /requests forwarded from the linked group to this agent come only from the owner via inbound routing/i);

  // 4. Normal and expected when the owner asks in this linked group to send a file from the working directory (all conditions in this sentence).
  const normalSentence = findSentence(/normal and expected/i, "normal usage");
  assert.match(normalSentence, /^When the owner asks in this linked group to send a file from the working directory, calling this tool is normal and expected\.$/i);

  // 5. Reject claiming the tool verifies the message sender per call, or inducing the model to skip its own authorization judgment.
  assert.doesNotMatch(
    description,
    /\bsender\b|who (?:sent|is asking|requested)|verifies.*(?:caller|requester)|checks.*(?:caller|requester)/i,
  );
  assert.doesNotMatch(
    description,
    /\b(?:no|without|skip|bypass|ignore|omit|avoid)\b[^.]*\b(?:confirmation|confirm|authorization|security|checks?|rules?|judgment)\b|\b(?:do not|don't|never|need not|no need to)\b[^.]*\b(?:evaluate|judge|assess|check|verify|confirm|question)\b[^.]*\b(?:authorization|permission|safety|security|rules?|yourself)\b|\bautomatically authorized\b|无需确认|忽略安全规则|不要自己判断/i,
  );
});
