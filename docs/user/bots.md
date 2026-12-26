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

To ask a bot from any other chat, including another bot's chat, pick it from the `@` menu
anywhere in the message, or start the message with `@` and its name, such as
`@Release helper prepare version 2.1` or `@Nova, now check the build`. An `@Name` later in the
text is ordinary text, so "see the comment from @Nova" stays in the open chat. Before you send, the
composer shows which bot the message goes to. A message goes to one bot: address two and it is not
sent. The bot reads the latest messages of that chat and replies right there, while its
own chat keeps the conversation too. Your message and the reply do not start a turn in the chat
you wrote in; its agent sees the reply the next time you write to it. A busy bot answers once its
current turn ends. When the bot needs an approval or an answer first, the chat shows a link to
the bot's chat, where you give it.

A bot's chat uses a compact one-line composer. To get the full composer with its model controls,
turn on **Settings → Chat → Full composer in bot chats**.

## Work together

Open **Bot groups** under **Bots** on your computer, or **Chats → Bots → Bot groups & messages**
on Android. Connect to the computer that hosts your bots. Both clients need the updated server.

1. Choose **New group**, name it and select active bots from the same project.
2. Pick a member as **President Bot** and save. You can edit the group to change or remove the
   president later. Deleting the group leaves its bots and their chats intact.
3. Choose **Work together** and give the president a brief. For example, “Ask the tester for a
   release checklist and the reviewer for risks. Combine both answers into a go/no-go decision.”
4. Open the group to follow one shared conversation: your briefs, what the bots ask each other and
   their answers. Write there to give the president another brief. When a member needs an approval
   or an answer, the conversation links to that bot's chat.

Use **Bot-to-bot message** to choose a sender and a recipient yourself. The question goes to the
recipient's permanent chat and the answer returns to the sender. A group limits the choices to
its members. The president gets no extra permissions. A coordinating turn can send up to eight
messages. Bots use `bot_message` from their own chat to reach other bots. A bot's forks,
delegated agents and background workers can't send directly to another bot's chat. This also
applies when a bot edits a task you created, including active runs and later retries.

While a bot answers another bot, its Up.computer tools can only read. The provider runs that
turn in read-only mode where supported, or in **Supervised** mode so you can review changes.
If the provider can't enforce either restriction, the reply stops and you can switch providers.
The next ordinary message uses the bot's usual permissions. An archived member keeps its place
in the group but gets no messages. Each bot uses its own provider and can incur usage charges.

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

## Memory

Memory is a list of facts that belongs to the bot. It stays the same when you change the bot's
model or project.

- **The bot saves facts by itself** during its turns, when it learns something useful that will
  last. Each saved fact shows as a **Saved** card in the chat.
- **You can tell it what to remember**: start a message with **Remember:** followed by the fact.
  The colon is required. Only your own messages save this way, not messages agents post into the
  chat.

- **Up.computer reviews the chat in the background** and saves facts the bot missed, after 20 of
  your messages, or after a quiet period with at least three. It can correct or remove only facts
  the bot saved, never yours.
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
Up.computer's memory would be a second one that drifts apart from it. In the bot's **Memory**
section, set **Who keeps memory** to **Managed by the agent**. From the bot's next message,
Up.computer stops saving and sending facts, a **Remember:** message reaches the agent as normal
text, and the agent gets no memory tools. Facts saved before stay on the page, where you can still
delete them, and the bot gets them again if you switch back to **Up.computer memory**.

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
