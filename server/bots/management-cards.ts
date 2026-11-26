// Card rendering only. Callers must authorize and constrain the rows before rendering.
export type ManagementRow = { name: string; status: string; profile: string; cwd: string };
const plain = (content: string) => ({ tag: "plain_text", content });
export function managementListCard(rows: readonly ManagementRow[]) {
  return {
    schema: "2.0",
    header: { title: plain("我的机器人"), template: "blue" },
    body: { elements: rows.length ? rows.map(row => ({
      tag: "div", text: plain(`${row.name}\n${row.status} · ${row.profile}\n${row.cwd}`),
    })) : [{ tag: "div", text: plain("暂无机器人") }] },
  };
}
