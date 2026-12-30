# Bot connections

Dedicated bot connections, under **Apps & MCP** on a bot's page, give a bot its own accounts
in other apps and its own MCP servers. They are separate from the workspace's MCP servers in
**Settings → Tools**. A Slack account, GitHub login or MCP server added for one bot is not
handed to other bots, threads, workers or group members.

Open the bot's page (hover its row under **Bots** and click its settings button) and open
**Apps & MCP** to add and manage its connections. You can:

- Give the bot accounts in Slack, Discord, Telegram, GitHub, Linear, Jira, Notion or Google.
- Call an HTTP API through operations you declare, or connect an MCP server over stdio or HTTP.
- Choose whether incoming events, such as Slack mentions, go to the bot's private chat or
  start an isolated turn that can reply in the app.
- Choose whether the bot also sees the workspace's and provider's own MCP servers.

A bot uses a connection only in the parts of Puku you allow, with the operations and write
approval you set. See [Permissions and approvals](#permissions-and-approvals).

## Access policies

Each bot has one policy, set in **Apps & MCP**. It decides which MCP servers the bot can reach.
The bot's own enabled connections are always available in every mode.

| Policy                                                  | What the bot can use                                                                                                                                      |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Dedicated only** (`dedicated`)                        | Only its own enabled connections and the permitted Puku tools. Inherited environment, project and provider-native MCP servers are suppressed.             |
| **Dedicated + selected workspace servers** (`selected`) | Its own connections, plus the workspace MCP servers you explicitly link to the bot. Each linked server is pinned to the configuration you approved.       |
| **Use existing workspace settings** (`inherit`)         | The workspace MCP servers and provider-native MCP servers the bot would normally get, plus its own connections. Existing bots use this policy by default. |

- **Dedicated only** is the safest choice for a bot that should work with only the accounts and
  tools you gave it. It requires a provider that supports hiding provider-native MCP servers.
  If the bot's provider doesn't, Puku says so in **Apps & MCP** instead of pretending the bot is
  isolated. See [Isolation](#isolation).
- **Dedicated + selected workspace servers** is for a bot that needs its own accounts plus one
  or two servers your workspace already runs. On the bot's page, link an environment or project
  server from the list. The link records the server's configuration digest. If the server's
  configuration changes, the link no longer matches and the server is withheld until you review
  and link it again. Unlink a server to remove it from the bot.
- **Use existing workspace settings** keeps the bot working like a regular chat in your
  workspace, with its dedicated connections added on top. It does not pin or filter workspace
  servers.

Changes take effect from the bot's next turn. A running turn finishes with the policy it
started with.

## Supported connectors

| Connector                  | What it connects                                                                                              | Credentials and notes                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| **Slack**                  | Channels and direct messages: read and send messages, list channels, look up users. Supports incoming events. | Bot token (`xoxb-...`) and Signing Secret. Optional app-level token (`xapp-...`) for Socket Mode.         |
| **Discord**                | Selected servers and channels: read and send messages, list channels. Supports incoming events.               | Bot token from the Discord developer portal. Optional public key for interaction checks.                  |
| **Telegram**               | Chats and groups: read and send messages. Supports incoming events.                                           | Bot token from BotFather. Optional webhook secret checked on incoming requests.                           |
| **GitHub**                 | Issues, pull requests, repositories and search. Supports incoming events.                                     | Personal access token or OAuth token. Restrict it to an owner and allowed repositories.                   |
| **Linear**                 | Issues, comments and projects. Supports incoming events.                                                      | API key or OAuth token. Restrict it to teams.                                                             |
| **Jira**                   | Issues and comments on one Atlassian site. Supports incoming events.                                          | Account email and API token for basic auth. Set the site URL, project keys and API version.               |
| **Notion**                 | Search, pages and databases.                                                                                  | Internal integration token or OAuth token. Restrict it to databases and a workspace.                      |
| **Google**                 | Gmail, Calendar and Drive with the bot's own Google account.                                                  | Google OAuth only. Choose scopes and optional default calendar and Drive folder.                          |
| **Custom HTTP / webhooks** | An HTTP API through operations you declare.                                                                   | No auth, bearer token, API key header, basic auth or OAuth. Declare each method, path and read-only flag. |
| **Custom MCP**             | A dedicated MCP server over stdio, Streamable HTTP or legacy HTTP+SSE.                                        | Local command, or URL with token, API key or OAuth. Discover its tools before choosing which to allow.    |

After saving a connection, use **Test** to check it. The connection status shows **Connected**,
**Needs auth**, **Error**, **Disabled** or **Unchecked**, with the last check time and a short
error code. For OAuth connections, use **Sign in** to authorize the bot and **Disconnect** to
remove its stored grant.

Register the exact callback URL shown during setup with the app's OAuth provider. A callback
on `localhost`, `127.0.0.1` or `[::1]` works only on the computer running Puku. To sign in from
another device, enable [Puku Connect](./remote-access.md) or set `T3CODE_BOT_OAUTH_CALLBACK_ORIGIN`
on the server to its public HTTPS origin (for example, `https://puku.example.com`) and restart
Puku. Register the new callback URL before signing in.

GitHub, Linear, Notion, Google and Custom MCP servers can discover their tools and operations.
Use **Discover tools** to list them, then keep only the ones the bot may use. Other connectors
start with the operations listed in their setup.

## Connect Slack

Each Slack connection belongs to one bot and uses its own Slack app, so the bot posts as itself
and only sees the channels you bind.

1. Create a Slack app at [api.slack.com/apps](https://api.slack.com/apps) with **From scratch**,
   and choose the workspace.
2. Open **OAuth & Permissions** and add bot token scopes the bot needs. Typical scopes are
   `app_mentions:read`, `channels:history`, `channels:read`, `groups:history`, `groups:read`,
   `chat:write`, `im:history`, `im:read`, `im:write` and `users:read`. Add only the scopes the
   bot's job needs. `groups:history` and `groups:read` are for private channels the bot is
   invited to; `im:*` is for direct messages.
3. Install the app to the workspace and copy the **Bot User OAuth Token** (`xoxb-...`).
4. Open **Basic Information** and copy the **Signing Secret**. Puku uses it to verify every
   incoming Slack request. An optional app-level token (`xapp-...`) is only needed for Socket
   Mode.
5. In Puku, open the bot's page, open **Apps & MCP**, add a **Slack** connection and paste the
   bot token into **Bot token** and the secret into **Signing Secret**. Give the connection a
   name and save it.
6. Add a binding for the channel or direct message the bot should listen to. A binding has its
   own hook ID. Save it, then copy the **Events API URL**. It ends with
   `/api/extensions/upcomputer.tasks/bot-hooks/<hookId>`, for example
   `https://<your-puku-address>/api/extensions/upcomputer.tasks/bot-hooks/abc123`. The URL needs
   an address Slack can reach, such as a [Puku Connect](./remote-access.md) tunnel or your
   public HTTPS address.
7. In the Slack app, open **Event Subscriptions**, turn on events, paste the URL as the
   **Request URL** and wait for Slack to verify it. Puku answers Slack's URL verification
   challenge automatically when the signing secret is correct. If verification fails, check the
   signing secret, make sure the connection is enabled, and check that the URL is reachable from
   the internet.
8. Subscribe to the bot events you want, such as `app_mention` for mentions and
   `message.channels`, `message.groups` or `message.im` for channel and direct messages. Invite
   the bot to each channel with `/invite @BotName`. Then reinstall the app if Slack asks you to.
9. In Puku, set the connection's allowed channels or direct messages and each binding's event
   filter. Use **Test** to confirm the token works.

A connection can have more than one binding, for example one per channel. Every binding has a
reply mode:

- With **Private Inbox** (`inbox`, the default), Puku delivers events to the bot's own chat.
  The bot can't reply to Slack during that turn.
- With **Automatic Replies** (`auto-reply`), Puku queues an isolated bot turn for each accepted
  event. Puku posts to the bound Slack channel or thread only when the bot calls `bot_app_reply`
  and the connection permits the write. With **Ask**, the reply waits for your approval.

Incoming requests are checked against the signing secret, deduplicated by Slack event ID, and
recorded in the connection's activity. Events the bot posts itself are ignored, so a reply does
not start another turn.

## Custom HTTP

Use **Custom HTTP** to let a bot call an API that has no built-in connector. The bot can call
only the operations you declare; it cannot choose an arbitrary URL or method.

- **Base URL** and **auth**: enter the API's base URL and choose **None**, **Bearer token**,
  **API key**, **Basic** or **OAuth**. For an API key, set the header name. For basic auth, fill
  the username and password credential slots. Default headers apply to every operation.
- **Operations**: add each operation the bot may call with a name, optional description, method
  (`GET`, `POST`, `PUT`, `PATCH` or `DELETE`), path template, optional query parameters, an
  optional JSON body schema and a **Read-only** flag. Mark an operation read-only only when it
  changes nothing. Non-read-only operations follow the connection's write approval.
- **Credentials**: fill only the slots your auth uses: bearer token, API key, username and
  password, or OAuth token. Puku adds the credential on the server when it makes the request.
  The bot sees the operation and its result, not the secret.
- **Allowed destinations**: optionally list the hosts or destinations this connection may
  reach. Requests outside the list are refused.

Puku blocks requests to loopback, private-network and link-local addresses, and to cloud metadata
addresses, by default. This stops a prompt or a stored configuration from turning the bot into a
way to probe the server's own network. To call an API on your LAN or another private network,
turn on **Allow private network** for that connection. Turn it on only for a connection you
control.

## Custom MCP

**Custom MCP** connects a dedicated MCP server to one bot. Choose one transport:

- **Streamable HTTP** (`http`) or legacy **HTTP+SSE** (`sse`): enter the server URL. Supply a
  bearer token, API key header or OAuth token if the server needs one. Remote servers follow
  the same private-network rule as Custom HTTP: public addresses only unless **Allow private
  network** is on.
- **stdio**: enter the command, arguments and optional working directory. Puku runs the command
  on the Puku server machine, as your OS user. Commands do not start until you approve them. The
  approval covers the exact command, arguments and working directory; if you change any of them,
  the approval is cleared and you must approve the new command before the server can start.
  Puku starts stdio servers with a minimal environment: only the environment variables you list
  for the connection are passed, not everything Puku runs with. Approve only commands you trust
  and keep the list of variables as short as the server needs.

After saving, use **Discover tools** to start the server once and list its tools. Each tool shows
whether it is read-only or destructive. Choose the operations the bot may use; calls to
non-read-only tools follow write approval. If discovery fails, the connection status shows the
error code.

## Permissions and approvals

Each connection has its own permissions. The bot cannot use a connection anywhere you did not
allow, even if the connection is enabled.

**Scopes** decide where the connection may be used:

| Scope       | Where it applies                                                                             |
| ----------- | -------------------------------------------------------------------------------------------- |
| **Chat**    | The bot's own permanent chat.                                                                |
| **Task**    | The bot's own background tasks rooted in its permanent chat.                                 |
| **Routine** | Scheduled prompts and scheduled webhooks that run in the bot's own chat.                     |
| **Group**   | The current Chief answering a verified request from a person in an explicitly allowed group. |
| **Inbound** | Receiving events from the app through enabled bindings.                                      |

- An empty **Operations** list allows all operations within the other permissions. Select specific
  operations to restrict the bot to those actions.
- **Group** requires an explicit group ID in **Allowed groups**. Other members and bots handling
  consultations cannot use that grant. **Allowed destinations** limits where the bot can act.
- Monitor notifications do not grant access to dedicated connections.
- **Write approval** controls operations that are not read-only:
  - **Deny** refuses every write. Use it for a read-only bot.
  - **Ask** accepts the write as a pending action and waits for you to approve or reject it.
    Puku records your decision before sending. It rechecks access and uses the same idempotency
    key when retrying a confirmed failure. If a request's outcome is unknown, for
    example after a network error, it is marked ambiguous instead of being retried blindly.
  - **Allow** sends writes without asking. Use it only for a bot and account whose writes you
    trust.

Connection activity shows deliveries, pending actions, approval decisions and recent operation
outcomes. You can retry failed deliveries. If the connection or binding changed while an event
was queued, send a new event after checking the updated settings.

## Isolation

Dedicated connections are scoped to a single bot. Its credentials, OAuth grants, bindings,
linked servers and audit entries are stored for that bot alone. Other bots, threads, workers and
group members do not receive them, and removing the bot removes its stored credentials from
Puku's secret store. Secrets never appear in connection lists, chat history or bot memory.

That protection is application-level authorization inside Puku. Puku checks the connection, the
scope of the turn, the operation list, the allowed groups and destinations, and the write policy
every time the bot calls a connection. In **Dedicated only** mode it also withholds workspace
MCP servers and the servers the provider would load on its own. Dedicated and Selected require
Codex, Claude Agent, Cursor or OpenCode 2. If a provider cannot isolate these servers, Puku
stops the turn. Choose a supported provider or use Inherit for ordinary chats.

A bot whose provider runs with **Full access** can still run shell commands as your OS user on
the Puku server machine. Such commands do not go through Puku's connections: the agent can use
network tools directly, read files your user can read (including Puku's own data folder), and
reach whatever credentials those files hold. Dedicated mode keeps workspace tools and accounts
out of the bot's tool list, but it cannot stop a full-access process from acting as you.

For real separation, give the bot its own environment: a separate Puku server or OS account, or
a container or VM with only the credentials and network access the bot needs. Use narrower
permission modes such as **Supervised** when the bot does not need Full access, and set
**Allowed destinations** and **Deny** or **Ask** write approval for its connections.
