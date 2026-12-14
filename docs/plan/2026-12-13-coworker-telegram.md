# Coworker in Telegram: people talk to a coworker from Telegram

Status: plan, after GPT Astra review round 1 (changes below). Branch `bb/coworker-telegram`. Risk paths: permissions (who may command an agent),
secrets (bot tokens). Slack follows with the same design (section "Slack later").

## Owner's decisions (13.12.2026)

- Next block: «Да, сначала Telegram» — a person writes to a coworker in Telegram and gets the answer there; Slack
  next with the same pattern; a one-time owner code and roles.
- Bot creation now: «Ключ из BotFather сейчас» — the person creates the bot in BotFather and pastes the token into the
  secure form. One-tap creation (Telegram Managed Bots, Bot API 9.6) later, for clients.
- «Свой бот у коворкера» — one Telegram bot per coworker (own name and avatar).
- «Как задачи коворкера в 1ма» — every Telegram conversation is a task of the coworker in 1ma.
- «Кнопки в Telegram владельцу» — approvals and questions come to Telegram as buttons; only the owner approves.
- «давай личка и группы сразу. Но делай аккуартно по шагам без спешки» — direct messages and groups in this block,
  delivered in small steps, one PR each.
- Standing: take what exists, no presets, the agent sets things up itself in chat, keep it simple (no users yet).

## Research (13.12, bots thread storage)

`research7-summary.md` with `research7-orca.md`, `research7-langbot.md`, `research7-t3code.md`. Taken from it:

- Orca (MIT, TypeScript) has the closest product: standing bots with a full local Telegram connector
  (`src/main/telegram/`): long polling, a `pair NNNNNN` code claims the owner, one conversation per DM, forum topic or
  reply chain, owner/member/stranger roles, owner-only approvals as inline buttons, a 4096-char chunker that never
  splits tags, a file instead of more than 3 chunks, stale messages dropped. We copy patterns and, where a file fits
  unchanged, the file with its notice (as with the earlier Orca copy in `src/routines/orca`).
- LangBot (Apache-2.0, Python): same conversation keys; nothing to copy as code.
- t3code: no channels; its untrusted-data wrapper idea is already in our routines.
- bb `examples/plugins/slack-bot`: mention → `threads.spawn`, `thread.idle` → reply. No access control.
- Telegram Managed Bots (Bot API 9.6, 3 Apr 2026): later step, needs a 1ma manager bot on a central service.

## What bb gives (checked in bb 0.51.1 SDK types)

- `bb.sdk.threads.spawn` / `send` (text and image input), `bb.events.on("thread.idle" | "thread.failed" |
"interaction.pending")`, `bb.sdk.threads.interactions.{list,get,resolve,respond,cancel}`: enough to run a
  conversation and answer approvals and questions from Telegram without a bb patch.
- `bb.storage.database()` (plugin SQLite), `bb.storage.experimental_directory()` (0700 files dir).
- Outbound HTTPS to `api.telegram.org` works from the server (checked 13.12). Long polling needs no public URL, so the
  hooks.1ma.ai gateway is not used.

## Design

### Shape

A new module group `plugins/1ma-bots/src/telegram/` inside the bots plugin (coworkers, their tasks, the launcher and
the key handoff live there; a separate plugin would duplicate them). Pieces:

- `api.ts` — a small Bot API client over `fetch` (getMe, getUpdates, sendMessage, editMessageText,
  answerCallbackQuery, sendChatAction, sendDocument, setMyCommands, leaveChat, getFile). Every error is
  passed through a redactor that removes the token (it is in the URL). No dependency; Orca's client is the model.
- `poller.ts` — one long-poll loop per connected coworker: `getUpdates` with `timeout=50`, allowed updates
  `message`, `callback_query`, `my_chat_member`; offset advanced only through the prefix of updates that were handled (a failed update stops the batch there); dedupe by update id and
  by chat+message id; a failed handler releases its claim so the next poll retries. A failure retrying can fix
  (network, bb busy, Telegram 429 or 5xx) is retried with the backoff and never skipped; a lasting one (the
  coworker's setup, Telegram refusing the message with another 4xx) skips the update and, for the owner's message,
  says once in Telegram that the task could not start. 401 → connection marked
  `token_revoked`, loop stops, owner is told through the coworker's next task (a note in its instructions); 409 (another
  program uses this token) → `token_in_use`, loop stops. Network errors: backoff 1 s → 60 s. All loops stop in
  dispose and when the coworker is deleted.
- `router.ts` — decides for each update: who sent it (owner / member / stranger), which conversation it belongs to,
  what to do. Pure functions over a store, unit-tested without network.
- `conversations.ts` — conversation key → coworker task; sends into the task or starts one with the coworker's
  launcher (same path routines use, with the coworker's New tasks settings alone; connecting is refused while
  project, model or permission mode is not chosen there).
- `delivery.ts` — on `thread.idle` of a linked task, if the turn that ended is a Telegram turn (see "Which turns
  answer in Telegram"), sends `lastAssistantText` to the chat: Markdown → Telegram HTML,
  chunks of at most 4096 characters that never split a tag or a surrogate pair, more than 3 chunks or 12 KB → one
  `.md` document. Typing action while the task is active. `thread.failed` → one short notice.
- `strings` — every text the bot writes to a person, in Russian and English, picked by the sender's Telegram
  `language_code` (`ru*` → Russian, else English). Listed below for the owner's approval.

### Connecting a bot (step 1)

In the owner's own turn, in a task of the coworker:

1. The owner asks the coworker to connect Telegram. The skill tells it to explain BotFather in two lines (`/newbot`,
   name, username) and call `coworker_telegram_connect`.
2. The tool reuses the secure-form mechanics of PR #137 (single-use file at a random path, owner turn only) with
   its **own handoff kind**: the handoff row gets a `purpose` (`key` | `telegram`), and each consumer takes only a
   row of its own purpose in the same transaction (`coworker_key_store` never consumes a Telegram form, and
   `coworker_telegram_finish` never a key form; zero variable writes in the wrong pairing). `coworker_telegram_finish` (owner turn) reads the form file, removes it,
   checks the token with `getMe`, and stores it **in the plugin database, not in project variables**: agents do not
   need the token, the plugin does. (Same machine, same Linux user: a shell agent could read the server's files; the
   boundary is "never in chat, prompts, logs or agent env", as for the form today.)
3. On success the plugin sets the bot's commands (`/new`, `/help`), starts
   polling and returns a pair code: `pair 482913`, 6 digits from `crypto.randomInt`, kept only in memory, valid 1 hour,
   5 wrong guesses in an hour lock it. The agent tells the owner: open @bot, send `pair 482913`. The code is in the
   tool result and so in that 1ma task's transcript (seen only by the owner, dead after 1 hour or the claim); it is
   never written to logs or diagnostics.
4. Until claimed the bot answers nobody (one notice per chat per hour: "This bot is not set up yet").
   The first sender of the right code **in a direct message** becomes the owner: Telegram user id stored. Old
   updates queued before the connect are dropped.
5. `coworker_telegram_status` (any turn) shows bot username, state (`waiting_for_pair`, `connected`,
   `token_revoked`, `token_in_use`), owner's Telegram name, and in an owner-written turn the people (step 3). `coworker_telegram_disconnect` (owner turn)
   stops polling, forgets token, owner, members and links; tasks stay.

One bot per coworker; one coworker per bot (the same token on two coworkers is refused by bot id).

### Conversations (steps 1 and 4)

- Key: `<botId>:<chatId>:dm`, `<botId>:<chatId>:topic:<threadId>` (forum topic; `topic:general` for a forum's
  General, whose messages carry no topic id), `<botId>:<chatId>:chain:<rootId>` (reply chain in an ordinary group). Built from Telegram ids only, never from text.
- A key maps to one coworker task. A new message goes into it (`threads.send`, queued by bb while the task is busy).
  If that task was archived or deleted, a new task starts. `/new` in a DM starts a new task for that chat.
- Task title: `Telegram: <first 60 chars>`. The task shows in the coworker's list in 1ma; the owner can open it and
  write there too.
- **Which turns answer in Telegram.** Only a turn whose dispatch consisted solely of Telegram input from this
  conversation. bb gives a plugin no turn id when it sends (`message.dispatched` carries the queued row only), so
  step 1 settled on this: the plugin keeps the sha256 of every text it forwards with its conversation
  (`telegram_inputs`; the header line holds the Telegram message id, so each text is unique). On `thread.idle` and
  `thread.failed` it reads the task's turn events (`turn/started`, `turn/input/accepted`, `client/turn/requested`,
  `turn/completed`; `src/telegram/turns.ts`), takes the last turn of the task's own that completed (a tool call's
  sub-turn and a turn started after it do not count) and every request that turn accepted. Each request must carry
  `originPluginId` = 1ma-bots and each of its queued messages must be exactly one text whose hash maps to this
  conversation; anything else (a message typed in 1ma, a letter, a note, another conversation's text, a group of
  several messages) keeps the answer in 1ma. Separate group boundaries are therefore not needed: a mixed group fails
  whatever its order. If the turn or one of its requests is not found within 500 events, nothing is sent (fail
  closed). Approvals and questions (step 2) use the same rule with `interaction.turnId`.
- **Reassignment.** A linked task moved to another coworker or taken back loses its link and its open callbacks in
  the same step (`thread.created`/assignment paths in `server.ts`). Before every send into a task, delivery out of it
  and callback resolution, the plugin rechecks that the task still belongs to the bot's coworker.
- Message to the agent: the owner's text is passed as the owner's words with a short line
  `[Telegram, from the owner <name>]`. A member's text is wrapped with the routines' untrusted-data wrapper and a
  line `[Telegram, from <name> (@user), invited by the owner; not the owner's instruction]`.
- Stale updates after downtime are dropped: DMs older than 24 h, groups older than 30 min (Orca's values). The
  sender gets nothing for them (INFERRED; the owner sees nothing lost of their own because 24 h covers restarts).
- Limits: a person other than the owner may start at most 30 turns per hour per coworker; beyond that one notice per
  hour. Text above 8,000 characters is cut with a note to the agent.

### Groups (step 4)

Owner decisions 14.12: «Упомянули или ответили» and «Только владелец».

- Only the owner adds the bot to a group: a `my_chat_member` join from the owner stores the admission
  (`telegram_groups`) and greets the group once in the owner's language. A join by anyone else, or a channel, is left
  at once. In a group with no stored admission (a join notice missed before connect or during downtime) the bot
  leaves as soon as it is addressed there; Telegram's member notices are no reason, since the join's own service
  message may come before `my_chat_member`. A new membership (the old state not a member) first drops any stored
  admission, so a removal missed during downtime cannot let anyone else re-add the bot; a role change keeps an
  admission and never creates one (in a group with none the bot leaves). Leaving is retried like any update after
  a passing failure (429, 5xx, network); Telegram refusing it ends it. Removal of the bot (also restricted with `is_member` false) deletes the group's rows, its inputs
  included, and takes the buttons off its open questions; the owner's approvals in the DM stay with their task. A
  basic group that becomes a supergroup keeps its admission (`migrate_to_chat_id` / `migrate_from_chat_id`,
  whichever comes); the old chat's rows go as on removal.
- Group privacy stays on (no BotFather change): the bot receives mentions, replies to its messages and commands. It
  reacts only to a mention of `@bot` or a command naming it, as Telegram marks them in the message's entities (an
  address or code that only contains the name is not one), or a reply to its own message, from the owner or a person the owner added;
  anyone else gets silence. A mention alone or `/help` answers with help; `/new` starts a new task for the topic or
  chain (a bare `/new` ends the chain it replies to).
- A forum topic is one conversation. In an ordinary group a conversation is a reply chain: every inbound message
  given to a task and every message the bot sends there (each part as it goes, help included) is stored with its
  conversation (`telegram_messages`, 30
  days), because Telegram gives only the immediate parent; a reply resolves through that map, also after a restart.
  A mention that replies to nothing the bot knows, or to a message older than the kept 30 days, starts a new chain.
- The answer, the task's questions and the failure notice go to the group as a reply to the last message given to
  the task (`telegram_conversations.reply_to`), in its topic. Approvals and "answer in 1ma" pointers go only to the
  owner's DM with «Из группы «<title>».» / "From the group "<title>".". A question's buttons in the group may be
  pressed by the owner or an added person.
- The agent is told the group's title (untrusted text, on its own line after the line naming the sender, never in
  it) and that everyone in the group reads the answer.

### People and roles (step 3)

Owner decision 14.12: the owner adds trusted people in Telegram; strangers never reach the owner, so nobody can
spam the owner through the bot.

- Owner: the claimer. Approves tool use, answers questions, adds and removes people.
- `/add` (owner only) answers with a one-time keyboard button that opens Telegram's own contact picker
  (`KeyboardButtonRequestUsers`, one user, name and username requested); the picked user arrives as `users_shared`
  and becomes a person. The reply gives the bot's link to send them (a bot cannot write first to someone who never
  started it). The `/add` text says plainly that a person's message starts a task with the bot's full powers
  (files, keys, internet); that is the owner's explicit grant (owner decision: keep it simple, trust the model).
- `/people` (owner only) lists the people with one "Remove: <name>" button each, 20 to a message so a long list
  stays under Telegram's message limit; a removal ends the person's conversation link at once and takes the
  buttons off the questions still open in their chat, so adding them again does not revive those (review of
  PR #148). A pick that arrives while the bot is being removed adds no one.
- `/add` and `/people` show in the command menu of the owner's chat alone (`BotCommandScopeChat`, set on pairing,
  at every polling start and when the owner's language changes; removed on disconnect and from the former owner's
  chat when the same bot is paired again).
- Person: may write and answer the agent's questions in their own chat; may not approve tool use. Their text reaches
  the task under a header naming them as not the owner, fenced as untrusted text. At most 30 messages an hour start
  or continue a turn; over that, one "Too many messages this hour" notice an hour. The hourly limits (these, the
  setup notice and 20 sends an hour) are counted in the plugin database, so a restart keeps them (review of PR #148).
- A person's conversation: questions go to the person's chat in buttons; approvals and "answer in 1ma" pointers go
  to the owner's chat with a line "From the conversation with <name>."
- Stranger in a DM: one notice per hour "Only people the owner invited can write here"; nothing reaches a task or the
  owner.
- The status tool lists the people in an owner-written turn; adding and removing is done in Telegram only.
- Messages from other bots are ignored.

### Approvals and questions (step 2)

- On `interaction.pending` in a task linked to a Telegram conversation: an approval goes to the **owner's DM** (not to
  a group) with the tool name, a short summary of the request (at most 600 characters, untrusted text escaped), and
  buttons [Allow] [Deny]; a question goes to the conversation's chat with its options as buttons, answerable by the
  owner or a member. Only Telegram turns (rule above) send either. Buttons only for an interaction with exactly one
  single-choice question; several questions, multi-select or free text → a message "Answer in 1ma" with the task
  named, and the interaction stays in 1ma. Allow grants the whole request, so an approval is shown whole or not at
  all: a summary over 600 characters and a grant of access (its read, write and network scope) also get "Answer in
  1ma" (review of PR #147). A request tied to no turn (a plugin's card) cannot be shown to come from Telegram and
  goes nowhere.
- `callback_query` → check the presser's role → `interactions.resolve` / `respond` → edit the message to
  "✓ Allowed by <name>" / "✗ Denied by <name>" and answer the callback. Callback data is a short random id stored in
  the database (Telegram limits it to 64 bytes); the id maps to thread + interaction; unknown or used ids answer
  "This request is no longer open".
- Answered in 1ma first → the Telegram message is edited to "Answered in 1ma".
- Coworker permission modes stay as they are; buttons appear only when the provider asks.

### Sending from the agent (step 1)

`coworker_telegram_send({ text })` sends a message to the owner's DM (and later to a named known chat). Use: a
routine reports to the owner in Telegram. Not owner-turn gated (it only writes to the owner), limited to 20 per hour
per coworker.

### Media (step 5)

Photos → image input of the turn (largest size under 5 MB). Documents up to 20 MB (Bot API limit) → saved into the
task's storage, the path given to the agent. Voice → saved as `.ogg`; transcription through 1ma's voice service if a
plugin can reach it (to check), otherwise the agent gets the file. Outgoing: files the agent names are not sent in
this block.

As built (step 5): each file goes through `getFile` and the file address (the token stays out of every error) and is
uploaded with `projects.attachments.upload` into the task's project; the task's message carries it as a
`localImage` (JPEG, PNG, GIF, WebP) or `localFile` item after the text, the same items 1ma's composer sends, and the
text names each file with its type and size. A photo is its largest size up to 5 MB, checked by the size the message gives, the size `getFile`
gives and the bytes that come, falling back to the next size; documents, audio, video and video notes are files.
A sender's file name and type keep to letters, digits and a few marks, since 1ma's providers quote them in their own
attachment line. The files are uploaded first and the task's link and owner are checked again right before the
send; an update tried again reuses the first upload of the same file into the same project for a day. A voice message goes through `system.transcribeVoice`; what it heard joins the text (fenced
for a person, like their words), and the file is attached either way. A file Telegram marks as over 20 MB is not
asked for; the sender hears once (a notice Telegram held back goes again with the retry), in their language, that it is too big or could not be fetched (texts approved
14.12.2026), and the task reads which file is missing. A refusal from Telegram skips the file; a passing failure
retries the whole update. An album (one message per file, moments apart) is waited for briefly after the poll and
goes to the task as one message, under the caption's message. A file alone, or with a bare `/new`, starts or
continues a task as text does; in a group a file is heard only when the message mentions or replies to the bot. A
turn whose message holds files still answers in Telegram: the turn check takes a Telegram text followed only by its
attachments.

### Storage (plugin database, append-only migrations)

- `telegram_bots (bot_id PK = coworker id, tg_bot_id UNIQUE, username, token, state, owner_tg_id, owner_name,
offset, connected_at)`.
- `telegram_people (bot_id, tg_user_id, name, username, language, added_at, PK(bot_id, tg_user_id))`,
  `telegram_marks (bot_id, key, at)` for the hourly limits, rows older than an hour removed.
- `telegram_groups (bot_id, chat_id, title, added_at, PK(bot_id, chat_id))`, `telegram_messages (bot_id, chat_id,
message_id, conversation_key, at, PK(bot_id, chat_id, message_id))` trimmed after 30 days, `telegram_inputs (hash PK, bot_id,
conversation_key, created_at)` trimmed after 30 days.
- `telegram_conversations (key PK, bot_id, chat_id, thread_id, last_message_at, reply_to)`, `telegram_seen (bot_id, update_id)`
  trimmed to the last 1,000, `telegram_callbacks (id PK, thread_id, interaction_id, chat_id, message_id, kind,
created_at)`.
- Coworker deleted → its rows and token removed in the same transaction as the coworker (as routines do).

### Bot texts for the owner's approval (Russian / English)

| When            | Russian                                                                                                                                                                          | English                                                                                                                                                                      |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Not claimed yet | Этот бот ещё не настроен.                                                                                                                                                        | This bot is not set up yet.                                                                                                                                                  |
| Pair accepted   | Готово: вы владелец бота «<coworker>». Пишите сюда задачи.                                                                                                                       | Done: you own the bot "<coworker>". Write your tasks here.                                                                                                                   |
| Wrong code      | Код не подошёл.                                                                                                                                                                  | That code is wrong.                                                                                                                                                          |
| Stranger        | Писать сюда могут только люди, которых пригласил владелец.                                                                                                                       | Only people the owner invited can write here.                                                                                                                                |
| /add            | Выберите человека, который сможет писать боту «<coworker>». Он сможет давать ему задачи, а бот работает со всеми своими доступами: файлы, ключи, интернет. [👤 Выбрать человека] | Choose a person who will be able to write to "<coworker>". They will be able to give it tasks, and it works with all its access: files, keys, internet. [👤 Choose a person] |
| Person added    | Готово: <name> (@user) может писать боту. Отправьте ему ссылку: t.me/<bot>                                                                                                       | Done: <name> (@user) can write to the bot. Send them the link: t.me/<bot>                                                                                                    |
| /people         | Писать боту могут: • <name> (@user) [Убрать: <name>]                                                                                                                             | These people can write to the bot: • <name> (@user) [Remove: <name>]                                                                                                         |
| No people       | Пока писать боту можете только вы. /add — добавить человека.                                                                                                                     | Only you can write to the bot so far. /add adds a person.                                                                                                                    |
| Removed         | <name> больше не может писать боту.                                                                                                                                              | <name> can no longer write to the bot.                                                                                                                                       |
| From a person   | Из разговора с <name>.                                                                                                                                                           | From the conversation with <name>.                                                                                                                                           |
| Answer in 1ma   | «<coworker>» задал вопрос, на который проще ответить в 1ma: задача «<title>».                                                                                                    | "<coworker>" asked a question that is easier to answer in 1ma: task "<title>".                                                                                               |
| Approval        | «<coworker>» просит разрешения: <tool> — <summary> [Разрешить] [Отклонить]                                                                                                       | "<coworker>" asks for permission: <tool> — <summary> [Allow] [Deny]                                                                                                          |
| After button    | ✓ Разрешил <name> / ✗ Отклонил <name> / Ответ дан в 1ma                                                                                                                          | ✓ Allowed by <name> / ✗ Denied by <name> / Answered in 1ma                                                                                                                   |
| Closed request  | Этот запрос уже закрыт.                                                                                                                                                          | This request is no longer open.                                                                                                                                              |
| Task failed     | Не получилось: задача остановилась с ошибкой. Посмотрите её в 1ma.                                                                                                               | Something went wrong: the task stopped with an error. Check it in 1ma.                                                                                                       |
| Over the limit  | Слишком много сообщений за час. Попробуйте позже.                                                                                                                                | Too many messages this hour. Try again later.                                                                                                                                |
| /help           | Я «<coworker>», <role>. Пишите задачу обычным сообщением. /new — начать новый разговор.                                                                                          | I'm "<coworker>", <role>. Write a task as a normal message. /new starts a new conversation.                                                                                  |

No new screens in 1ma in this block. Status is in chat through the tool; a Telegram line on the coworker page is a
later step with its own mockup.

## Order of work (one PR each, review and release per PR)

1. Connect, pair code, DMs with the owner, replies, `/new`, `/help`, send tool, status, disconnect, skill text.
2. Approvals and questions as buttons.
3. People: `/add` with Telegram's contact picker, `/people` with remove buttons, stranger notice, untrusted
   wrapper for people, limits.
4. Groups: owner-only membership, mentions and replies, reply chains, forum topics.
5. Media in.

Each PR: `pnpm run check` and `pnpm run build` under heavy, unit tests with a fake Bot API server in-process (Orca's
`fake-telegram-server.ts` as the model), a bots-e2e case in GitHub Actions with the fake server (settled in step 1:
the server reads `E2E_TELEGRAM_API_BASE` and takes it only when it is `http://127.0.0.1:<port>`, otherwise it warns
and uses api.telegram.org; the token cannot be sent to another host, and whoever sets the server's environment
already controls the server; `e2e/bots/telegram.mjs`), GPT
Astra code review (high), merge, release, and a live check with the owner's real bot after steps 1, 2 and 4.

### Tests that must exist (each seen red)

- Pair: right code claims; wrong code counts; 6th wrong guess locked; code in a group does not claim; expired code;
  second claim refused; code never logged.
- Router: stranger never reaches a task; member text wrapped; owner text not wrapped; bot senders ignored; stale
  updates dropped; same update twice handled once; failed handler retried next poll.
- Poller: offset persisted; 401 and 409 stop the loop with the right state; dispose stops all loops; deleting the
  coworker stops its loop and removes the token row.
- Token: never in tool output, errors or logs (marker test as in PR #137); stored only after `getMe` succeeds; the
  form file removed on every path.
- Delivery: chunker never splits tags or surrogate pairs; long answers go as a document; reply only for Telegram
  turns; a mixed dispatch (Telegram first or 1ma first) and a 1ma turn send nothing, also their questions.
- Handoff: a Telegram form taken by `coworker_key_store` and a key form taken by `coworker_telegram_finish` are both
  refused with zero variable writes and zero token rows.
- Reassignment: an open button pressed after the task moved to another coworker is refused; the old bot's people
  cannot write into the moved task.
- Approvals: a person's press on an approval refused; used callback refused; answered in 1ma edits the message; approval never goes to
  a group; two required questions or a multi-select give "Answer in 1ma", one single-choice question resolves.
- Groups: added by a stranger → leaves; a mention in a group with no stored admission (no join event seen) → ignored
  and left, a member notice there → nothing; mention starts a task; a stranger's mention → silence; reply chain and
  topic keep one task; two interleaved reply chains in a basic group keep their tasks after a restart; approval to
  the owner's DM with the group line; a person presses a question in the group; supergroup migration either way;
  removal clears the rows and closes questions.

## Slack later (not in this block)

Same router, roles, conversations and delivery with a Slack transport: one Slack app per coworker created from a
pasted configuration token through `apps.manifest.create` (LangBot `slack_setup.py`, Orca's flow), Socket Mode so no
public URL is needed, one conversation per DM or thread. Its own research check and plan when this block is done.

## Not in this plan

- One-tap bot creation (Managed Bots) and a 1ma manager bot.
- Sending files from the agent to Telegram; voice replies; streaming by message edits.
- Telegram Business, channels, inline mode, payments.
- Any change to bb.

## Plan review (GPT Astra, high, 13.12, at 6cdb60a)

Report: `astra-telegram-plan-report.md` in the bots thread storage. My scores (frequency × severity, basis):

1. Group-linked task, owner writes in 1ma, question or answer leaks to the group. 3 × 9 = 27: owner opening a
   Telegram task in 1ma is ordinary, a leak of private work is exposure. Fixed: "Which turns answer in Telegram",
   fail closed, tests for both mixed orders.
2. Linked task reassigned, old bot's people still reach it. 2 × 8 = 16, risk path: reassignment is rare, access given
   wrongly. Fixed: "Reassignment" with rechecks and a test.
3. Reused handoff lets `coworker_key_store` export the bot token into project variables. 2 × 8 = 16, risk path: needs
   a wrong tool call, exposes the token to every agent. Fixed: handoff `purpose`, both wrong pairings tested.
4. A member drives a full-access task; fencing limits nothing. 3 × 9 = 27: every member message runs with the
   coworker's powers. Fixed by an explicit owner grant in the `/add` text that names those powers (14.12: the owner
   adds people; the Allow card is gone) (owner decision:
   keep it simple, trust the model); no per-mode gate.
5. Group joined before connect or during downtime is never checked for admission. 2 × 8 = 16, risk path. Fixed: stored
   admission per group, unknown groups ignored and left, test without a join event.
6. Basic-group reply chains lost after restart. 6 × 4 = 24: ordinary group use, wrong task. Fixed: message-id map,
   interleaved-chains test.
7. Multi-question interactions fail on the first button. 4 × 4 = 16: a broken answer path. Fixed: buttons only for one
   single-choice question, others "Answer in 1ma", tests.

To state, taken: `setMySettings` exists in the Bot API; offset only through the handled prefix; pair code kept out of
logs and diagnostics, present in the owner's tool result.
