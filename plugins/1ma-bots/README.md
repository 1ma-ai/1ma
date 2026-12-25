# 1ma Bots

Every bot in 1ma has a name, a role, a face, instructions, memory, areas of work and
its own tasks. What each change depends on: [docs/writes.md](docs/writes.md).

In the interface and in instructions, one agent conversation is called a task, and a
named specialist is called a bot.

## Structure

- `server.ts` — the connection to 1ma: tables in the plugin database, RPC
  `bots.v1.*` and `bots.v2.*`, agent setup in the bot's chats, tools, the send
  hook, chat events, the schedule that marks "done" automatically, reconciliation of
  missed events, history retention, CLI `1ma bot list`, `find`, `start`, `whoami`,
  `call`, `create`, `update`, `assign` and `sections`.
- `src/new-chat.ts` — what a new conversation of a bot opens with: the bot's
  settings on top of the previous conversation.
- `src/store.ts` — bots, bot chats, the action journal, chat start tokens.
  Every row has an owner (`owner_id`), and every query filters by it; without
  sign-in there is one owner per installation.
- `src/letters.ts` — letters between bots: the "who may be written to" check,
  the letter chain and its limit, the hourly limit; all in one transaction.
- `src/memory.ts` — memory edits by facts and as a whole by hash.
- `src/contract.ts` — the RPC contract shared by the server and the interface, with
  tags for targeted updates. `contract.ts`, `limits.ts`, `avatar.ts` and
  `branch.ts` are copied byte for byte into `1ma-sidebar/1ma/bots/`; a test
  checks this.
- `app.tsx`, `src/ui/` — the "Bots" page and the "Bot" line in the chat card.
- `components/ui`, `lib`, `hooks` — bb registry components (`REGISTRY.md`).
- `strings.ts` — all texts for people and agents in one place.

In the conversation menu, "Move to top" raises the conversation in the bot's list,
and raises a subchat to the first place under its parent; the first one in its group
does not have this item. "Mark as done" moves a conversation with its whole branch
to "Done". "Mark as not done" returns it and the conversations above it to the open
ones. A branch cannot be marked while someone in it waits for the user, has failed
or has a failed queue; a question, an error or a new turn in a subchat returns the
conversations above it. A turn started by bb's own notification about a new or a
departed subchat does not remove the mark (`lastInputAfter` in `server.ts`).
Automatic marking waits until the whole branch is quiet. The bot stores the order,
and it survives a panel reload.

A conversation's branch is the conversation and the conversations it stands under in
the bot's tree (`src/branch.ts`; in the panel the same is done by `bot-threads.ts`
of the `1ma-sidebar` plugin). A conversation of another bot, and a conversation that
the panel does not show (archived, deleted, hidden), are not part of the branch:
what is under them stands at the top level.

Only the server decides which conversation is the main one (`mainThread` in
`server.ts`): the first open one at the top level of the tree. Open means that it
is not marked "done", or that someone in its branch is working, waits for the user
or has failed. A click on the bot opens it (`bots.v2.main`), letters arrive in it,
automatic marking does not touch it, and a new conversation is placed right after
it. When everything is "done", a letter returns the first top-level conversation,
and a click opens a new conversation.

"Done", automatic marking and the choice of the main conversation do not rely on a
stale read. A decision records the names of everything it read (the conversation,
the conversation's subchats, the bot's membership and order). The storage and bb
events record the names of everything that changed; the bb events are named in one
list in `server.ts` next to the decisions: the conversation's place in the tree, its
state, a question, the queue and reading by the user. Right before the action the
two are compared: if something that was read has changed, the decision reads again,
at most five times; other changes do not disturb it. bb does not report visibility,
pinning or a queue failure; a failed queue shows the branch as open without
removing the mark.

Every modifying method receives from the panel what the action depends on, as the
user saw it (`src/ui/seen.ts`), and checks it in the same synchronous part where it
writes; a mismatch is a refusal without a write. The binding of a conversation to a
bot has its own number (`assignment`): leaving and returning to the same bot is a
new binding. The table of methods and refusals is in [docs/writes.md](docs/writes.md); a
modifying method without a row in it does not pass the test. The `bots.v1` methods
with the old input (`assign`, `setCompleted`) are kept for the released panel and
check the binding as of the time of the request.

To start a task with a bot, choose the bot with `@` on the **New task** screen.
The **+** button in the panel and **New task** on the bot page also select the
bot's project and add the first message to an empty draft. The model, permissions
and workspace are chosen on the usual task creation screen.

For a start from an automation, the server combines the bot's settings with the
fields of its previous task. Permissions are inherited for the same provider, the
machine for the same project. The result is available in `bots.v2.get` as
`start`. `bots.v2.launch` and `1ma bot start <bot> [--message text]` start a
conversation without a person (automations, another plugin): they open the folder
or branch on the main machine if the project folder is there, otherwise on the
machine of the default folder, and they do not change "last time". From a bot's
conversation the command refuses.

"Move to top" is `bots.v2.moveToTop`: the server finds the first place under the
conversation's parent itself, so another reorder in another window does not
interfere with it.

Moving rows is one operation, `bots.v2.moveThreads`: at the edge of a row
(`before`, `after`) it changes the order and, if the panel showed that level, the
parents in bb; in the middle (`inside`) it changes only the parent; section and
pinning stay. Moves of one bot run one at a time. When the rows are no longer the
ones the panel showed, the move refuses before the first write; for a conversation
with a parent outside the bot's list it changes only the order. On a failure in
the middle it rereads the affected rows, returns only a parent that it wrote
itself, reads once more and names the conversations whose parent or section is not
the previous one. There is
no journal for the case of a server stop: even then every row stands under one
parent, the order is intact, and a repeated move completes it.

## Schedules

A schedule (routine) is a task that a bot starts itself at a set time with the
New tasks settings of its page: project, model and permission mode. An agent
creates and changes schedules with the `routine_*` tools; it can turn one on, run
it now or delete it only in the user's turn and after the user's "yes" on a card,
otherwise the schedule stays a disabled proposal. The **Routines** tab next to the
bot list shows all schedules with search, filters and sorting as in Automations:
what each one does now (waits for the user, queued, paused and why, proposed) or
when the next run is; a switch, a menu (Run now, Pause, Delete) and the schedule
page with the task text and the runs with links to their tasks. The user acts there
directly, so there is no card; turning on refuses until project, model and
permission mode are chosen in the bot's New tasks, and says what to choose. The
page methods (`bots.v2.routines`, `bots.v2.routine`, `bots.v2.setRoutineEnabled`,
`bots.v2.runRoutine`, `bots.v2.removeRoutine`) are described in the shared
contract; the modifying ones refuse other plugins and reread the schedule on the
server.

In the terminal: `1ma bot routines [<bot>]` (at most 200 rows) and
`1ma bot routine run|pause|resume|delete <id>`. Without `BB_THREAD_ID` this is the
user in their own terminal; from a task the tool rules apply, cards included. The
task that a command names is the caller's claim while 1ma has no sign-in.

### Reminders and schedules from a chat

A reminder or a task can be requested directly in Telegram or Slack
(`src/chat/schedules.ts`, table `chat_schedules`): the agent calls the same
`routine_create`. The user's own request turns on at once, and a "Task is on" card
with a "Stop" button arrives in the conversation. A request from another person, as
well as a message from the user that brought other people's words into the task
(the start of a Slack thread, a quote), waits for the user in their private chat
with "Turn on" and "Decline" buttons. The buttons work only for the user, only on
the card that the plugin sent, and only while the schedule has not changed. A turn
written by several people leaves an ordinary disabled proposal in 1ma.

The result arrives in the same conversation (in Slack, in the same thread) under
the task name, once; a failure arrives as one line. A `[quiet]` answer is not
published. If the app refused, sending is retried for an hour after the run; if a
part was sent or there is no answer, there is no retry. The conversation's task
learns about the result from the next message. When a person is removed or the bot
is disconnected, their schedules are turned off and their requests are deleted. In
a chat the bot sees and pauses only the schedules of that conversation; in the
user's private chat it sees all its own. Slack reports a person's time zone itself;
in Telegram the server's zone applies if the person has not named another. A bot
from a company package works as before, through `bot_propose_task`.

## Company bot package

`1ma bot package import --input '{"package":"team-assistant"}'` creates a team
assistant. It answers the team, keeps shared notes through `bot_read` and
`bot_memory_update`, and sends a finished file to the chat the request came from
(`bot_send_file`); the file of a scheduled task arrives in the same place as its
result. Version 3 has no ready-made schedules. The assistant can propose sending an
email or a request after the matching channel is connected. The package time zone
is `Europe/Berlin`. The same JSON can carry `newChat` (project, execution and
permission mode) for the first run. The settings belong to the installation and do
not change when the package is updated.

`1ma bot package export <botId>` returns the original definition of the installed
package. To release your own version, change it, increase the integer `version`
and pass the object in the `package` field through `--input-stdin`. The sample of
format 1 is `team` in `src/packages.ts`. Required are the identifier `id`, version,
name, role, goal, instructions, initial memory, confirmation rules, allowed tools
and schedules with permanent keys. The size is up to 32 000 bytes.
A package contains only texts prepared for publication. Do not put keys or personal
data in them. Live memory, company edits, chats, people, decisions, run settings
and connections are not read into the export. Format 1 supports periodic schedules
without webhooks. New ones are disabled.
An update matches by key and compares every field with the previous delivery.
A local edit stays; with a simultaneous edit the field goes to `conflicts`.
A schedule removed from the delivery and not edited is turned off, and its history
is kept. Repeating the same delivery is safe. A package with an error is rejected
as a whole.

`toolGrants` limits the tools of this plugin when they are issued and called.
The runtime environment enforces limits on the operations of the model itself and
of other plugins. External actions need a tool permission, the
`requester-or-responsible` rule and a connection of the matching channel.
The author of the request or the responsible person confirms every send. For a
scheduled task only the responsible person has this right.

RPC `bots.v2.importPackage` and `bots.v2.exportPackage` accept the same JSON and
`{botId}` respectively. From a task, `bot_package` is used with the same fields
and `action` equal to `import` or `export`. Management from a task is available only
in a turn that the operator started in 1ma outside a bot and a schedule.

### Connecting a company to Telegram

The operator runs the `1ma bot telegram` commands in the server terminal outside a
task. The `1ma secret request` form itself is opened from a 1ma task on this server.

1. `1ma bot telegram prepare <botId>` returns the `file` path and a `ticket`.
2. From the operator's task, call
   `1ma secret request TELEGRAM_BOT_TOKEN TELEGRAM_OWNER_PHONE --write-env <file>`.
   Enter the token and the international phone number of the responsible person only
   in the form that opens.
3. `1ma bot telegram provision <botId> <ticket>` takes the file, deletes it
   before contacting Telegram, checks the token, turns on polling and returns
   `username` and `pairCode`. The command does not replace an already connected bot.
   Project, model and permission mode are set in advance for the connection.
4. The responsible person sends the code to the bot's private chat and presses the
   button that sends their number. The sender, the contact's owner and the number
   are checked. Someone else's contact and someone else's number leave the code
   valid. After the check the database keeps the Telegram identifier, and the
   verification value of the number is deleted.
   After a restart or after an hour passes, a new code is issued by
   `1ma bot telegram code <botId>`.

To change the responsible person, the operator gets a new ticket through
`bots.v2.telegramPrepare` and fills in only `TELEGRAM_OWNER_PHONE`. The call
`bots.v2.telegramReenroll({botId, ticket})` revokes the old confirmations and code,
returns a new code and keeps the employees, groups, message history and polling
position. The operator pauses the intake of messages and new schedule runs through
`bots.v2.setIntake({paused: true})`. Active turns finish. The pause survives a
restart. The value `false` resumes polling from the saved position and leaves the
separate schedule pause setting in force. The usual age limits still apply to
queued messages.
For Slack bots the pause closes the connection, and `false` opens it again.
Telegram keeps messages until polling resumes, while Slack repeats delivery only at
once, after a minute and after five more: the bot may not receive what was written
during a longer pause, and a button press is not repeated at all.

The same connection operations are available to the operator through
`bots.v2.telegramPrepare({botId})`, `bots.v2.telegramProvision({botId, ticket})`,
`bots.v2.telegramCode({botId})`.
The operator's service request `bots.v2.telegramHealth({})` returns only `botId`,
the polling state and the seconds since the last successful `getUpdates`
(before the first answer, since polling started).
The number and the token are not passed as arguments. The responsible person manages
employees and confirmations in Telegram. A turn from Telegram does not give 1ma
operator rights. The template turns on `allGroupMembers` for this bot. In groups
where the responsible person added it, all members can address it and see the
answers. This does not open the private chat. Without this field, or with the value
`false`, the previous list of admitted people applies in a group.

On a request in Telegram the bot proposes a task through `bot_propose_task`.
The `name`, `cron` and `instructions` fields set the name, the schedule in the
company time zone and the task text. A repeated proposal with the same name in the
same chat changes the task only after confirmation. To stop it, the bot passes
`stop` in the last two fields. Only the responsible person, in the private chat, can
turn a task on, confirm a change or stop it. The result arrives in the chat where
the task was requested.

If a scheduled task ended with an error, was stopped by a timeout or was skipped
after downtime, a bot from a package writes at once to the current responsible
person in their private Telegram chat. The message holds only the task name, the run
time, the reason and the time of the next run if one is scheduled. The time uses the
package `timezone`; without it, the common time zone of its schedules.
If there is no single zone, UTC is used.

The bot sends the message once, when it writes the final result. While a retry of
the start or of the execution is possible, there is no message. If the server stops
after the result is written, or Telegram does not answer, the message may not
arrive. On restart the bot does not send it again.

## Integrations

A bot connects other systems itself by the `bot-integrations` skill
(`skills/bot-integrations/SKILL.md`): first a ready connection (the user's MCP
connectors), otherwise an API with a key, a small script in
`integrations/<system>/`, a check on one record, an event or a schedule and a card
for the user.

Keys (`src/integration-keys.ts`) travel without the agent's involvement:
`bot_key_prepare({ names })` checks the names (`KEY_` and capital letters, up to
128 characters) and the task's project (it must match the project of the bot's New
tasks) and returns a fresh one-time path in the task storage;
`1ma secret request … --write-env <path>` shows the user the protected bb form;
`bot_key_store()` takes exactly this file, requires exactly the named keys in it,
stores them as encrypted project variables
(`projects.setMachineEnvironmentVariable`, a note with the bot name) and deletes the
file whatever the outcome. `bot_keys()` returns names and notes, `bot_key_remove`
deletes a key. Preparing, storing and deleting happen only in the user's turn, like
turning schedules on. Technically the agent can read a variable of its own task:
hiding keys from the agent (a relay) is separate later work.

### Telegram

A bot can have its own Telegram bot (`src/telegram/`). `bot_telegram_connect`
prepares a form with the purpose `telegram` (table `key_handoffs`, column
`purpose`: the key form and the bot form do not take each other's files),
`1ma secret request TELEGRAM_BOT_TOKEN --write-env <path>` shows the form to the
user, `bot_telegram_finish` checks the token with `getMe`, removes the webhook and
drops its queue, and stores the token only in the plugin database: it does not get
into variables or tasks. The first person to send the bot the code `pair NNNNNN`
(one hour, five errors lock it; code from Orca) becomes the user of the bot.

The plugin reads Telegram by long polling (`getUpdates`, the `telegram` service);
the queue offset and the already processed updates are stored in the database. A
message from the user in the private chat goes to the conversation's task
(`telegram_conversations`) while that task is open and belongs to the same bot,
otherwise it opens a new one. The answer goes to Telegram only for a turn that
consists entirely of messages of this conversation: the plugin stores the sha256 of
every forwarded text (`telegram_inputs`, with the message number in the header) and
on `thread.idle` reads the turn events (`src/telegram/turns.ts`); anything else (a
message from 1ma, a letter, a note) keeps the answer in 1ma. Formatting and long
answers as a file are Orca code (`src/telegram/orca/`, `UPSTREAM.md`). Turns from
Telegram do not count as the user's turns: the connection and the keys are changed
only from 1ma, and schedules are turned on by the rules of the section "Reminders
and schedules from a chat". Approvals and questions arrive as buttons
(`telegram_prompts`): an approval goes only to the user.

The user adds the people who may write to the bot: `/add` opens the Telegram
contact picker (`request_users`, answer `users_shared`), `/people` shows the list
with a "Remove" button (`telegram_people`; removal unlinks the person's
conversation at once). These two commands are visible only in the menu of the user's
chat (`BotCommandScopeChat`). A person's message goes to a task with the header
"they are not the owner" and is fenced as other people's text, at most 30 per hour;
their questions come to them as buttons, while approvals and referrals to 1ma go to
the user with the line "From the conversation with …". A stranger in a private chat
gets, once an hour, a line with a "Request access" button
(`telegram_access_requests`): a press from their own chat sends the user a request
with a name link to that account and "Allow"/"Decline" buttons, at most 10 per
hour. The button of the note is tied to the bot, user and connection triple; the
request is confirmed to the person only when Telegram has accepted the message to
the user; it stays open 7 days, and a refusal holds for 7 days from the decision.
`/add` and removing a person cancel that person's request. Their messages do not
get into a task.

Only the user adds the bot to a group (`my_chat_member` from them creates a row in
`telegram_groups` and a greeting in their language); the bot leaves at once a group
where someone else added it, and a channel; in a group without such a row it leaves
as soon as someone addresses it. The privacy setting in BotFather is not touched:
the bot sees only messages addressed to it. It listens to the user and the people
they added when it is mentioned or someone replies to its message; to others it
stays silent. A forum topic is one conversation; in an ordinary group a
conversation is a reply chain: the numbers of group messages and bot answers are
stored with the conversation key (`telegram_messages`, 30 days), so a reply finds
its task also after a restart. The task's answer, its questions and the failure
message go to the group as a reply to the last message of the conversation
(`reply_to`); approvals and referrals to 1ma go only to the user's private chat
with the line "From the group …". The user or an added person can press the
question buttons in a group. When the bot is removed from a group, its rows are
deleted and the buttons of open questions are removed; a group that became a
supergroup keeps its admission.

### Slack

A bot can have its own Slack app (`src/slack/`). `bot_slack_connect` prepares a
form with the purpose `slack` for the app configuration token (`xoxe-`), if 1ma does
not yet store one for the workspace. `bot_slack_finish` rotates it with
`tooling.tokens.rotate` (the new pair is saved before the app is created,
`slack_workspaces`), creates the app with `apps.manifest.create` with Socket Mode
and an app token and returns an installation link with a one-time `state` valid for
30 minutes (stored as a hash). Before creating, the server checks that the gateway
`hooks.1ma.ai/s/<slk_…>` reaches it. After Allow, Slack sends the browser through
the gateway to `GET /api/v1/plugins/1ma-bots/http/slack`: the code exchange, a check
that the same person in the same workspace gave the permission (otherwise
`auth.revoke`), and that they are neither a guest nor a bot; that person becomes the
user of the bot, gets a greeting in their language, and the `slack` service opens
Socket Mode. A delivery is saved (`slack_events`) before Slack is acknowledged and
processed in order; the user's direct message goes to the conversation's task
(`slack_conversations`), the turn's answer returns as a markdown block (more than
three parts: as a file), 👀 → ✅.
One message is passed once: the channel and `ts` are part of the input hash
(`slack_inputs`). An approval or a question that a task started from Slack is
waiting for goes to the conversation as buttons (the approval words are the same as
in Telegram, `src/chat/prompts.ts` is the shared model) or as a request to answer
in 1ma with the task name.
A press arrives as a `block_actions` envelope over the same Socket Mode, is saved
before acknowledgement and answers once: only the user can press, the button id is
random and lives in `slack_prompts`, the message is changed with `chat.update`, and
a press on a closed request gets the ephemeral "This request is no longer open."
The user adds people from 1ma with the `bot_slack_people` tool (search through
`users.list` up to five pages, list, adding after a warning about the bot's access,
removal) or from Slack: a stranger gets, once an hour, a note with a "Request
access" button, and the request (`slack_access_requests`, one week) goes to the
user's direct messages with "Allow" and "Decline", at most 10 per hour.
A person's message goes to the task of their conversation with their name and in a
fence (`fenceQuotedText`), at most 30 per hour; they answer their own question
themselves, while approvals and requests to answer in 1ma from their conversation
go to the user with the mark "From the conversation with …". Removal
(`slack_people`) ends their conversation and closes their questions.
In a channel, a mention of the bot (`app_mention` or `<@bot>` in
`message.channels` / `message.groups`) by the user or by a person with access
starts a thread conversation: the key is `…:thread:<ts of the root>`, and the row stores
`thread_ts` and the language of the last writer. After that, replies in this thread
reach the task without a mention until the task calls `bot_slack_leave_thread`
(`slack_muted_threads`); a new mention brings the bot back. A message without a
mention gets the added note `notMentioned`: if people are talking to each other,
the bot answers only `[quiet]` (`src/chat/quiet.ts`), and nothing is posted to the
thread. Silence on a mention or in a direct message counts as a failure, and the
chat is told about it. One message is passed once, whichever of the two events it
came with (hash of the channel and `ts`). A task started in the middle of a thread
gets the previous messages (`conversations.replies`, Orca's marks and limits: 20
messages of 8 000 characters, all fenced), and a bare mention gets Orca's note about
what to do. The answer, the failure message and the questions go to the thread;
approvals and requests to answer in 1ma go to the user's direct messages. A stranger
who mentioned the bot gets the note with "Request access" as an ephemeral message,
and the answer to the request arrives in their direct messages
(`conversations.open`). Channel events older than 30 minutes and group direct
messages (mpim) are not taken.
The files of a message (`files[]`) are taken at once, as in Telegram: `files.info`,
then `url_private_download` with the bot token only from
`https://files.slack.com`; redirects are followed manually and every step must stay
on a Slack host, otherwise the token is not sent. An HTML answer (a sign-in page)
and a size that does not match `files.info` are failures; files over 30 MB are not
downloaded. Then follows the Telegram path (`src/chat/attach.ts`): upload to the
task's project, attachments after the text, a line about each file in the task
message; the sender learns once about a file that was not accepted (in a direct
message by a message, in a channel by an ephemeral one in the thread). Voice clips
are not transcribed: they arrive as a file.

## Growth and data

- `bots.v1` answers the way the released panel reads it. The new panel's bot list
  (`bots.v2.list`) carries no conversations. `bots.v2.forThreads` answers whose a
  conversation is, for 200 keys at once; `bots.v2.threads` returns a bot's
  conversations in pages (the cursor carries the version of the bot's order; after a
  reorder the page asks to read from the start); `bots.v2.mains` returns the main
  conversations of many bots. A write reports only the tags of what it changed
  (`experimental_invalidate`); an event of a conversation without a bot reports
  nothing. `scale.test.ts` holds this with 1000 bots and 50 000 conversations.
- Instructions include the first 20 bots that may be written to, and the number of
  the others; the `bot_find` tool finds them.
- A conversation's place is a fractional number between its neighbours; a bot's
  tasks are renumbered only when the numbers between neighbours run out.
- Deleting a bot removes its delivered letters, exchanges and journal in one
  transaction; a letter still waiting in the bb queue and the use of the hourly
  limit remain. The use is stored by sender, without the recipient, until the hour
  ends.
- The retention period is the `retentionDays` setting in whole days; the default is
  0, and nothing is deleted. An enabled period deletes, once an hour, the journal
  and the records of delivered letters older than it, in batches and for no longer
  than 10 seconds per pass. It does not touch a letter in the bb queue or the limit
  counters; letter texts are in bb conversations and stay.
- A bot's conversation goes to the archive through the `bot_archive_task` tool (the
  bot itself decides that the work is finished) or by the user's hand. Once an hour,
  a bot's conversation that has been in the archive for 30 days since the last
  change is deleted permanently with everything under it, if nothing under it was
  taken back from the archive; before that, `bot_restore_task` or "Archived tasks"
  in the settings returns it.
- `1ma bot list` prints all bots in the previous form; `1ma bot find [text]`
  searches by name, role and area of work and shows at most 200.
- A chat that was already working, when it is bound to a bot, moved to another one
  or unbound, gets a message from the plugin (`queue-if-active`): who it is now,
  with the full bot setup (a session without a terminal gets it too). This message
  does not count as a message from the user and does not open a new exchange between
  bots. A provider session takes instructions and tools only when it is created, so
  `1ma bot whoami` prints the bot setup for the chat from `BB_THREAD_ID`, and
  `1ma bot call <tool> [--input json]` runs any `bot_*` tool on behalf of that chat.
  So the binding works in place, with all subchats, for any provider. All chats get
  the `1ma-bots` skill.
- `create`, `update`, `assign` and `sections --add` in the CLI do the same as the
  bots page (name, role, areas, instructions, section, chat binding), through the
  same functions and with a journal record on behalf of the chat. The skill says to
  use them only at the user's request. From a bot's chat (and its subchats) they
  are forbidden: a bot changes only itself through `bot_update_identity`, otherwise
  it could write instructions to other bots and so get around who it may write to.
- Reconciliation finds an event missed while the plugin was off: at start and once
  an hour. It forgets deleted conversations (only if bb answered `thread_not_found`
  or marked the deletion), returns from "Done" the conversations with a question, a
  failure or a new turn, shows hidden bots that got work, and binds continuations.
  A rename does not count as work.

A hidden bot returns to the panel when its conversation starts working, a question
for the user appears or a letter from another bot is delivered. The server removes
the "hidden" mark also when the panel is closed. A letter still waiting in the queue
brings the bot back after delivery. If the conversation was given to another bot in
the meantime, delivery brings back its new owner.

## Seam for other plugins

`bots.v1.forThread({ threadId }) → { botId, capabilities } | null`. The
application creates a task from the bot page or from the panel. When the first
message is sent, the plugin reads the selected mention and binds the task before the
agent is set up. Plain text with a bot name creates no binding. For a task created
through `1ma bot start`, the source remains the plugin
(`originPluginId: "1ma-bots"`). The start token in the metadata is checked against
the `pending_starts` table.

A continuation and a fork that name the source conversation stay with its bot from
the first message. The plugin saves the binding when a visible conversation is
created or before its first message. If a bot was assigned to the source
conversation while the continuation was waiting to be sent, the continuation gets
the bot on the next send attempt. If the bots database fails, sending the message
continues.
A manual "No bot" choice is kept also when the first message is sent later.
A new conversation is placed before the source one, and the source one stays open in
the row below; if the source is a subchat, the new one is placed before its whole
branch. In the conversation card, "View bot instructions" opens the text of the
instructions with the bot's memory and the list of bots available to it. "No bot"
returns the conversation to the project.

## Checks

```sh
npx tsc --noEmit
npx vitest run --maxWorkers=2
```

### Outward actions in Telegram

The `team-assistant` package already sets the company time zone (`timezone`), the
rule `approvalRules.outward` with the value `requester-or-responsible` and both
tools in `toolGrants`. Each channel is connected separately.

- `bot_propose_email` takes one address `to`, a subject `subject` and a plain text
  `body`.
- `bot_propose_webhook` takes only `body`, a string with the full JSON for POST.
  The operator sets the address when connecting.

One message holds up to 2400 characters of body. A long request is rejected as a
whole. Everyone in the source chat sees the card with the address and the full
content. For 24 hours, the person who asked or the current responsible person can
decide. With several senders in one turn a separate request is needed.
Scheduled tasks send the card to the responsible person's private chat. Only they
decide for these tasks. Ordinary 1ma permission requests still go to the
responsible person.

The user connects the channel from their own 1ma.

1. On the bot's server, not from a task, run `1ma bot connector prepare <botId>`.
   The command returns `file` and a one-time `ticket`: each bot and channel has its
   own.
2. Open the protected form for the channel you need. Enter values only in the form.
   - `1ma secret request SMTP_HOST SMTP_FROM SMTP_USER SMTP_PASSWORD --write-env <file>`
     for SMTP with mandatory STARTTLS on port 587. The sender address is visible on
     the card.
   - `1ma secret request WEBHOOK_URL WEBHOOK_TOKEN --write-env <file>`
     for HTTPS. Give a public address without secrets, user name, parameters or
     fragment, for example `https://example.org/orders`. The whole address is
     visible on the card. The token is sent separately in the Authorization header
     with the Bearer scheme. Redirects are forbidden.
3. In the same place run `1ma bot connector provision <botId> <email|webhook> <ticket>`
   with the ticket from the first step. The file is deleted after that.

Connection data is stored in the plugin database and does not get into project
variables or the package export. To replace it, repeat these three steps. After a
replacement the old cards send nothing.

The plugin saves the first decision before contacting the mail server or the site.
After a failure only the card update is repeated. If the send could not be
confirmed, check the result with the recipient before a new request. A "sent" mark
means that the server accepted the email or that the HTTP response was successful.
