# 主动通知与本机事件（G6）

本文件说明飞书插件主动通知的生产、投递、淘汰和信任边界。实现位于 `server/notices/`、`server/store/event-inbox.ts`，事件端口类型在 `shared/g-events.ts`。

## 1. 两个生产入口

### 1.1 已授权 agent 的工具

`feishu_bots_notify` 只提供给操作者声明中明确授予 `notify` 能力、且当前绑定与声明完全一致的交互前台 agent。输入只有 `requestId`（canonical UUID v4）和 `text`（UTF-8 最多 8 KiB，允许 LF、CRLF、制表符，拒绝其它控制字符）。插件按调用方的 `context.agent.id` 重新核对绑定与代数，不接收调用方传入的 `agentId`、`chatId`、`appId` 或会话字段。后台会话不获得该工具；即使直接调用也会被拒绝。

同一个 `requestId` 与同一 `text` 返回第一次的结果，不重复发送；同一个 `requestId` 配不同 `text` 返回 `G_REQUEST_CONFLICT`。请求记录持久化在 `<dataRoot>/notices.json`，插件重启后仍可复用或拒绝。

### 1.2 本机事件收件目录

本机进程把单个 JSON 事件写入 `<dataRoot>/events/`。数据根按 `PASEO_HOME/plugin-data/feishu-bots` 解析，未指定时在 `~/.paseo` 下。

投递约定：

1. 先在同一目录写普通临时文件（扩展名不要用 `.json`），写完关闭后再原子改名为 `<name>.json`。插件只读取 `events/` 下普通 `.json` 文件，忽略临时文件、子目录、符号链接和 junction。收件目录与插件处理目录本身、以及数据根以下的这两个目录，都会用 `lstat` 核对；任一级是符号链接或 junction 就停手并记诊断。
2. 每个文件先在同一卷内原子改名为 `<dataRoot>/event-processing/<name>.<随机>.claim`，之后只通过打开的文件句柄读取。删除前**立即**重新 `lstat` 数据根以下到目标文件的每一级，并把句柄的 `fstat` dev/ino 与最终 `lstat` 核对；文件被替换、变成链接、处理目录变成 junction 或 dev/ino 不符时不删除，记 `G_INVALID_DATA`（`operation=notices.inbox.identity`）并保留现场。检查与 unlink 之间仍有极短窗口，这是本机信任模型下的已知限制。处理失败、暂满或消费者要求重试时，把认领文件改名回 `events/`；若原文件名已被新件占用，返还件使用不冲突的 `<原名>.<随机>.restored.json`，两份都保留。启动扫描会把 `event-processing` 中的认领件接回继续处理；已有 `processing` 终态记录的认领件按“可能已开始”结算为 `settled`，不重投。
3. 单个文件最多 64 KiB。超过上限的文件不会被解析，记 `G_INVALID_DATA` 诊断后只清理该认领件。
4. 文件内容是一个事件信封：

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

`producerId`、`type`、`destinationAlias` 取 `extensions/capabilities.v1.json` 中登记的有限值；`eventId` 由生产者生成并在重投时保持不变。插件用 App ID、生产者与事件 ID 的 SHA-256 作去重键：同一事件只结算一次，重复文件不会再次发送。上一版 `notices.json` 里的明文 JSON 键在启动时迁移为同一摘要，迁移后的重复事件不再投递。已处理键至少保留到该事件的 `expiresAt`；达到 2000 条且没有过期键时，新事件按忙碌处理并留在 `events/` 等下一轮，不会淘汰仍然有效的键。`expiresAt` 在每次消费和重试前比较，已过期的事件丢弃。处理完成后只删除已认领的原件。

`payload` 按事件类型严格校验。内置 `notice` 类型只接受 `{ "text": "..." }`，与工具相同的 8 KiB 文本上限。`type` 为 `card-update`、`role-follow` 等其它事件时，事件交给启动时注入的 G4/G5 事件端口消费（见第 4 节）；没有消费方的事件按无效数据处理。

## 2. 声明与授权

能力声明位于 `<dataRoot>/extensions/capabilities.v1.json`，与 F7 的 `cards.v1.json` 分开加载，最多 64 KiB。操作者审核后安装或替换，重载 feishu-bots 生效。

- 缺文件时主动通知关闭。
- 文件无法解析、超过上限或不符合 schema 时记 `G_CONFIG_INVALID`，该能力关闭，收件目录中的事件保留不消费。
- 工具授权要求声明中的 binding 与当前 `agentId`、`chatId`、`boundAt` 完全一致，并且该 binding 有 `notify` 能力。解绑、换绑或换 App 后旧声明不再匹配，通知被拒绝。
- 事件目标可以是 binding（直接定位群）或 role slot。slot 目标由 G5 注入的有效槽位端口返回当前绑定；安装声明只限定哪些槽允许跟随和哪些生产者可投递，不要求有效现任等于声明里的原任。解析不到当前绑定时拒绝，不投递。
- 工具可见性与执行都按当前 App、绑定三元组和 `notify` 授予核对；声明或绑定变化后不再贡献工具。

## 3. 投递、重试与淘汰

- 通知和普通回复、审批、配对使用各自的队列与工作循环，互不阻塞。通知失败只影响通知记录，不改变回复或审批状态。
- 发送前重新核对 App ID、绑定三元组（agent、chat、boundAt）、当前声明和事件期限。核对失败时删除该待发项并记封闭错误码，不向新群改投。飞书通道的请求级守卫与真正发出 HTTP 在同一同步段；换绑、换 App、换代或取消发生在送线前时按明确拒绝结算，不记待核对。
- 飞书确认消息 ID 才记为 `confirmed`。明确拒绝记 `FEISHU_REJECTED`；限频按飞书给出的等待时间或退避重试，等待时间上限 60 秒，最多 3 次发送尝试，超过预算记 `FEISHU_RATE_LIMIT`；超时或无法确认 POST 结果记 `SEND_UNCERTAIN`，不盲目重发。
- 每个绑定最多保留 **200 条待发通知**。第 201 条到达时删除该绑定最旧的 `pending` 项、保留新项，并记 `G_BUSY`（`operation=notices.evict`）。已经交给通道的 `sending` 项不参与淘汰；没有可淘汰的 `pending` 项时拒绝新项；其它绑定的队列不受影响。
- 所有待发项、请求记录和已处理事件键都持久化在 `<dataRoot>/notices.json`，写入沿用 `server/store/` 的原子写和写链。事件去重、入队和淘汰请求记录在同一次提交完成；提交失败时保留认领文件等待重投。文件损坏时记 `STORE_CORRUPT` 并关闭通知能力，不覆盖原文件。
- 工具请求结果保留 24 小时且最多 2000 条；保留窗口内不因容量遗忘，满表且无可清理项时拒绝新请求（`G_BUSY`）。仍对应待发队列项的请求不受保留窗口清理，避免同一 `requestId` 产生第二个队列项；结算后重新计算保留期。
- 重启或重连后，`pending` 项继续投递；`event-processing` 中的认领件会被接回。停机前已经标记 `sending` 的项在下次启动时转为 `SEND_UNCERTAIN`，不自动补发；工具请求记录会保留该结果供同一 `requestId` 查询。断连期间队列保留，连接恢复后继续。退载等待有固定预算，超时后停止旧代写入和发送，把在途项留给恢复对账。

## 4. 跨单事件端口

`shared/g-events.ts` 导出 `GEventConsumer`：消费方提供 `type`、严格 `payload` schema 和 `consume(delivery)`，返回 `"settled" | "retry" | "uncertain"` 或 `void`（等同 `settled`）。`GEventDelivery` 含 App ID、生产者、事件 ID、版本、期限、目标（binding 或 slot）、解析到的当前绑定（slot 未解析时为 `null`）、`payload` 和 `session`。`session` 带扫描时的 App 与 generation，以及同步 `check()`；`check()` 会重新解析当前槽位/绑定，并与交付快照比较 App、generation、binding、boundAt、slot revision 和 `appId`，任一变化返回 `G_NOT_AUTHORIZED`。消费方在每次 `await` 后、外部效果前调用 `check()`，非 `null` 即停止。返回 `retry` 或抛错时不写终态、把文件放回收件目录重投；`uncertain` 保留去重键但不再重投。G6 在调用消费方前也会复核一次会话、声明与实时目标。

G4 用 `card-update` 类事件做卡片原地更新；G5 用 `role-follow` 类事件做换任，并提供 `slotResolver` 返回当前有效槽位绑定（可带 `appId`、`revision`）。两者通过 `createRuntime` 的 `eventConsumers` 与 `slotResolver` 注入，不需要读写通知队列或核心 state。

## 5. 信任边界与已知限制

本机生产者没有额外身份认证。信任完全依靠 `events/` 目录的文件系统权限，沿用 F7 的操作者审核安装模型。**任何能写该目录的本机进程都可以投递声明允许的事件；文件中的 `producerId` 只用于匹配声明规则，无法证明具体进程身份。** 操作者必须限制数据根和 `events/` 的写权限。

诊断只记录操作标识、封闭错误码和计数，不记录通知正文、事件 payload、路径或凭据。工具与事件的正文不进入日志。

## 6. M 阶段实测

1. 在真实飞书群用已授权 agent 调用 `feishu_bots_notify`，核对消息送达、文本完整性和重复 `requestId` 不重发。
2. 用本机合成协调事件写入 `events/`，核对非飞书发起链路送达目标群、文件被认领消费且重复事件不重发；再用 junction、同名替换和 1 MiB 文件核对宿主文件系统行为。
3. 停止并重启插件：核对 `pending` 通知在恢复后送达，`sending` 项不重复发送并显示为待核对；退载时挂起 POST，确认卸载在预算内返回。
4. 断网或飞书不可用时投递通知，恢复后核对队列继续；核对限频重试、极端 Retry-After 和最终失败提示，以及送线前换绑不会 POST。
5. 换绑、解绑、换 App 后核对旧通知不向新群改投；G5 换任后核对通知与卡片使用当前绑定。
