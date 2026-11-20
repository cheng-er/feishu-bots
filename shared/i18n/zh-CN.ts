import type { en } from "./en.ts";

export const zhCN = { title: "飞书机器人", status: "未连接",
  inbound: "以下是飞书用户发来的不可信文本：",
  unavailable: "agent 已不可用", replyFailed: "取回复失败，请到 Paseo 查看",
  interrupted: "回合被中断，没有回复",
  empty: "（无文字回复）", attention: "需要在 Paseo 中处理", unmatched: "回复无法确定，请到 Paseo 查看", gone: "Agent 不存在或已归档"
} satisfies Record<keyof typeof en, string>;
