import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const root = new URL("../../",import.meta.url);
test("D7-nine-sections-point-to-existing-code-and-checks", async () => {
  const doc = await readFile(new URL("docs/范本.md",root),"utf8");
  const sections = doc.split(/^## /m).slice(1);
  assert.equal(sections.length,10);
  for (const [i,section] of sections.entries()) {
    assert.ok(section.startsWith(String(i+1)+". "));
    assert.ok(section.includes("对应检查"));
    const matches = [...section.matchAll(/`([\w/.\-]+):(\d+)` 的 `([^`]+)`/g)];
    assert.ok(matches.length > 0 && section.includes("示例 → "));
    assert.equal(matches.length,[...section.matchAll(/\.(?:ts|mjs|tsx):\d+/g)].length);
    for (const [,file,n,anchor] of matches) {
      const lines = (await readFile(new URL(file,root),"utf8")).split(/\r?\n/);
      assert.ok(lines[Number(n)-1]?.includes(anchor),file+":"+n+" must contain "+anchor);
    }
  }
});

test("D7-G8-feature-checklist-and-U1-U5-U6-U7-limits", async () => {
  const template = await readFile(new URL("docs/范本.md",root),"utf8");
  const checklist = template.split("### 新功能检查清单")[1];
  for (const term of ["shared/contracts.ts","主会话","shared/errors.ts","en.ts","zh-CN.ts","registerRpc",
    "编号","真实解析","scripts/check-allow.json","理由","npm ci --ignore-scripts","npm run check"]) {
    assert.ok(checklist.includes(term),term);
  }
  const status = await readFile(new URL("docs/status.md",root),"utf8");
  for (const term of ["3 秒确认","重推","16 MB","9.7 MB","F9","最早已结束","key 冲突","相同内容"]) {
    assert.ok(status.includes(term),term);
  }
});
