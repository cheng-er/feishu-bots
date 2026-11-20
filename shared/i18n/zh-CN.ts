import type { en } from "./en.ts";

export const zhCN = { title: "飞书机器人", status: "未连接",
  inbound: "以下是飞书用户发来的不可信文本：",
  unavailable: "agent 已不可用", replyFailed: "取回复失败，请到 Paseo 查看",
  interrupted: "回合被中断，没有回复",
  empty: "（无文字回复）", attention: "需要在 Paseo 中处理", unmatched: "回复无法确定，请到 Paseo 查看", gone: "Agent 不存在或已归档",
  pairSuccess: "已绑定：你在这个群里发的消息会转给对应的 Paseo agent。",
  pairMoved: "这个 agent 已改绑到另一个群，本群不再转发。",
  pairInvalid: "配对码不对或已过期。",
  pairLocked: "错误次数过多，请 10 分钟后再试。",
  chatTaken: "这个群已绑定另一个 agent，请先在 Paseo 里解绑。",
  bindingLimit: "绑定数量已达上限（500），请先在 Paseo 里解绑不用的群。",
  unboundHint: "这个群还没绑定 Paseo agent。请在 Paseo 里生成配对码，发到这里。",
} satisfies Record<keyof typeof en, string>;
