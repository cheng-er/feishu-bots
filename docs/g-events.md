# 主动通知与本机事件（G6）

本文件说明飞书插件主动通知的生产、投递、淘汰和信任边界。实现位于 `server/notices/`、`server/store/event-inbox.ts`，事件端口类型在 `shared/g-events.ts`。

## 1. 两个生产入口

### 1.1 已授权 agent 的工具

`feishu_bots_notify` 只提供给操作者声明中明确授予 `notify` 能力、且当前绑定与声明完全一致的交互前台 agent。输入只有 `requestId`（canonical UUID v4）和 `text`（UTF-8 最多 8 KiB，允许 LF、CRLF、制表符，拒绝其它控制字符）。插件按调用方的 `context.agent.id` 重新核对绑定与代数，不接收调用方传入的 `agentId`、`chatId`、`appId` 或会话字段。后台会话不获得该工具；即使直接调用也会被拒绝。

同一个 `requestId` 与同一 `text` 返回第一次的结果，不重复发送；同一个 `requestId` 配不同 `text` 返回 `G_REQUEST_CONFLICT`。请求记录持久化在 `<dataRoot>/notices.json`，插件重启后仍可复用或拒绝。

### 1.2 本机事件收件目录

本机进程把单个 JSON 事件写入 `<dataRoot>/events/`。数据根按 `PASEO_HOME/plugin-data/feishu-bots` 解析，未指定时在 `~/.paseo` 下。

投递约定：

1. 先在同一目录写普通临时文件（扩展名不要用 `.json`），写完关闭后再原子改名为 `<name>.json`。插件只读取 `events/` 下普通 `.json` 文件，忽略临时文件、子目录和符号链接。
2. 单个文件最多 64 KiB。超过上限的文件不会被解析，记 `G_INVALID_DATA` 诊断后删除。
3. 文件内容是一个事件信封：

```json
{
  "producerId": "scheduler",
  "eventId": "reminder-1",
  "type": "notice",
  "version": 1,
  "expiresAt": "2026-11-25T09:00:00.000Z",
  "destinationAlias": "reminder",
  "payload": { "text": "请查看今日安排" }
}
```

`producerId`、`type`、`destinationAlias` 取 `extensions/capabilities.v1.json` 中登记的有限值；`eventId` 由生产者生成并在重投时保持不变。插件按 `producerId + eventId`（含当前 App ID）去重：同一事件只结算一次，重复文件不会再次发送。`expiresAt` 在消费时比较，已过期的事件丢弃。处理完成后删除事件文件。

`payload` 按事件类型严格校验。内置 `notice` 类型只接受 `{ "text": "..." }`，与工具相同的 8 KiB 文本上限。`type` 为 `card-update`、`role-follow` 等其它事件时，事件交给启动时注入的 G4/G5 事件端口消费（见第 4 节）；没有消费方的事件按无效数据处理。

## 2. 声明与授权

能力声明位于 `<dataRoot>/extensions/capabilities.v1.json`，与 F7 的 `cards.v1.json` 分开加载，最多 64 KiB。操作者审核后安装或替换，重载 feishu-bots 生效。

- 缺文件时主动通知关闭。
- 文件无法解析、超过上限或不符合 schema 时记 `G_CONFIG_INVALID`，该能力关闭，收件目录中的事件保留不消费。
- 工具授权要求声明中的 binding 与当前 `agentId`、`chatId`、`boundAt` 完全一致，并且该 binding 有 `notify` 能力。解绑、换绑或换 App 后旧声明不再匹配，通知被拒绝。
- 事件目标可以是 binding（直接定位群）或 role slot。slot 目标经 G5 注入的现任解析端口取得当前绑定；解析不到时拒绝，不投递。

## 3. 投递、重试与淘汰

- 通知和普通回复、审批、配对使用各自的队列与工作循环，互不阻塞。通知失败只影响通知记录，不改变回复或审批状态。
- 发送前重新核对 App ID、绑定三元组（agent、chat、boundAt）和声明。核对失败时删除该待发项并记封闭错误码，不向新群改投。
- 飞书确认消息 ID 才记为 `confirmed`。明确拒绝记 `FEISHU_REJECTED`；限频按飞书给出的等待时间或退避重试，最多 3 次发送尝试，超过预算记 `FEISHU_RATE_LIMIT`；超时或无法确认 POST 结果记 `SEND_UNCERTAIN`，不盲目重发。
- 每个绑定最多保留 **200 条待发通知**。第 201 条到达时删除该绑定最旧的 `pending` 项、保留新项，并记 `G_BUSY`（`operation=notices.evict`）。已经交给通道的 `sending` 项不参与淘汰；其它绑定的队列不受影响。
- 所有待发项、请求记录和已处理事件键都持久化在 `<dataRoot>/notices.json`，写入沿用 `server/store/` 的原子写和写链。文件损坏时记 `STORE_CORRUPT` 并关闭通知能力，不覆盖原文件。去重键保留最近 2000 个事件，超出后最旧的键被遗忘。
- 重启或重连后，`pending` 项继续投递。停机前已经标记 `sending` 的项在下次启动时转为 `SEND_UNCERTAIN`，不自动补发；工具请求记录会保留该结果供同一 `requestId` 查询。断连期间队列保留，连接恢复后继续。

## 4. 跨单事件端口

`shared/g-events.ts` 导出 `GEventConsumer`：消费方提供 `type`、严格 `payload` schema 和 `consume(delivery)`。`GEventDelivery` 含 App ID、生产者、事件 ID、版本、期限、目标（binding 或 slot）、解析到的绑定（slot 未解析时为 `null`）和 payload。事件在调用消费方前已按 App ID + 生产者 + 事件 ID 去重，因此消费方对同一事件最多被调用一次；消费方抛错只记 `INTERNAL` 诊断，不重试。

G4 用 `card-update` 类事件做卡片原地更新；G5 用 `role-follow` 类事件做换任。两者通过 `createRuntime` 的 `eventConsumers` 依赖注入，不需要读写通知队列或核心 state。

## 5. 信任边界与已知限制

本机生产者没有额外身份认证。信任完全依靠 `events/` 目录的文件系统权限，沿用 F7 的操作者审核安装模型。**任何能写该目录的本机进程都可以投递声明允许的事件；文件中的 `producerId` 只用于匹配声明规则，无法证明具体进程身份。** 操作者必须限制数据根和 `events/` 的写权限。

诊断只记录操作标识、封闭错误码和计数，不记录通知正文、事件 payload、路径或凭据。工具与事件的正文不进入日志。

## 6. M 阶段实测

1. 在真实飞书群用已授权 agent 调用 `feishu_bots_notify`，核对消息送达、文本完整性和重复 `requestId` 不重发。
2. 用本机合成协调事件写入 `events/`，核对非飞书发起链路送达目标群、事件文件被消费且重复事件不重发。
3. 停止并重启插件：核对 `pending` 通知在恢复后送达，`sending` 项不重复发送并显示为待核对。
4. 断网或飞书不可用时投递通知，恢复后核对队列继续；核对限频重试和最终失败提示。
5. 换绑、解绑、换 App 后核对旧通知不向新群改投。
