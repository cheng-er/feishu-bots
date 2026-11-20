import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const root = new URL("../../",import.meta.url);
test("D7-nine-sections-point-to-existing-code-and-checks", async () => {
  const doc = await readFile(new URL("docs/范本.md",root),"utf8");
  const sections = doc.split(/^## /m).slice(1);
  assert.equal(sections.length,9);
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
