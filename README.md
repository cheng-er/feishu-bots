# Feishu Bots

Feishu Bots is a Paseo plugin that connects Feishu groups and direct chats to local Paseo agents under a shared Feishu application. It stores app credentials locally, connects over a Feishu long connection, pairs chats with one-time codes or automatic group creation, relays messages and replies, shows live status cards with optional streaming previews, and forwards approvals and single-select questions as interactive cards.

## Feishu app permissions

- `im:chat:create` (or `im:chat`) enables automatic group creation (`F6`). Post-create member verification reuses the existing `im:chat:readonly` permission and requires no extra long-connection event subscriptions. Permission changes take effect only after publishing a new app version in the Feishu Developer Console.
- `cardkit:card:write` enables live text previews in status cards. The plugin can operate without this permission and uses plain status cards in that case.
- Sending and receiving images and files requires `im:resource`; downloading images and files from messages also requires `im:message:readonly` ("Read messages in chats"). `im:resource` is also used for status card images.
- Interactive approval cards require subscribing to `card.action.trigger` over long connection under "Events & Callbacks" in the Feishu Developer Console.

## Automatic group creation (F6)

1. From the plugin settings page (while connected), generate a one-time recipient verification code (`F6-ID <24 hex>`) and send it to the current bot in a direct message, or complete a normal F1 pairing under the same App ID.
2. Select an unbound, unarchived Paseo agent and click **Create Feishu group**. The bot creates a private internal group (`chat_mode: "group"`, `chat_type: "private"`, `group_message_type: "chat"`) as group owner, invites the verified recipient, verifies membership via `im.v1.chatMembers.get`, and atomically commits the chat binding.

Limits and behavior:
- Only one group creation can be in flight per Feishu application at a time, and at most 50 operation records are retained (up to 500 combined bindings and active reservations).
- Group names default to the agent title (or `Paseo agent` when empty), truncated to 60 Unicode code points.
- Uncertain outcomes enter `needs_reconciliation` for manual handling; `f6.get`'s `retryMode` field is authoritative for which action is allowed (and any `needs_reconciliation` record can always be abandoned locally without network calls):
  - **Unknown `createChat` outcome** (timeouts, disconnects, `232068`, or interrupted `creating` requests across restarts; `chatId === null`, `retryMode: "same_request"`): manual retry replays the original `uuid` within the 10-hour deduplication window (with a 60-second safety margin) under the same App ID and verified recipient.
  - **Known group with unconfirmed membership** (including member-lookup rate limits after cooldown; `chatId !== null`, `retryMode: "check_member"`): manual retry runs read-only membership verification (`im.v1.chatMembers.get`) only, up to 3 rounds at 0s/+1s/+2s where each complete paginated round has its own 15-second deadline, without re-sending group creation.
  - **External group** (`external: true`, `retryMode: null`): cannot be retried to bind in v1 and can only be abandoned locally.
- Unbinding removes only the local Paseo binding and leaves the remote Feishu group intact. Switching or clearing the App ID clears the verified identity and challenge and moves active operations to `needs_reconciliation`.

## 专用卡片

专用卡片由 Paseo 前台交互 agent 手工触发，发到当前飞书应用下该 agent 已绑定的群。卡片由模板标题、栏目及纯文本条目组成。

1. **授权**。操作者审核模板，为每张卡填当前 `appId`，并从绑定列表或本机 `state.json` 精确抄录 `agentId`、`chatId` 和 `boundAt`。解绑重绑后需要核对新绑定并重新批准。飞书应用需要能调用 `im.v1.chat.get`，且该接口必须明确返回 `chat_mode: "group"`。
2. **安装**。管理好扩展目录的写权限，将 UTF-8 JSON 写入同目录的临时普通文件，再原子替换 `<dataRoot>/extensions/cards.v1.json`。数据根为 `<PASEO_HOME>/plugin-data/feishu-bots`，未指定时在 `~/.paseo` 下。缺文件时功能关闭，配置无效时检查本地 `F7_CONFIG_INVALID` 诊断。
3. **重载**。安装、替换或删除声明后重载 feishu-bots，再重开目标 agent 的交互会话。插件在后台读取一次注册表。若刚启动时工具尚未出现，等加载完成后重开会话。
4. **手工触发**。在对应 agent 的 Paseo 会话里请它用下列调用数据执行 `feishu_bots_send_card`，去绑定群核对标题、栏目和条目。调用数据包含全部登记栏目。同一次发布保留同一个 UUID v4 `requestId`，新发布使用新的 ID。

**限额与结果**。注册文件最多 64 KiB、32 个模板，单次工具输入最多 16 KiB，单张飞书卡片最多 12 KiB。每群至少间隔 60 秒，全局至少间隔 10 秒，同时最多一张在途。群核验也占用限额，繁忙时立即返回。已知限频时 `retryAfterMs` 提示剩余毫秒。遇到 `SEND_UNCERTAIN`，或取消时未收到结果，先在原群核对卡片，再决定是否另发。发送结果在当前插件贡献实例内最多保留 64 条、有效期 10 分钟。重载或重启后历史结果无法查询，飞书端 UUID 去重窗口尚未实测。

Windows 插件数据目录位于 UNC 网络共享路径时，专用卡片功能关闭，其余插件功能不受影响。

以下是合成注册文件。使用时将两条声明各自的 App ID 与绑定字段换成已批准的测试值。

```json
{
  "version": 1,
  "cards": [
    {
      "id": "news.daily",
      "appId": "cli_00000000000000a1",
      "binding": { "agentId": "example-news", "chatId": "oc_example_news", "boundAt": "2026-01-01T00:00:00.000Z" },
      "title": "合成资讯早报",
      "sections": [
        { "key": "summary", "label": "摘要", "maxItems": 1 },
        { "key": "highlights", "label": "要闻", "maxItems": 3 },
        { "key": "watch", "label": "关注点", "maxItems": 2 }
      ]
    },
    {
      "id": "coding.roadmap",
      "appId": "cli_00000000000000a1",
      "binding": { "agentId": "example-coding", "chatId": "oc_example_coding", "boundAt": "2026-01-01T00:00:00.000Z" },
      "title": "合成编码路线图",
      "sections": [
        { "key": "goal", "label": "目标", "maxItems": 1 },
        { "key": "progress", "label": "当前进展", "maxItems": 3 },
        { "key": "next", "label": "接下来", "maxItems": 3 },
        { "key": "blocked", "label": "阻塞", "maxItems": 2 }
      ]
    }
  ]
}
```

在 `example-news` 对应的交互会话执行一次。

```json
{
  "cardId": "news.daily",
  "requestId": "10000000-0000-4000-8000-000000000001",
  "sections": [
    { "key": "summary", "items": ["今日为合成演练"] },
    { "key": "highlights", "items": ["示例站点发布月度摘要"] },
    { "key": "watch", "items": ["下周核对示例数据"] }
  ]
}
```

上一笔完成且全局间隔达到 10 秒后，在 `example-coding` 对应的交互会话执行一次。

```json
{
  "cardId": "coding.roadmap",
  "requestId": "10000000-0000-4000-8000-000000000002",
  "sections": [
    { "key": "goal", "items": ["交付示例校验器"] },
    { "key": "progress", "items": ["完成输入校验"] },
    { "key": "next", "items": ["添加离线用例"] },
    { "key": "blocked", "items": ["暂无"] }
  ]
}
```

## 交互卡片（G4）

交互卡片在 F7 静态卡之外提供独立版本：绑定人发整条命令打开路线图总览或详情，按钮回调先确认再在同群发送详情，外部数据按单调版本原地 PATCH，获准的总览自动置顶。

1. **授权与安装**。操作者审核 `extensions/interactive-cards.v1.json`（与 F7 的 `cards.v1.json`、Gs 的 `capabilities.v1.json` 分开加载），填当前 `appId` 和绑定三元组 `agentId`/`chatId`/`boundAt`，并在 `capabilities.v1.json` 的 `bindings` 登记同一绑定、在 `capabilities` 授予 `interactive_cards`。缺文件或未授权时该模板不启用并记 `G_NOT_AUTHORIZED`；文件上限 64 KiB、32 张模板，配置出错记 `G_CONFIG_INVALID`。写入方式与 F7 相同（临时文件 + 原子替换），替换后重载插件生效。
2. **声明字段**。`id` 形如 `coding.roadmap`；`instance` 指定可 PATCH 的业务键与展示视图；`eventCreated` 为 `true` 时外部事件可新建任务卡；`pin` 为 `true` 时授权插件置顶自己的已确认实例；`views` 定义视图标题、栏目和是否显示按钮；`commands` 把整条命令别名映射到视图；`actions` 目前只支持 `detail`（打开同模板的另一个视图）。
3. **命令**。只有绑定人在本群发送与别名完全一致的整条文字才触发（`扩展后文字` 会去掉首尾空白）。命令不向 Paseo 发提示，也不生成作业。没有数据或数据已过期时只发一条 `cardOutdated` 提示。
4. **详情按钮**。按钮值包含模板、实例键、视图、内容版本、动作和 32 位 token。回调核对来源消息、群、绑定人、绑定代（当前声明与当前绑定一致）、token、版本、动作枚举和数据有效期；先确认发送配额，再立即 ACK（`cardOpening`），随后在同群发送详情。配额不足时如实提示「发送太频繁，请稍后再点」，不发卡。同一宿主投递 ID 只结算一次，重启后重放不会重复发卡。
5. **原地更新**。G6 在生产者/目的地/期限/去重校验后把卡片事件交给注册的消费者，G4 在发出点再次核对绑定和会话。新版本 PATCH 原消息，渲染内容相同则跳过。PATCH 被平台拒绝时提示 `cardOutdated`，下一次显式命令可发送替代卡。首次发卡前冻结正文、token 和 UUID。守卫拒绝时清除本次待发意图，授权恢复且配额允许后可重试。POST 或 PATCH 结果未知时保留记录，仅供对账。
6. **置顶**。仅 `pin: true` 的总览会置顶。创建前读取完整清单并记录意图，创建后确认并保存新 Pin 的归属。每次删除旧 Pin 前通过同一会话重新读取完整清单，只清理实例账本中由本插件机器人置顶且归属证据匹配的消息。用户手动取消后，同一内容版本不会自动置顶。`pinUncertain` 表示创建或确认结果待核对。
7. **限额与兼容**。每个 App 每群至少间隔 60 秒、全局至少间隔 10 秒发新消息（PATCH 不占新消息间隔），F7 与 G4 共用同一 App 配额和单在途槽。实例、数据、Pin 记录和发送意图各最多 200 条。发送意图表满时推迟新发卡并保留所有未决意图。业务版本下限另存，阻止回退和重复建卡。旧 `state.json` 可直接加载。Windows 数据目录为 UNC 路径时与 F7 一样关闭扩展卡能力。

合成声明示例（安装时替换为已批准的值）：

```json
{
  "version": 1,
  "cards": [
    {
      "id": "coding.roadmap",
      "appId": "cli_00000000000000a1",
      "binding": { "agentId": "example-coding", "chatId": "oc_example_coding", "boundAt": "2026-01-01T00:00:00.000Z" },
      "title": "合成路线图",
      "instance": { "key": "roadmap", "view": "overview" },
      "eventCreated": false,
      "pin": true,
      "views": [
        {
          "key": "overview", "title": "合成路线图总览", "buttons": true,
          "sections": [
            { "key": "goal", "label": "目标", "maxItems": 1 },
            { "key": "progress", "label": "进展", "maxItems": 3 }
          ]
        },
        {
          "key": "detail", "title": "合成路线图详情", "buttons": false,
          "sections": [
            { "key": "goal", "label": "目标", "maxItems": 1 },
            { "key": "steps", "label": "步骤", "maxItems": 5 }
          ]
        }
      ],
      "commands": [
        { "alias": "roadmap", "view": "overview" },
        { "alias": "roadmap-detail", "view": "detail" }
      ],
      "actions": [ { "id": "detail", "kind": "detail", "label": "详情", "view": "detail" } ]
    }
  ]
}
```

事件由 G6 按操作者声明校验生产者、期限和去重后，经注入端口转给本能力；本能力再次校验 payload、视图引用、期限和单调版本。

## 转交

获准的 Paseo 前台 agent 可以把一段文字转给某个角色槽当前对应的 agent，例如问答转助理、助理转编码。插件只通过 Paseo 向目标 agent 发一轮提示，目标不需要自己的飞书绑定；来源群只收到一条「已转给 X」的回执卡。转交来源用宿主工具上下文里的调用方 agent ID 核对，不靠消息前缀。

1. **授权**。操作者审核并安装 `<dataRoot>/extensions/capabilities.v1.json`：`bindings` 登记来源群的 `bindingId`、`agentId`、`chatId`、`boundAt`；`roleSlots` 登记目标槽的 `slotId`、`agentId`、显示名；`capabilities` 给来源绑定授予 `transfer`；`routes` 把 `routeId` 连到来源绑定和目标槽。声明的 `appId` 必须与当前凭据一致，解绑重绑或换应用后要重新核对。
2. **安装**。把 UTF-8 JSON 写成同目录临时普通文件，再原子替换。缺文件时转交工具不出现；文件损坏时检查本地 `G_CONFIG_INVALID` 诊断。
3. **重载**。安装、替换或删除声明后重载 feishu-bots，再重开目标 agent 的交互会话。换任由操作者在混跑期手改声明并重载；已被宿主接受的提示保留提交时的目标。
4. **调用**。在来源 agent 的会话里请它调用 `feishu_bots_transfer`，传 `requestId`（UUID v4）、`routeId` 和正文 `text`（UTF-8 上限 16 KiB）。同一次转交保留同一个 `requestId`；正文或路由变了要换新 ID。
5. **结果**。宿主接受提示即 `confirmed`，来源群收到「已转给 X」；`queued` 表示同一次请求已经落盘且仍在提交；`rejected` 带封闭错误码（未授权、未配置、目标不存在、宿主明确拒绝等）；`uncertain` 表示断线、超时或无法证实是否接受，先在 Paseo 核对，不要换 ID 盲目重发。目标忙碌或待审批时由宿主排队。重复提交同一 ID 且内容相同会复用已记录的结果，不会再次投递或发卡。

同一请求只在首次落盘时冻结目标 agent 与显示标签：换槽或改名后重放仍显示原目标。外部请求键由完整请求作用域（应用、来源 agent、群、绑定代数、请求 ID）的摘要派生，不同来源复用同一请求 ID 不会撞键。

限额：声明文件最多 64 KiB；每个应用保留最多 200 条转交请求记录。已确认、待核对和进行中的记录在保留期内不淘汰，只有已拒绝的记录可以被淘汰；容量已满且没有可淘汰记录时，新请求返回忙碌。缺有效目标槽时提示检查 `capabilities.v1.json`。

以下是合成声明和一次调用。使用时把 App ID、绑定与目标 agent 换成已批准的测试值。

```json
{
  "version": 1,
  "appId": "cli_00000000000000a1",
  "bindings": [
    { "bindingId": "question", "agentId": "example-question", "chatId": "oc_example_question", "boundAt": "2026-01-01T00:00:00.000Z" }
  ],
  "roleSlots": [
    { "slotId": "assistant", "agentId": "example-assistant", "displayName": "助理", "allowFollow": false }
  ],
  "capabilities": [{ "bindingId": "question", "capability": "transfer" }],
  "routes": [{ "routeId": "to-assistant", "sourceBindingId": "question", "targetSlotId": "assistant" }],
  "producers": []
}
```

```json
{ "requestId": "50000000-0000-4000-8000-000000000001", "routeId": "to-assistant", "text": "请处理这段用户原话" }
```

## 主动通知与本机事件（G6）

已授权 agent 可用 `feishu_bots_notify` 向自己的绑定群发通知；本机进程可把有限 JSON 事件原子投递到数据根下的 `events/` 收件目录，由操作者声明解析目标。每个绑定最多 200 条待发，超限丢最旧待发项并记诊断；同一事件只结算一次。

生产、投递、淘汰、重启行为与信任边界见 [docs/g-events.md](docs/g-events.md)。该机制不接管助理迁移前的守望提醒；守望仍走旧路径。

## 图片与文件

操作者在数据根安装 `extensions/capabilities.v1.json`（上限 64 KiB），插件重载后生效。只有声明中钉住 App、绑定和绑定代数的群才收发附件；缺少声明或声明损坏时关闭附件能力，文字收发不受影响。`capability` 取 `receive_media`（入站）和 `send_file`（出站）。

```json
{
  "version": 1,
  "appId": "cli_xxxxxxxxxxxxxxxx",
  "bindings": [
    { "bindingId": "question", "agentId": "example-question", "chatId": "oc_example_question", "boundAt": "2026-01-01T00:00:00.000Z" }
  ],
  "roleSlots": [],
  "capabilities": [
    { "bindingId": "question", "capability": "receive_media" },
    { "bindingId": "question", "capability": "send_file" }
  ],
  "routes": [],
  "producers": []
}
```

- **入站**。绑定人在绑定群发一张图片或一个文件，每条消息只取一个资源。插件按消息 ID 和资源 key 下载，流式限制在图片 10 MB、文件 30 MB 以内，校验图片内容后存入 `<数据根>/media/<绑定>/`。落盘后经宿主 `uploadFile` 上传并冻结 `uploaded_file` 引用，再随本轮提交给绑定的 agent。文件自落盘起保留 7 天；到期未处理的作业明确拒绝并提示重发。图片和文件的消息以「附件已排队」「附件被拒绝」「附件待核对」提示。
- **出站**。获准的前台交互会话获得工具 `feishu_bots_send_file`，输入为 `requestId`（UUID v4）和 `relativePath`。根目录取宿主返回的调用方 cwd；插件拒绝绝对路径、`..`、ADS、设备名、符号链接 / junction 逃逸和打开期间变化的读取对象，只用同一句柄有界读取普通文件（图片 10 MB、文件 30 MB），上传飞书后发往当前绑定群。`requestId` 相同且路径相同会复用已结算结果；同键不同路径返回冲突，不重复送件。
- 结果状态为 `confirmed`、`rejected`（带封闭错误码）或 `uncertain`。`uncertain` 表示飞书可能已收到，先到原群核对，不要换请求 ID 重发。
- M 阶段用真实飞书核对应用媒体权限、平台大小边界和群内呈现；入站还需验证 0.17.4 provider 实际读取图片 / 文件。

## Development

Use Node.js 24.22.2 and its bundled npm. From this directory:

```sh
npm ci --ignore-scripts
npm run check
```

- `npm run typecheck` checks the server and client independently. The client does not inherit Node globals.
- `npm test` runs the checker fixtures and TypeScript smoke tests.
- `npm run check:rules` checks the source tree and the actual npm pack list without publishing.
- `node scripts/check.mjs --rule IMPORT --root .` runs one rule against a plugin directory.

See [docs/checks.md](docs/checks.md) for diagnostics and exceptions. Paseo supplies the plugin SDK, zod, React and React Native. The only production npm dependency is the lazily loaded Feishu SDK.
