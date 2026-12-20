# Coworkers in chat: voice in Slack, files out, stop, allow in task, routines in Info (plan, 20.12.2026)

## Owner's request (20.12.2026, verbatim)

- «как с голосовыми работают конкуренты? может есть смысл на сервере расшифровывать и передавать текстом в задачу? Плюс мы в будущем хотим анонимайзер включать, думаю так будет проще.»
- Card «what to do after Slack files»: «Голосовые в Slack (Recommended), Стоп из чата, «Разрешить всегда»; и нужно чтобы в тг и слак бот присылал файлы, потому что очень много задач требует файлов в резульатте работы, например "исправь договор" или "сделай КП" , это очень важный и ценный блок и его обязательно нужно сделать.»
- Card «Routines in Info»: «Как на макете (Recommended)» (mockup: one row per routine of the task's bot: name, schedule and next run or state, the same switch as the Routines page; click opens the routine; link "Show in Routines"; hidden without routines or bot).
- Not chosen: a working-status line in Slack.
- Card after the plan review (20.12.2026): «Да, «в этой задаче» (Recommended)» for «Разрешить всегда»; texts table: «Подходят (Recommended)».

## Research behind it

Files in the 1ma thread storage of the bots task: `research11-voice.md`, `research11-gaps.md`, `research12-files-stop-always.md` (sources: OpenClaw and Hermes Agent code and docs, Orca code, Claude Tag, Grok, Devin, Viktor docs, Telegram Bot API, docs.slack.dev). Summary:

- Voice: OpenClaw and Hermes transcribe on their server (provider STT or local Whisper) and give the agent the text; OpenClaw keeps the file attached. Our Telegram bot already does this (server.ts:2385, `bb.sdk.system.transcribeVoice`; `voiceHeard`/`voiceUnheard` lines). Slack makes a clip transcript only after a person clicks "Generate transcript", so a fresh clip has none: we transcribe ourselves. Every PII redaction found (Hermes `redact_pii`, OpenClaw proposals) works on text, so server-side transcription is the right first step for a later anonymizer.
- Files out: the agent writes the file and names its path; the gateway checks the path and size and uploads it natively into the same chat/thread (OpenClaw `message` tool with media, Hermes `MEDIA:` / deliverable mode, Devin bridge). We copy the explicit-tool form (OpenClaw's current way): a tool call gives the agent a result it can act on; Hermes documents silent-loss bugs in its text-marker parsing.
- Stop: `/stop` that bypasses the queue (OpenClaw, Hermes); Slack slash commands need manifest entries and do not work in thread replies, so Hermes uses a plain `!stop`; Orca lets the owner and invited people stop. Known traps: the stop word reaching the agent as text (Hermes #26813) and the next queued message starting right after a stop (OpenClaw #27332).
- Allow always: bb's approvals offer only `allow_once`, `allow_for_session` ("Allow for this session" in bb's approval card) and `deny`; the ACP bridge maps its native "always" to `allow_for_session` (provider-acp host.js:319,345), so no provider reaches a plugin with a permanent decision. Competitors with a forever rule (OpenClaw, Hermes) store a per-tool+argument rule with a revoke list and a deny-list.

## Steps (one PR each, in this order)

### Step 1. Voice clips from Slack become text (small)

- In `src/slack/files.ts` a file is a voice clip when `subtype === "slack_audio"` or its `mimetype` starts with `audio/`. Downloaded as any file (step 5 rules, 30 MB cap).
- The Slack host gets `transcribe(file)`, the same server function Telegram uses (server.ts:2385) through 1ma's voice service; without a voice service or on failure the task gets the file alone.
- The task gets the text as the message text, after any typed text (Telegram's order, telegram/service.ts:402-406), inside Slack's existing untrusted-text fence and combined length limit (slack/service.ts:504-505,533) and the agent line `voiceHeard`/`voiceUnheard` worded "from Slack". The file stays attached (as Telegram). When the anonymizer comes, it decides whether the audio file still goes; out of this plan.
- Slack's own `transcription` field is not read (empty for fresh clips).
- No new visible text. Agent lines: reuse with the source name as a parameter.
- Tests: fake Slack clip event with an `audio/webm` file -> task text is the transcript, file attached, line says heard; voice service failure -> file attached, unheard line; a non-audio file is never sent to the voice service.

### Step 2. The bot sends result files to the chat (main step)

Tool `bot_send_file` for the bot's tasks, in `src/chat/` with a Telegram and a Slack sender.

- Input: `path` (absolute, as the agent sees it) and optional `caption` (≤ 1000 characters, plain text with the same markdown handling as replies).
- Where it goes, decided from the calling turn exactly as text replies decide it (`chatConversationOf`, src/chat/turns.ts:96-117):
  - the turn came from one chat conversation: the file goes there. Telegram: placed as the text answer of the same turn (`placeOf`, telegram/service.ts:1622-1625: in a group a reply to the last message given to the task, in its topic). Changed while building step 2: the input that started the turn would need its message id kept with every input, and a second queued message only changes which message of the same chat and topic is quoted. Each of them quotes the last message given to the task when it is sent, so a message that arrives between the file and the text answer is quoted by the answer only; both stay in the turn's chat and topic. Slack: the DM, or the thread with the parent's `thread_ts` (required by `files.completeUploadExternal` for a thread upload);
  - the task has no chat link at all (started in 1ma or by a routine): the owner's direct messages, like `bot_telegram_send` / `bot_slack_send`; with both Telegram and Slack connected the tool needs `channel: "telegram" | "slack"` and says so in its error;
  - the task is linked to a chat but this turn is not one verified chat conversation (the owner's private message in 1ma, a mixed or steered turn, an unknown input): refused with a reason, nothing sent anywhere. Never rerouted.
- Which files: only files inside the task's working folder. The task storage is not allowed: it holds the connection handoff files (`integration-keys/<id>.env`, `telegram/<id>.env`, `slack/<id>.env`; src/integration-keys.ts:21,245-258) while a form is open. Read through `bb.sdk.files.read({ hostId, path, rootPath: workingFolder })`: the host daemon resolves symlinks and refuses anything whose real path leaves the root (daemon-bundle.mjs:200-201), so a link from the working folder into task storage or `~` fails there; the SDK has no realpath call, so the plugin does not try its own. The path must be absolute, normalised and inside the folder; no path component may start with `.`, and names ending in `.env` are refused. The plugin cannot see an in-folder symlink's target; such an alias needs a planted link and the agent could paste the content anyway (below). Reason: the agent can already paste file content into a reply, so this is defence in depth against an injected instruction sending a host secret, not the only line (Hermes strict mode, OpenClaw `workspaceOnly`).
- Size: the pinned daemon reads at most 25 MiB for documents and 10 MiB for non-SVG images (daemon-bundle.mjs:200); these are the caps (below Telegram's 50 MB) and the tool names the cap in its refusal. Content comes back as base64 for binary files and is uploaded as bytes; the current Telegram and Slack upload wrappers take text (telegram/api.ts:39-43,101-105, slack/client.ts:315-326) and gain a binary form.
- Telegram: always `sendDocument` (keeps .docx/.pdf intact, no photo recompression), multipart binary; caption as `caption`. Slack: `files.getUploadURLExternal` + upload + `files.completeUploadExternal` (the existing `filesUploadV2` wrapper, with a Buffer), `channel_id`, `thread_ts`, `initial_comment`; scope `files:write` checked in the manifest (long answers already upload).
- One file per call; at most 20 files an hour per bot (own counter, beside the 20 messages an hour).
- Result to the agent: `{ sent: true, name, bytes }`, or a `BotsError` with a reason it can act on: not found, outside the task's folder, too large (with the cap), not connected / no owner, over the hourly limit, Telegram or Slack refused (their error code, never the token or URL).
- Access, rechecked right before the upload (after the read): the bot is still connected and assigned to that chat, the installation (Slack) is live, the link still binds the task to that conversation, and the person who sent the turn's input still has access (owner always; otherwise the same grant check as Slack's inbound guard, slack/service.ts:549-577). Removing a person unlinks only their DM, so a shared thread or group link alone is not proof (slack/store.ts:980-999, telegram/store.ts:658-675). The requester is kept with the input (Telegram already records it; Slack's input record gains it). Any failed check: refused, nothing uploaded.
- Agent instruction (agent-facing, no approval needed): when the result is a document, write it to a file in the working folder and send it with `bot_send_file`; say in the reply what was sent.
- Visible text: none new (the file and the caption the agent writes).
- Tests: Telegram and Slack fakes receive the exact bytes (binary round trip), name, caption and the right chat/thread; a group task's file replies to the last message given to the task, in its topic; path outside the folder, `..`, a path into task storage (each of the three handoff folders), a hidden component (`a/.git/x`), `x.env`, directory, missing file, 25 MiB + 1 document and 10 MiB + 1 image -> refused with the reason and nothing uploaded; exactly at each cap -> sent; no-link task goes to the owner's DM; linked task with a private 1ma turn or a mixed turn -> refused, nothing sent; unlink during the read -> nothing sent; requester removed (and removed then re-added) during a delayed read in a shared Slack thread -> nothing sent / sent; both channels without `channel` -> error; hourly cap; Slack `not_in_channel` -> agent gets the code. e2e (real daemon): a symlink in the working folder pointing into task storage is refused; fake Telegram and fake Slack receive a .docx the agent wrote.

### Step 3. Stop the task from chat

- Telegram: the command `/stop` (also `/stop@botname` in groups), added to the bot's command menu and help line. Slack: a message that is only `stop`, `!stop` or `стоп` (any case, optional bot mention), in a DM or a followed thread. Slack slash commands are not used (manifest change; unusable in threads).
- Who may stop: the owner always; anyone else only when the running turn is a verified chat turn of that same conversation (`chatConversationOf`) and every input of it was sent by that person, and they still have access (rechecked: bot assignment and grant). A shared thread or group where the turn mixes people, an owner's 1ma turn, an allowed bystander or a later queued writer: not allowed; the person gets no reply, as with messages from people without access. Uncertain cases deny. Slack's input record gains the requester (Telegram already has it, telegram/store.ts:963-969).
- Which task: the one linked to this conversation. In a regular Telegram group a standalone message starts a new chain, so `/stop` must reply to a message of the chain (or be sent in its forum topic); a standalone `/stop` there finds nothing to stop.
- What: `bb.sdk.threads.stop({ threadId })` for that task (the call routines already use, server.ts:2122). bb's manual stop pauses the queued messages until a later turn and may answer `stopping` (start-server.js:141671-141714,229191-229212); the plugin then deletes only this conversation's queued inputs through the SDK's scoped queue list/delete (SDK lines 20909-20918), keeping unrelated ones, and marks its own retried deliveries of them as done (slack/service.ts:1114-1132, telegram/service.ts:1357-1385) so none is delivered after the stop. The next fresh message starts normally. The stop word is never sent to the task.
- Reply in the chat: "Stopped." when a turn was running, "Nothing is running." otherwise (texts below). The task gets no message about it; the owner sees the stop in 1ma as with the app's stop.
- Tests: `/stop` during a running turn calls stop once, replies, sends nothing to the task; `stopping` answer handled the same; a message of this conversation queued before the stop is not delivered after it, an unrelated queued one is; a stop behind a retried delivery; the next fresh message starts a turn; `/stop` with nothing running; a stranger's, an allowed bystander's and a later queued writer's stop do nothing; an owner-only 1ma turn cannot be stopped by the DM's person; standalone `/stop` in a regular group finds nothing; Slack `stop` in a followed thread; `stop the deploy` (more words) is an ordinary message.
- As built (20.12.2026): both channels handle each bot's deliveries strictly one by one (Telegram's poll stops at a failing update, Slack's drain takes kept events in order), so a stop can never overtake a retried delivery of an earlier message; that message is handed over first and then dropped from the queue or stopped with the turn. Retried deliveries therefore need no marking. After review: the stop does not wait for bb to settle, because bb holds a message sent while it is `stopping` and starts it once the task is idle, outside its pause after a manual stop. A person's stop needs their open turn: the newest turn of the task, still running, with no newer request waiting to start, written by them alone in this conversation. Access, the task's link and that turn are checked again right before each change (each drop and the stop). A person drops only the queued messages they wrote; the owner drops all of this conversation's. A stop from someone without access, or one refused, gets no answer. The answer is best-effort and a failed one never repeats the stop; in a Telegram group a reply to it goes on in the same chain. Telegram sets everyone's menu each time polling starts, so bots connected earlier get /stop.

### Step 4. "Allow in this task" button

- When an approval's `availableDecisions` include `allow_for_session` and its subject carries no session grant (`sessionGrant` null or absent: Claude Code tool use, plans, plain Codex commands), the chat card gets a third button between Allow and Deny that answers `{ decision: "allow_for_session", grantedPermissions: null }`. The scope is the rest of this task's session, the same as bb's own "Allow for this session".
- A Codex command or file change with a non-null `sessionGrant` (network access, write roots) keeps two buttons: the server requires that exact grant with `allow_for_session` and the chat card does not show it, so echoing it would grant what the owner never saw (SDK 4235-4260, start-server.js:252296-252367). "In this task" for those stays in 1ma. `permission_grant` and too long or empty details keep going to 1ma as now.
- There is no permanent decision to offer: SDK approvals have only `allow_once`, `allow_for_session`, `deny`.
- A forever per-bot rule ("always, in every task") is not built: it needs our own rule store with a revoke list and a deny-list of actions (OpenClaw, Hermes), and it is on the permissions risk path. If the owner wants it after using "in this task", it becomes its own plan.
- Buttons reuse the indexed prompt choices `p:<id>:<index>` (Telegram callback data under 64 bytes; Slack action id the same form).
- After the press the card edits to "✓ Allowed in this task by NAME" (text below). Owner-only, as now.
- Tests: Claude Code tool use with `allow_for_session` -> three buttons, press resolves with that decision and null grant; Codex command with a null `sessionGrant` -> three buttons; Codex command with a network grant and a file change with a write-root grant -> two buttons; payload without `allow_for_session` -> two buttons as before; `permission_grant` -> 1ma; non-owner press refused. The resolution shape is checked against the SDK's `pendingInteractionResolutionSchema`.
- As built: the third button is offered for a subject whose session grant is null (a command or file change with `sessionGrant: null`, any plan or tool call, which carry none). In Telegram two buttons stay side by side and three go one under another, so the longer words are not cut; in Slack the third button has no colour, Allow stays the one primary button. The press goes through the same owner check and indexed choice as Allow and Deny.

### Step 5. Routines of the bot in the task's Info panel

- `app.slots.experimental_threadInfoSection({ id: "bot-routines", group: experimental_THREAD_INFO_SECTION_GROUPS.related, order: 10, component })` (value `1_related`; a literal `related` sorts after storage): below bb's Child tasks section, placement checked with other sections present.
- The component reads the task's bot (`bots.v2.forThreads`) and the routines of that bot only, from a server call on `routinesOf` (routines/store.ts:292-299), not the global list filtered in the client: `allRoutines` cuts at 1,000 across bots (routines/store.ts:422-435), so a bot past the cut would show nothing. The "Show in Routines" view filtered to the bot uses the same per-bot call. Hidden when the task has no bot or the bot has no routines.
- `experimental_InfoSection` label "Routines" with the count; `experimental_InfoList` (limit 5) of `experimental_InfoListRow`: name; context = "On event" or the schedule, then the state from `routineState` or the next run, as on the Routines page; trailing = the Routines page's `LifecycleControl` with the same handler (owner checks, full-access routines stay chat-only, proposed routines as on that page). Clicking a row opens `routine/<id>`; "Show in Routines" (existing text) opens the list filtered to the bot.
- Built only from the SDK Info components and the existing routine pieces; no new styles.
- Tests: section hidden without bot or routines; a bot whose routine sorts beyond the global cut still shows it in the section and in the filtered Routines view; rows show schedule/state; switch calls `setRoutineEnabled`; click navigates; screenshot check in a browser test.

## New visible texts (approved by the owner 20.12.2026)

| Where                           | English                        | Русский                            |
| ------------------------------- | ------------------------------ | ---------------------------------- |
| Telegram command menu           | /stop — Stop the current task  | /stop — Остановить текущую задачу  |
| Telegram help line (appended)   | /stop stops the current task.  | /stop — остановить текущую задачу. |
| Reply to stop (Telegram, Slack) | Stopped.                       | Остановил.                         |
| Stop when nothing runs          | Nothing is running.            | Сейчас ничего не выполняется.      |
| Approval button                 | Allow in this task             | Разрешить в этой задаче            |
| Card after press                | ✓ Allowed in this task by NAME | ✓ Разрешил в этой задаче NAME      |
| Info section                    | Routines                       | (interface stays English)          |

## Out of this plan

- Working-status line or streaming in Slack (not chosen).
- A forever "always allow" rule store (see step 4); session approval for Codex requests that carry a network or write-root grant (stays in 1ma).
- Auto-sending files the agent leaves in an outbox folder; albums of several photos; sending files to a different chat than the conversation or the owner's DM.
- Using Slack's own clip transcripts; voice replies.
- The anonymizer itself.

## Checks for every step

`pnpm run check` and `pnpm run build` through heavy, each new test seen red without its change, CI green including the bots e2e, one cross-family review per PR (GPT Astra, high), merge by this task, Desktop release after merge.
