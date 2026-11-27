# Feishu Bots

Feishu Bots connects Feishu group chats and direct messages to local Paseo agents through a single Feishu app.

## What you can do

- Pair a group or direct chat with an agent using a one-time code, and manage your pairings in Paseo.
- Send text from Feishu to the paired agent and receive its reply as cards in the same chat.
- Bots created through New Bot setup support sending and receiving images and files directly in the creator's direct chat once setup completes (provided the Feishu app has media permissions); chats without media approval post an explicit notice instead of dropping media silently.
- Test and save your Feishu app credentials, check the connection, and reconnect from plugin settings.
- Follow the agent’s progress in a status card, from the queue through completion.
- See the reply as the agent writes it: the status card shows a live text preview when the Feishu app has `cardkit:card:write`.
- Approve tool requests, confirm plans, and answer supported single-choice questions from buttons in Feishu. The person who paired the chat can use these buttons.
- Create a private internal Feishu group for an unpaired, unarchived agent. Paseo invites one verified recipient and pairs the group after confirming they’ve joined.

## What you need

- One Feishu self-built app with the bot capability enabled, and its App ID and App Secret.
- For messaging and chat lookup, grant `im:message.p2p_msg:readonly`, `im:message.group_msg`, `im:message:send_as_bot`, and `im:chat:readonly`. Subscribe over a long connection to `im.message.receive_v1`, `im.chat.member.bot.added_v1`, and `im.chat.member.bot.deleted_v1`.
- For interactive cards, add the `card.action.trigger` callback over a long connection in **Events & Callbacks**.
- Grant `cardkit:card:write` for live previews. Sending and receiving images and files requires `im:resource`; downloading images and files from messages also requires `im:message:readonly` ("Read messages in chats"). `im:resource` is also used for status card images. Status cards still work without live previews.
- For automatic group creation, grant `im:chat:create` or `im:chat`. The plugin uses `im:chat:readonly` to verify membership and uses the same event subscriptions.
- Publish a new app version in the Feishu Developer Console for permission changes to take effect.

## Known limits

- Pending pairing notifications are kept in memory and are lost if the plugin restarts before sending them.
- Questions with multiple parts, multiple selections, or more than five options must be answered in Paseo.
- Automatic group creation supports private internal groups with one verified recipient. External groups cannot be paired through this flow. Unpairing leaves the Feishu group intact.
- On Paseo 0.16.2, open **Settings → Plugins** to reach Feishu Bots from the home screen. The command palette lists Feishu Bots within a workspace.
