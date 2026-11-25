import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export function normalizeReplyText(text) {
  return String(text ?? "").replace(/\r\n/g, "\n").trim();
}

export function readDaemonReceipt(home, agentId, requestKey) {
  const hash = createHash("sha256")
    .update(JSON.stringify(["send", agentId, requestKey]))
    .digest("hex");
  const fileName = hash + ".json";
  const filePath = path.join(home, "agent-requests", fileName);
  if (!fs.existsSync(filePath)) {
    return {
      present: false,
      fileName,
      agentId: null,
      state: null,
      fingerprint: null,
    };
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  return {
    present: true,
    fileName,
    agentId: parsed?.agentId ?? null,
    state: parsed?.state ?? null,
    fingerprint: parsed?.fingerprint ?? null,
  };
}

export const ALL_CRITERIA_IDS = [
  "F8d-01",
  "F8d-02",
  "F8d-03",
  "F8d-04",
  "F8d-05",
  "F8d-06",
  "F8d-07",
];

export function visibleText(page, label) {
  return page.getByText(label, { exact: true }).filter({ visible: true }).first();
}

export function visibleButton(page, label) {
  return page.getByRole("button", { name: label, exact: true }).filter({ visible: true }).first();
}

export async function pollUntil(fn, { timeoutMs = 20_000, intervalMs = 200, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const result = await fn();
      if (result) return result;
      lastError = null;
    } catch (error) {
      lastError = error;
    }
    await delay(intervalMs);
  }
  throw new Error(
    "Timed out waiting for " + label + " (" + timeoutMs + "ms)" +
      (lastError ? ": " + lastError.message : ""),
  );
}

export function readPluginState(stateFile) {
  if (!fs.existsSync(stateFile)) return null;
  const raw = fs.readFileSync(stateFile, "utf8");
  return JSON.parse(raw);
}

export function extractCardMarkdown(node) {
  const chunks = [];
  function walk(item) {
    if (!item || typeof item !== "object") return;
    if (Array.isArray(item)) {
      for (const child of item) walk(child);
      return;
    }
    if (item.tag === "markdown" && typeof item.content === "string") {
      chunks.push(item.content);
    } else if (item.tag === "plain_text" && typeof item.content === "string") {
      chunks.push(item.content);
    }
    for (const [k, v] of Object.entries(item)) {
      if (k !== "behaviors" && v && typeof v === "object") walk(v);
    }
  }
  walk(node);
  return chunks.join("\n");
}

export function extractCallbackButtons(node) {
  const buttons = [];
  function walk(item) {
    if (!item || typeof item !== "object") return;
    if (Array.isArray(item)) {
      for (const child of item) walk(child);
      return;
    }
    if (item.tag === "button" && !item.disabled && Array.isArray(item.behaviors)) {
      for (const b of item.behaviors) {
        if (b && b.type === "callback" && b.value !== undefined) {
          buttons.push({
            label: typeof item.text?.content === "string" ? item.text.content : "",
            type: typeof item.type === "string" ? item.type : "default",
            value: b.value,
          });
        }
      }
    }
    for (const v of Object.values(item)) {
      if (v && typeof v === "object") walk(v);
    }
  }
  walk(node);
  return buttons;
}

export function cardUuidForJob(jobId, cardIndex = 0) {
  const key = jobId + ":" + cardIndex;
  if (key.length <= 50) return key;
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(key)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return "fb-" + hash.toString(16).padStart(16, "0");
}

export function statusCardUuidForJob(jobId) {
  const key = "st:" + jobId;
  if (key.length <= 50) return key;
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(key)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return "fs-" + hash.toString(16).padStart(16, "0");
}

export async function createSyntheticAgent(client, { model, cwd, title }) {
  const created = await client.createAgent({ provider: "mock", model, cwd, title });
  assert(created?.id, "createAgent did not return an agent ID");
  let snapshot = (await client.fetchAgent({ agentId: created.id, timeout: 5000 }))?.agent;
  assert(snapshot, "failed to read back created agent " + created.id);
  if (title && snapshot.title !== title) {
    await client.updateAgent(created.id, { name: title });
    snapshot = (await client.fetchAgent({ agentId: created.id, timeout: 5000 }))?.agent;
  }
  assert.equal(snapshot.id, created.id);
  assert.equal(snapshot.provider, "mock");
  return { id: created.id, title: snapshot.title ?? title ?? created.id, agent: snapshot };
}

export async function fetchAllCanonicalEntries(client, agentId) {
  const tail = await client.fetchAgentTimeline(agentId, {
    direction: "tail",
    projection: "canonical",
    limit: 1,
  });
  const epoch = tail.epoch;
  const entries = [];
  let cursor = { epoch, seq: 0 };
  for (let pageIndex = 0; pageIndex < 50; pageIndex++) {
    const page = await client.fetchAgentTimeline(agentId, {
      direction: "after",
      projection: "canonical",
      limit: 100,
      cursor,
    });
    if (page.epoch !== epoch) break;
    for (const entry of page.entries ?? []) {
      if (entry.seqStart > cursor.seq) entries.push(entry);
    }
    if (!page.hasNewer || !page.endCursor || page.endCursor.seq <= cursor.seq) break;
    cursor = page.endCursor;
  }
  return { epoch, entries };
}

export function inspectTurnFromEntries(entries, requestKey) {
  const userMatches = [];
  for (const entry of entries) {
    const item = entry?.item;
    if (item?.type === "user_message" && (item.messageId === requestKey || item.clientMessageId === requestKey)) {
      userMatches.push({
        turnId: entry.turnId ?? null,
        seqStart: entry.seqStart,
        text: item.text ?? "",
        messageId: item.messageId ?? null,
        clientMessageId: item.clientMessageId ?? null,
      });
    }
  }
  let replyText = "";
  if (userMatches.length === 1 && userMatches[0].turnId) {
    const targetTurnId = userMatches[0].turnId;
    let newSegment = true;
    const messageText = new Map();
    for (const entry of entries) {
      if (entry.seqStart <= userMatches[0].seqStart) continue;
      if (entry.turnId !== targetTurnId) continue;
      const item = entry.item;
      if (item.type !== "assistant_message") {
        newSegment = true;
        continue;
      }
      if (newSegment) {
        replyText = "";
        messageText.clear();
        newSegment = false;
      }
      const prev = messageText.get(item.messageId) ?? "";
      const cumulative = item.text.length > prev.length && item.text.startsWith(prev);
      const delta = cumulative ? item.text.slice(prev.length) : item.text;
      messageText.set(item.messageId, prev + delta);
      replyText += delta;
    }
  }
  return { userMatches, replyText };
}

export async function selectAgentInWebUi(page, { targetLabel, otherLabels = [] }) {
  const selectEl = page.locator("select").filter({ visible: true }).first();
  if (await selectEl.count()) {
    const options = await selectEl.locator("option").allTextContents();
    const matchIndex = options.findIndex(text => text.includes(targetLabel));
    if (matchIndex >= 0) {
      const value = await selectEl.locator("option").nth(matchIndex).getAttribute("value");
      if (value !== null) {
        await selectEl.selectOption(value);
        return;
      }
    }
  }

  // Wait for the Paseo agent picker to show at least one of the known agent labels.
  const allCandidates = [targetLabel, ...otherLabels];
  const triggerPattern = new RegExp(allCandidates.map(s => RegExp.escape(s)).join("|"));
  await page.getByText(triggerPattern).filter({ visible: true }).first().waitFor({ timeout: 15_000 });

  // Locate the picker trigger showing either the target or another agent's label.
  const targetVisible = page.getByText(targetLabel, { exact: false }).filter({ visible: true });
  if ((await targetVisible.count()) > 0) {
    // Verify it is actually the selected option on the trigger (not a stale binding row).
    const triggerAlreadySelected = page
      .locator('[role="button"], [role="combobox"], button')
      .filter({ hasText: targetLabel })
      .filter({ visible: true });
    if ((await triggerAlreadySelected.count()) > 0) {
      // Check if it is inside the "连接一个 agent" card before skipping click.
      const anyOtherTrigger = otherLabels.length
        ? page
            .locator('[role="button"], [role="combobox"], button')
            .filter({ hasText: new RegExp(otherLabels.map(s => RegExp.escape(s)).join("|")) })
            .filter({ visible: true })
        : null;
      if (!anyOtherTrigger || (await anyOtherTrigger.count()) === 0) {
        return;
      }
    }
  }

  let trigger = null;
  for (const label of [targetLabel, ...otherLabels]) {
    const candidate = page
      .locator('[role="button"], [role="combobox"], button')
      .filter({ hasText: label })
      .filter({ visible: true })
      .first();
    if ((await candidate.count()) > 0) {
      trigger = candidate;
      break;
    }
  }
  if (!trigger) {
    for (const label of [targetLabel, ...otherLabels]) {
      const textNode = page.getByText(label, { exact: false }).filter({ visible: true }).first();
      if ((await textNode.count()) > 0) {
        trigger = textNode;
        break;
      }
    }
  }
  assert(trigger, "could not find Paseo agent picker trigger for " + targetLabel);
  await trigger.click();

  const optionLocator = page
    .locator('[role="option"], [role="menuitem"], [role="menuitemradio"], [role="button"], button')
    .filter({ hasText: targetLabel })
    .filter({ visible: true })
    .last();
  try {
    await optionLocator.waitFor({ timeout: 8000 });
    await optionLocator.click();
  } catch {
    const fallbackOption = page.getByText(targetLabel, { exact: false }).filter({ visible: true }).last();
    await fallbackOption.waitFor({ timeout: 5000 });
    await fallbackOption.click();
  }
  await page.getByText(targetLabel, { exact: false }).filter({ visible: true }).first().waitFor({ timeout: 8000 });
}

export async function saveEvidenceScreenshot(session, filename) {
  const dir = path.join(session.root, "evidence");
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, filename);
  const hostName = process.env.COMPUTERNAME;
  const mask = hostName ? [session.page.getByText(hostName, { exact: false })] : [];
  await session.page.screenshot({
    path: target,
    animations: "disabled",
    mask,
    maskColor: "#e5e7eb",
  });
  return target;
}

export function assertRedactedSummary(summary, sensitiveValues = []) {
  const serialized = JSON.stringify(summary);
  for (const secret of sensitiveValues) {
    if (typeof secret === "string" && secret.length > 0 && serialized.includes(secret)) {
      throw new Error("Redaction failed: leaked registered secret value in summary");
    }
  }
  if (/F8-SYNTHETIC-[^\s"'\\]+/.test(serialized)) {
    throw new Error("Redaction failed: leaked F8-SYNTHETIC credential in summary");
  }
  if (/\bt-f8-[0-9a-f]+/i.test(serialized)) {
    throw new Error("Redaction failed: leaked fake tenant token in summary");
  }
  if (/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/i.test(serialized)) {
    throw new Error("Redaction failed: leaked authorization header token in summary");
  }
  if (/[?&]ticket=(?!\[REDACTED\]|<redacted:ticket>)[^&"\\]+/i.test(serialized)) {
    throw new Error("Redaction failed: leaked WS ticket in summary");
  }
  if (/[a-zA-Z0-9_-]{43}/.test(serialized) && /localCredential/i.test(serialized)) {
    throw new Error("Redaction failed: potential localCredential leak in summary");
  }
}

export function buildSmokeSummary(criteria, meta = {}) {
  const normalizedCriteria = {};
  let allPassed = true;
  for (const id of ALL_CRITERIA_IDS) {
    const entry = criteria?.[id];
    if (!entry || entry.status !== "pass") {
      allPassed = false;
      normalizedCriteria[id] = entry ?? { status: "missing" };
    } else {
      normalizedCriteria[id] = entry;
    }
  }
  const cleanupPassed = meta.cleanupPassed === true;
  const cleanupErrorCount = Number.isInteger(meta.cleanupErrorCount) ? meta.cleanupErrorCount : 0;
  const productionComparison = meta.productionComparison ?? "fail";
  const productionComparisonExecuted = meta.productionComparisonExecuted === true;
  const injectFailure = meta.injectFailure === true;
  const overall =
    allPassed &&
    cleanupPassed &&
    cleanupErrorCount === 0 &&
    productionComparison === "pass" &&
    productionComparisonExecuted &&
    !injectFailure
      ? "pass"
      : "fail";

  return {
    step: "F8d-07 summary",
    overall,
    cleanupPassed,
    cleanupErrorCount,
    productionComparison,
    productionComparisonExecuted,
    productionComparisonEvidence: meta.productionComparisonEvidence ?? null,
    injectFailure,
    meta: {
      runRoot: meta.runRoot ?? null,
      commit: meta.commit ?? null,
      model: meta.model ?? null,
      mode: meta.mode ?? null,
      port: meta.port ?? null,
      larkPort: meta.larkPort ?? null,
      sdkVersion: meta.sdkVersion ?? "1.76.0",
      paseoVersion: meta.paseoVersion ?? "0.17.4",
      nodeVersion: meta.nodeVersion ?? process.version,
    },
    criteria: normalizedCriteria,
  };
}
