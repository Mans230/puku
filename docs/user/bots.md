# Bots

A bot is a personal assistant: one permanent chat with its own memory. You talk to it like any
chat, it remembers what matters, and it can do bigger jobs in the background while you keep
talking.

Bots work best with a clear role. Name them after the job, such as "Inbox manager", "Release
helper" or "Research assistant", and say in the instructions what the job covers.

## Create a bot

- From scratch: click **+** next to **Bots** in the sidebar and describe what the bot should do.
  That is all it needs. Leave the name empty and the bot picks its own. Look, model, permissions
  and project are under **Customize**.
- From an existing chat: right-click the chat in the sidebar, or click its title in the chat
  header, and choose **Turn into bot**. The chat keeps its history, model and permissions. A chat
  that is still running, archived, or a worker's run can't become a bot.
- On your phone: tap **+** next to **Bots** in the **Chats** tab.
- By asking: tell a bot or any chat to create a bot, such as "make me a release helper bot".
  The agent creates it with the same settings, and can also change bots when you ask.

## The first message

A new bot writes first. It says who it is, lists what it can do for you in its role, and offers a
few first tasks. Click one to start it, or write your own. The welcome is a normal turn, so it uses
the bot's provider.

The list stays on the bot's page under **What it can do**. After you change the instructions, or
for a bot made before this existed, choose **Introduce again** there. A chat you turn into a bot
keeps its history and gets no welcome.

## One permanent chat

Each bot has exactly one conversation. Click the bot's row under **Bots** to open it. The chat is
listed there instead of under **Threads**, and search still finds it. Restarting the app or
changing the bot's model keeps the same conversation and its history. There is no "new chat" for a
bot: keep talking in the same one.

The agent's working memory of the conversation stays bounded, but the full history is kept. The
bot can search its older messages when it needs them.

In a regular thread or a bot's private chat, pick a bot from the `@` menu
anywhere in the message, or start the message with `@` and its name, such as
`@Release helper prepare version 2.1` or `@Nova, now check the build`. An `@Name` later in the
text is ordinary text, so "see the comment from @Nova" stays in the open chat. Before you send, the
composer shows which bot the message goes to. A message goes to one bot: address two and it is not
sent. The bot reads the latest messages of that chat and replies right there, while its
own chat keeps the conversation too. Your message and the reply do not start a turn in the chat
you wrote in; its agent sees the reply the next time you write to it. A busy bot answers once its
current turn ends. When the bot needs an approval or an answer first, the chat shows a link to
the bot's chat, where you give it.

On a phone, the message bar starts at one line. An automatic suggestion stays on one line until
you accept it with Space. Longer drafts grow as you type or paste, up to four lines, then scroll.
Sending or clearing your draft brings the bar back to one line. On a computer, turn on
**Settings → Chat → Full composer in bot chats** to see the model controls.

## Work together

Find **Groups** above **Bots** in Chats on Android or in the sidebar on your computer. Each
group opens straight into a chat. Connect to the computer that hosts your bots. Group chats need
an updated server.

1. Tap **+** beside **Groups**. Choose **New group** if you see the group directory.
2. Name the group, pick members from the same project and choose a **Chief bot**.
3. Give the group a short **Title** and put the goal and any constraints in **Instructions**.
   For instance, “Prepare the Android release. Check small phones and wait for me before publishing.”
4. Open the group and write normally. Try “Bro, ask Puku to check the settings screen, then assign
   the fixes and tell me what still needs my decision.”

Your messages, files, work details and replies stay in the group. Members answer in their own
chat bubbles. Type `@` anywhere in a question to choose a member. Try “Does this fit on a small
phone, @Bea?” or use `@everyone` to ask the whole group. Puku sends the question to the members
you picked as slots open. You can leave the chat while they work. A late reply can bring the
Chief bot back to summarize the answers if you haven’t moved on to another request. Stopping
the turn also cancels questions still in the queue.

The Chief bot can ask for advice or assign a task. Each member answers in a session dedicated to this
group. Members see recent group messages, peer replies and shared facts. Their personal chats and
private bot memories stay separate.

To share a fact with the group, tell the Chief bot “Remember for the group: We test on a small
Android phone.” The Chief bot can save a line from your message. Everyone in the group can read it.
Keep passwords and other secrets out of group messages and shared notes.

A member answering a question can consult another member. The group sees the question and reply.
A member can’t send a question back up the chain. A single request can start up to eight such
questions. Ask a bot directly in its own chat to work with any other active bot in the same project.
Each bot keeps its own permissions and provider. Provider usage can cost money.

### Group info

Tap the group's name or open **Info** from its menu on Android. On a computer, select the group
name in the chat header. Edit the goal, members, Chief bot, shared memories and project folders there.
Folder paths are relative to the project and grant no additional access. On Android, open
**Routines** to send scheduled prompts to the group.

**Bots at once** limits concurrent questions and assigned work. The default is two. **Wait for me**
leaves an unanswered question for you to handle, even when a provider reaches its usage limit.
You can instead choose up to three retries followed by an available backup model or an answer
from the Chief bot. Retries apply only to questions. An assigned task runs separately, and its status
and result return to the group.

**New conversation** starts fresh and keeps the previous messages in **Earlier conversations**.
**Compact context** asks the provider to shorten the context. **Delete history** removes the
current conversation after confirmation. The group setup, routines, shared memories and the bots'
personal chats stay. **Delete group** closes the group and pauses its routines. The bots keep their
own chats.

## Change a bot

Hover the bot's row and click its settings button to open its page. There you change:

- **Name** and **Appearance**: shape, color and accessories.
- **Instructions**: what the bot does and how.
- **Model**: the agent and model it uses.
- **Permissions**: for the bot's chat and its background tasks.
- **Project**: where the bot works. Its chat moves with it, and its memory stays the same.

Changes save automatically and apply from the bot's next turn. Its access to files follows the
permissions you choose here. A change of project or provider
waits until the bot is idle. A bot works in one project; to tell it about others, write it in its
instructions. If its chat's folder goes missing and you choose **Continue without project**, the
bot moves to **No project** with its chat.

### When an account runs out

When a bot's account reaches its usage limit in the middle of a message, the bot moves to another
account and finishes the message there. It takes another signed-in account with the same model
first, then **Claude Opus 5.6**. The chat says which one it uses now, and the bot stays there until
you change its **Model**. If no other account can take over, the chat shows the limit as usual.

To keep bots off an account, turn that account off in **Settings → Providers**. This covers a bot's
own chat, not its background tasks, and only usage limits, not other errors.

## Apps and MCP

Under **Apps & MCP** on the bot's page, a bot can get its own accounts in other apps and its own
MCP servers, separate from the workspace servers in **Settings → Tools**. Add Slack, Discord,
Telegram, GitHub, Linear, Jira, Notion or Google accounts, or call an HTTP API or MCP server
through operations you declare. Incoming events such as Slack mentions can land in the bot's
private chat or post automatic replies to the bound channel.

Each bot has an access policy: **Inherit** keeps the workspace MCP servers and provider's own
servers it would normally get, **Dedicated only** hides them so the bot uses only its own
connections, and **Dedicated + selected workspace servers** links individual workspace servers
pinned to the configuration you approved. You choose where each connection may be used and
whether writes are denied, ask for approval, or are allowed.

See [Bot connections](./bot-connections.md) for setup steps, policies and isolation details.

## Memory

Memory is a list of facts that belongs to the bot. It stays the same when you change the bot's
model or project.

- **The bot saves facts by itself** during its turns, when it learns something useful that will
  last. Each saved fact shows as a **Saved** card in the chat.
- **Tell the bot what to remember** by starting your message with **Remember:** followed by the
  fact. Include the colon. Only messages you send yourself can save a fact this way. Scheduled
  prompts and messages from agents skip this step. Keep each fact within 2,000 characters and
  leave out credentials. If Puku refuses the note, shorten it or remove sensitive details and
  try again.
- **Puku reviews the chat in the background** and saves facts the bot missed, after 20 of
  your messages, or once the chat has been quiet for about 15 minutes, even after a single
  message. It can correct or remove only facts the bot saved, never yours.
  Each review is a small extra request on the bot's provider, currently for Claude, Codex and
  Antigravity bots. It is on for new bots and off for older ones. Change it with **Review chats for
  things to remember** on the bot's page.

To see and edit memory, open the bot's page and scroll to **Memory**. Click a fact to edit it
(Enter saves, Escape cancels), or delete it. The bot can forget facts it saved itself, but it can't
change or forget a fact you saved or edited.

A bot keeps up to 200 active facts. Each fresh snapshot includes essential facts that fit in
about 12,000 characters, yours first, then the newest. The bot can search for details outside
that snapshot. Choose per fact whether it is **Always included** or **Found when
needed**. When space runs out, the least recently used **Found when needed** fact saved by the bot
is archived, and its chat says so. Restore it under **Archived facts**. If no fact can be archived,
remove one before saving more.

### Agents with their own memory

Some agents keep a memory of their own, such as one you connect as a Local ACP command. Then
Puku's memory would be a second one that drifts apart from it. In the bot's **Memory**
section, set **Who keeps memory** to **Managed by the agent**. From the bot's next message,
Puku stops saving and sending facts, a **Remember:** message reaches the agent as normal
text, and the agent gets no memory tools. Facts saved before stay on the page, where you can still
delete them, and the bot gets them again if you switch back to **Puku memory**.

## Background work

Ask the bot for something bigger and it works on it in the background, so its chat stays free:

- It can give the job to itself as a background task, which runs as a separate run.
- It can hand the job to one of your [workers](./workers.md). If none fits, it creates one without
  asking, with **Full access** unless you ask for another mode.

The work shows in **Tasks** like any other task. Progress and results come back to the bot's chat,
and the bot replies when the work finishes. See
[Wake chat when tasks complete](./getting-started.md#a-worker-picks-it-up) to change that.

Background tasks can read untrusted pages and files, so they can't save memory. What a task found
comes back in its result, and the bot decides in its own chat what to remember.

## Routines

A bot can work on a schedule in its own chat, such as a summary every Monday morning. On your
computer, add one under **Routines** on the bot's page. Routines are
[scheduled prompts](./project-settings.md#scheduled-prompts-and-webhooks) and show there too.

Archiving or removing a bot pauses the schedules and webhooks in its chat. Messages already
in the chat queue stay there. Restoring the bot leaves its routines paused. Resume them
individually when you want them to run again.

## Bot status

A bot's row shows the same statuses as a thread row, and also counts its background work:
**Waiting** while its task runs, **Awaiting Input** when the task is blocked, and **Failed** when it
fails, until you open the bot's chat. It shows **Pending Approval** or **Awaiting Input** while any
task started from its chat waits for you. Hover the bot's name to see why.

## Archive a bot

Archive a bot from its right-click menu or the bottom of its page. It leaves **Bots** and `@` and
starts no new work, so its open tasks wait until you **Unarchive** it in **Settings → Archive**. You
can still write in its chat, and it answers.

## Remove a bot

Click **Remove bot** at the bottom of the bot's page. This deletes its memory. Its chat goes back
to **Threads** as an ordinary chat.
