# Feishu Bots

Feishu Bots is a Paseo plugin that connects Feishu groups and direct chats to local Paseo agents under a shared Feishu application. It stores app credentials locally, connects over a Feishu long connection, pairs chats with one-time codes or automatic group creation, relays messages and replies, shows live status cards with optional streaming previews, and forwards approvals and single-select questions as interactive cards.

## Feishu app permissions

- `im:chat:create` (or `im:chat`) enables automatic group creation (`F6`). Post-create member verification reuses the existing `im:chat:readonly` permission and requires no extra long-connection event subscriptions. Permission changes take effect only after publishing a new app version in the Feishu Developer Console.
- `cardkit:card:write` enables live text previews in status cards. The plugin can operate without this permission and uses plain status cards in that case.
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

1. **授权与安装**。操作者审核 `extensions/interactive-cards.v1.json`（与 F7 的 `cards.v1.json`、Gs 的 `capabilities.v1.json` 分开加载），填当前 `appId` 和绑定三元组 `agentId`/`chatId`/`boundAt`。文件上限 64 KiB、32 张模板。写入方式与 F7 相同（临时文件 + 原子替换），替换后重载插件生效。缺文件时命令按普通消息处理，配置出错记 `G_CONFIG_INVALID` 诊断。
2. **声明字段**。`id` 形如 `coding.roadmap`；`instance` 指定可 PATCH 的业务键与展示视图；`eventCreated` 为 `true` 时外部事件可新建任务卡；`pin` 为 `true` 时授权插件置顶自己的已确认实例；`views` 定义视图标题、栏目和是否显示按钮；`commands` 把整条命令别名映射到视图；`actions` 目前只支持 `detail`（打开同模板的另一个视图）。
3. **命令**。只有绑定人在本群发送与别名完全一致的整条文字才触发（`扩展后文字` 会去掉首尾空白）。命令不向 Paseo 发提示，也不生成作业。没有数据或数据已过期时只发一条 `cardOutdated` 提示。
4. **详情按钮**。按钮值包含模板、实例键、视图、内容版本、动作和 32 位 token。回调核对来源消息、群、绑定人、绑定代数、token、版本和动作枚举；先立即 ACK（`cardOpening`），再在同群发送详情。30 秒内的同一动作重放、失效卡、越权和未登记动作都会被拒绝。
5. **原地更新**。G6 的卡片事件端口向本能力投递 `{ eventId, expiresAt, payload: { templateId, instanceKey, revision, terminal, views } }`。同一 App/绑定代数/模板/业务键始终定位同一 `messageId`；新版本 PATCH 原消息，渲染内容相同则跳过。PATCH 被拒（编辑窗或权限）时提示 `cardOutdated`，下一次显式命令插入替代卡；结果未知只记 `unconfirmed`，下一次命令再对账，不自动重发。
6. **置顶**。仅 `pin: true` 的总览会置顶，顺序为「列完整置顶清单 → 创建新 Pin → 再列清单确认 → 只删除本插件记录的旧 Pin」。用户手动取消后，同一内容版本不再自动置顶；`pinUncertain` 表示创建或确认失败，此时不删除任何旧 Pin。
7. **限额与兼容**。每个 App 每群至少间隔 60 秒、全局至少间隔 10 秒发新消息（PATCH 不占新消息间隔）；实例、数据、Pin 记录和发送意图各最多 200 条。新增字段对旧 `state.json` 可选，旧存档可直接加载。Windows 数据目录为 UNC 路径时与 F7 一样关闭扩展卡能力。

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
