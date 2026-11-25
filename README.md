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

## 主动通知与本机事件（G6）

已授权 agent 可用 `feishu_bots_notify` 向自己的绑定群发通知；本机进程可把有限 JSON 事件原子投递到数据根下的 `events/` 收件目录，由操作者声明解析目标。每个绑定最多 200 条待发，超限丢最旧待发项并记诊断；同一事件只结算一次。

生产、投递、淘汰、重启行为与信任边界见 [docs/g-events.md](docs/g-events.md)。该机制不接管助理迁移前的守望提醒；守望仍走旧路径。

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
