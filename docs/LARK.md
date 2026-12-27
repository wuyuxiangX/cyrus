# Lark / Feishu

Cyrus can join a **Lark** (international, `open.larksuite.com`) or **Feishu**
(mainland China, `open.feishu.cn`) workspace as a bot: @mention it in a group
chat or send it a direct message, and it replies inside a thread using live
streaming Markdown cards.

One Cyrus session is bound to one **group thread** (`chat_id:root_id`) or one
**direct message** conversation (`dm:chat_id`).

## What you need

| Variable | Required | Description |
| --- | --- | --- |
| `LARK_APP_ID` | Yes | App ID from the Lark / Feishu Developer Console (`cli_...`) |
| `LARK_APP_SECRET` | Yes | App Secret from the Developer Console |
| `LARK_DOMAIN` | No | `"lark"` (default, `https://open.larksuite.com`), `"feishu"` (`https://open.feishu.cn`), or a custom `https://...` base URL for dedicated/private deployments |
| `LARK_CONNECTION_MODE` | No | `"websocket"` (default, no public URL needed) or `"webhook"` (`POST /lark-webhook`) |
| `LARK_ENCRYPT_KEY` | Webhook mode | Encrypt Key for AES-256-CBC decryption and `X-Lark-Signature` verification |
| `LARK_VERIFICATION_TOKEN` | Webhook mode | Verification Token for `url_verification` and event token checks |
| `LARK_STREAMING_CARD` | No | Set to `"false"` to disable CardKit live streaming cards and always post static Markdown cards (defaults to `"true"`) |

Cyrus registers the Lark / Feishu transport whenever both `LARK_APP_ID` and
`LARK_APP_SECRET` are set. In `webhook` mode, at least one of
`LARK_ENCRYPT_KEY` or `LARK_VERIFICATION_TOKEN` is also required so inbound
requests are always authenticated.

## Setup

### 1. Create a Custom App

1. Open the [Lark Developer Console](https://open.larksuite.com/app) (global) or
   [Feishu Developer Console](https://open.feishu.cn/app) (China) and create a
   **Custom App**.
2. Under **Add Features**, enable **Bot**.
3. Copy **App ID** and **App Secret** from **Credentials & Basic Info**.

### 2. Grant Permissions

Under **Permissions & Scopes**, enable the following tenant permissions:

- `im:message` or `im:message:send_as_bot` — reply to messages
- `im:message.p2p_msg:readonly` — receive direct messages
- `im:message.group_at_msg:readonly` — receive group `@mention` messages
- `im:message.group_msg` *(optional, recommended)* — read thread/topic history
  for catch-up context between mentions
- `im:message.reactions:write_only` — add/remove 👀 (`GLANCE`) and ✅ (`DONE`)
  acknowledgement reactions
- `cardkit:card:write` *(optional, recommended)* — enable CardKit v1 live
  streaming cards (`streaming_mode: true`). If omitted, Cyrus automatically
  falls back to static Card JSON 2.0 Markdown replies.

### 3. Configure Event Subscription

Under **Events & Callbacks → Event Configuration**:

#### Option A: Persistent WebSocket Connection (Recommended, no public URL)

1. Choose **Receive events through persistent connection** (长连接).
2. Add the **`im.message.receive_v1`** event.
3. Put your credentials in `~/.cyrus/.env`:

   ```sh
   LARK_APP_ID=cli_...
   LARK_APP_SECRET=...
   # Use "feishu" for mainland China (open.feishu.cn), or omit / "lark" for global (open.larksuite.com)
   LARK_DOMAIN=feishu
   ```

4. Publish a new version of your app and restart Cyrus. The log line
   `Lark event transport registered (websocket mode, ...)` followed by
   `Lark WebSocket long connection ready` confirms the connection is live.

#### Option B: HTTP Webhook

1. Choose **Send callbacks to developer's server** and set the Request URL to
   your Cyrus host plus `/lark-webhook`, e.g.
   `https://cyrus.example.com/lark-webhook`.
2. Copy the **Encrypt Key** and/or **Verification Token** from the
   **Encryption Strategy** tab.
3. Add the **`im.message.receive_v1`** event.
4. Put them in `~/.cyrus/.env`:

   ```sh
   LARK_APP_ID=cli_...
   LARK_APP_SECRET=...
   LARK_DOMAIN=feishu
   LARK_CONNECTION_MODE=webhook
   LARK_ENCRYPT_KEY=...
   LARK_VERIFICATION_TOKEN=...
   ```

5. Restart Cyrus before saving the Request URL in the Developer Console so
   Cyrus can answer the `url_verification` handshake automatically.

## How it behaves

**Group threads and DMs.** Group chats and direct messages have tailored lifecycles:
- **Group chats** bind to `${chat_id}:${root_id || message_id}` and reply in-thread (`reply_in_thread: true`) so main channels stay tidy. By default, Cyrus responds only to explicit `@mentions` (and back-reads up to 50 missed thread messages on each mention). Set `"larkThreadFollowing": true` in `~/.cyrus/config.json` to enable single-owner thread following: after you `@mention` Cyrus in a thread, you can keep replying without `@mentioning` again, and Cyrus automatically pauses with zero LLM calls the moment another participant speaks in that thread — resuming and catching up on everything said during the pause as soon as someone `@mentions` Cyrus again.
- **Direct messages (`p2p`)** bind to `dm:${chat_id}` and always respond directly with live streaming cards. Send `/new` or `/reset` in a DM at any time to start a fresh conversation without carrying older context forward. Quoting/replying to an earlier DM message automatically includes the quoted message as context.

**Live Linear progress mirrored back to Lark / Feishu.** When you ask Cyrus from a Lark / Feishu conversation to create and execute a Linear issue, Cyrus embeds a hidden HTML comment marker (`<!-- cyrus:lark-origin message_id=... chat_id=... chat_type=... -->`, invisible in Linear's UI; `[lark_origin=<message_id>:group]` is also accepted) in the issue description. When the Linear engineering session runs, Cyrus automatically mirrors its live progress into **one color-coded CardKit 2.0 status card** inside the originating Lark / Feishu thread (blue in-progress → orange needs-input → green completed / red error), keeping Linear and chat in sync without message spam.

**Only responds when addressed.** Even if your app has `im:message.group_msg`
enabled for thread history reads, Cyrus resolves its own `open_id` via
`/open-apis/bot/v3/info` and ignores group messages that do not explicitly
`@mention` the bot (including `@all` and mentions of other users), unless
`larkThreadFollowing` is enabled for an already-bound thread.

**Incremental thread catch-up.** In group threads, Cyrus records the timestamp
cursor of the last message it saw and back-reads up to the newest 50 messages
in the thread (`container_id_type=thread&sort_type=ByCreateTimeDesc`) on the
next `@mention`, passing only unread messages posted since the cursor as
background context.

**Live streaming cards with automatic fallback.** When `cardkit:card:write` is
granted (and `LARK_STREAMING_CARD` is not `"false"`), Cyrus opens a Card JSON
2.0 streaming card (`streaming_mode: true`) as soon as an explicitly addressed
turn starts, streams tool activity and assistant prose incrementally with
throttled strictly sequenced updates (automatically re-arming if a stream hits
Feishu's 10-minute `200850` timeout), and exits streaming mode once the final
answer arrives. If the app lacks `cardkit:card:write`, Cyrus logs a single
notice and falls back automatically to static Markdown cards.

**Reaction indicators.** Cyrus adds a 👀 (`GLANCE`) reaction on receipt and
swaps it for ✅ (`DONE`) when the turn finishes.

## Configuration

Optional settings in `~/.cyrus/config.json` (all hot-reloadable):

- `larkMcpConfigs`: list of paths to custom `.mcp.json` files to load for
  Lark / Feishu sessions only, mirroring `slackMcpConfigs` and
  `zulipMcpConfigs`. Tool policy is shared across chat platforms via
  `slackAllowedTools`.
- `larkThreadFollowing`: boolean (default `false`). When `true`, Cyrus follows
  non-@mention follow-ups from the user who `@mentioned` it in a bound group
  thread and pauses automatically as soon as another participant joins the
  thread, until someone `@mentions` Cyrus again. Requires `im:message.group_msg`.
- `larkBlockedChatIds` / `larkAllowedChatIds`: chat ID (`oc_...`) blocklist
  and allowlist. Denials are always silent.
- `userAccessControl`: supports `{ "larkOpenId": "ou_..." }` entries in
  `allowedUsers` and `blockedUsers` alongside Linear and `{ "slackId": ... }`
  entries, without cross-platform interference.

## Security note

In `webhook` mode, prefer setting `LARK_ENCRYPT_KEY` (not just
`LARK_VERIFICATION_TOKEN`). When `LARK_ENCRYPT_KEY` is configured, Cyrus
decrypts the AES-256-CBC body, enforces a 5-minute timestamp window, and
verifies `X-Lark-Signature` in constant time against the raw request body. In
`websocket` mode, Cyrus initiates an outbound TLS connection directly to the
Lark / Feishu Open Platform without exposing any inbound HTTP endpoint.
