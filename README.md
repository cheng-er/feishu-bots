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
