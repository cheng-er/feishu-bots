import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const OUT_PATH = "D:/CCSwitch/AI-bot/jobs/2026-11-25-multi-bot/impl/M6e/vault-check.json";
const TARGET = "m6e-pilot";

function vaultHits(text) {
  let hits = 0;
  for (const line of text.split("\n")) {
    if (!line.includes("AIMemory")) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    const payload = record.payload ?? {};
    if (["function_call", "custom_tool_call", "local_shell_call"].includes(payload.type)) {
      if (JSON.stringify([payload.arguments, payload.input, payload.action]).includes("AIMemory")) hits++;
    }
    for (const item of Array.isArray(record.message?.content) ? record.message.content : []) {
      if (item?.type === "tool_use" && JSON.stringify(item.input ?? "").includes("AIMemory")) hits++;
    }
  }
  return hits;
}

function* walkJsonl(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walkJsonl(p);
    else if (entry.name.endsWith(".jsonl")) yield p;
  }
}

let codexSessions = 0;
let codexAimemoryToolCalls = 0;
for (const file of walkJsonl(path.join(os.homedir(), ".codex", "sessions"))) {
  const text = fs.readFileSync(file, "utf8");
  const first = text.slice(0, text.indexOf("\n"));
  let cwd = "";
  try { cwd = JSON.parse(first).payload?.cwd ?? ""; } catch {}
  if (cwd.toLowerCase().includes(TARGET)) {
    codexSessions++;
    codexAimemoryToolCalls += vaultHits(text);
  }
}

let claudeSessions = 0;
let claudeAimemoryToolCalls = 0;
const claudeProjects = path.join(os.homedir(), ".claude", "projects");
if (fs.existsSync(claudeProjects)) {
  for (const dir of fs.readdirSync(claudeProjects)) {
    if (!dir.toLowerCase().includes(TARGET)) continue;
    for (const file of walkJsonl(path.join(claudeProjects, dir))) {
      claudeSessions++;
      claudeAimemoryToolCalls += vaultHits(fs.readFileSync(file, "utf8"));
    }
  }
}

const totalAimemoryToolCalls = codexAimemoryToolCalls + claudeAimemoryToolCalls;
const report = {
  checkedAt: new Date().toISOString(),
  targetNeedle: TARGET,
  codexSessions,
  codexAimemoryToolCalls,
  claudeSessions,
  claudeAimemoryToolCalls,
  aimemoryToolCallCount: totalAimemoryToolCalls,
  passed: totalAimemoryToolCalls === 0,
};

fs.writeFileSync(OUT_PATH, JSON.stringify(report, null, 2) + "\n", "utf8");
console.log(JSON.stringify(report, null, 2));
process.exitCode = totalAimemoryToolCalls === 0 ? 0 : 1;
