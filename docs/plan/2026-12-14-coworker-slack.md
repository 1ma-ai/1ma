# Coworker in Slack: people talk to a coworker from Slack

Status: plan, after GPT Astra review round 1 (changes in "Plan review" below). Branch `bb/coworker-slack`. Risk paths:
permissions (who may command an agent, who may approve, who becomes owner), secrets (Slack tokens and app
credentials), personal data (Slack names, messages and files). It follows the Telegram block
(`2026-12-13-coworker-telegram.md`, released in five steps) and reuses its rules wherever Slack does not force a
difference.

## Owner's decisions (14.12.2026, verbatim)

- Approach: «давай как t3 и orca, чтобы не выдумывать инчего, можешь прям скопировать у них - только согласуй со мной
  лучше. Если я чего-то знаю или нужн орешить - лучше спроси. Я просто в слак не сижу и не знаю его, поэтому лучше
  опираться на опыт орка и т3, их клиенты там сидят постояннно.»
- What we copy (answer to the copy list): «Я не разбираюсь, поэтому решай сам как лучше. Я так принимаю у орка такая
  же задача бота как у нас в тг? Если да, делаем как у них.» Orca's bot is the same thing as our coworker (a standing
  agent with its own name; each Slack conversation is one of its chats), so we follow Orca.
- Setup: «как в т3 и орка давай, но в целом меня устроить 1 вриант - ключ и одна кнопка» — the person pastes one key,
  1ma creates the app, the person clicks Allow once.
- Access: «как в т3 и орка давай, но в целом меня устроить 1 вриант - кого добавит владелец» — the owner picks people;
  only the owner approves.
- People without access: «Как у Orca: «Запросить доступ»» — they get a private note with a "Request access" button;
  the owner allows or declines.
- Files: «Как в Telegram, сразу» — files go into the task's message on arrival, as in Telegram.
- Testing: «без теста будем» — no live Slack workspace for development; tests run against a fake Slack.
- Standing: take what exists, nothing invented; the agent sets things up in chat; keep it simple (no users yet).

## Research (14.12, bots thread storage)

`research8-slack.md` (Slack platform today and how agent products connect), `research9-orca-slack.md` (Orca's public
Slack code, file by file, with a copy list), earlier `research7-orca.md` section 2. Facts that shape the plan:

- t3code (checked at 26ccb9f, 14.12) has no Slack. Orca (MIT, checked at eba5522) is the model.
- Orca creates **one Slack app per bot** from a pasted **configuration refresh token** (`xoxe-…`, made by the person
  at api.slack.com/apps → "Your App Configuration Tokens"), then shows an install link; the person clicks Allow. The
  Slack user who made the token must be the one who approves the link (Orca refuses another account:
  `oauthFailure: other_user`) and owns the bot in Slack. Orca's Slack server is private (Orca Cloud): its manifest,
  event intake, Block Kit shapes and Slack-side texts are not public. Its client side, contract, setup texts, access
  rule, prompt framing and path redaction are public.
- Transport. An app created from a manifest with an Events API request URL receives nothing until someone verifies the
  URL by hand in the app's settings (Slack's manifest reference: "you'll need to manually verify the Request URL in
  the App Manifest section"). That breaks "one key and one button". Socket Mode does not: `apps.manifest.create` with
  `generate_app_token: true` and `settings.socket_mode_enabled: true` returns the app-level token (`app_token`), and
  events and button presses then arrive over a WebSocket the server opens itself (`apps.connections.open`). The
  open-source agents (OpenClaw, Hermes, LangBot) use Socket Mode too. The bot token still comes from the OAuth Allow,
  which needs a redirect page: that is the only thing the 1ma gateway (`hooks.1ma.ai`) serves for Slack.
- Slack API facts used below (research8 and the method pages, read 14.12): `tooling.tokens.rotate` (form field
  `refresh_token` → `token`, new `refresh_token`, `team_id`, `user_id`, `exp`), `apps.manifest.create` (`token`,
  `manifest`, `generate_app_token` → `app_id`, `credentials.{client_id, client_secret, …}`, `oauth_authorize_url`,
  `app_token`), `apps.manifest.update`, `oauth.v2.access` (code → bot token `xoxb-`, `bot_user_id`, `team.id`,
  `authed_user.id`), Socket Mode envelopes (`envelope_id`, `type` `events_api` | `interactive`, `retry_attempt`; every
  envelope is acknowledged by sending its `envelope_id` back; connections are refreshed every few hours),
  `chat.postMessage`, `chat.postEphemeral`, `chat.update`, `reactions.add/remove`, `users.info` (`locale`,
  `is_restricted`, `is_ultra_restricted`, `is_bot`, `deleted`), `users.list`, `conversations.replies`, `files.info`,
  `url_private_download` (bot token, host `files.slack.com`), Block Kit buttons and `block_actions` payloads.
  Libraries: `@slack/socket-mode` and `@slack/web-api` (official, MIT, Node ≥ 20) handle the connection, reconnects,
  acks, rate limits and method calls.

## What bb and 1ma give (checked on main at df48cab)

- `bb.http.route(method, path, handler, { auth: "none" })`: the bots plugin already serves the gateway's `/hooks`
  intake this way (`server.ts:2004`).
- The gateway (`plugins/1ma-gateway/src/render.ts`) passes `GET`/`POST /h/<rtn_…>/<token>` (≤ 64 KB) to that intake
  as headers and drops the query string. The Slack Allow page needs a second path that keeps the query (below).
- Everything the Telegram block built: the secure key form with its own handoff kind (`purpose`), the coworker
  launcher, "which turns answer" by input hashes with the message id inside the hashed input
  (`src/telegram/turns.ts`, `service.ts:372–402`, `store.ts:674–702`), interaction → buttons model
  (`src/telegram/prompts.ts`), file upload into the task's project (`src/telegram/attach.ts`), untrusted text fence
  (`src/routines/orca/quoted-text-fence.ts`, already copied from Orca), the access disclosure when a person is added
  (`strings.ts` `choosePerson`), reassignment rechecks, hourly limits in the database.

## Design

### Shape

A new module group `plugins/1ma-bots/src/slack/` beside `src/telegram/`. Pieces that are not tied to Telegram move to
`src/chat/` with no change of behaviour (Telegram's tests stay green unchanged) in the step that first uses them for
Slack: `turns.ts` in step 1; `prompts.ts` (it builds Telegram HTML today) in step 2, split into the shared model and
Telegram's rendering; `attach.ts` (Telegram's file types) in step 5. No other refactor of the released Telegram code.

- `client.ts` — `@slack/web-api` and `@slack/socket-mode` behind a small interface (so tests use a fake). Bearer
  tokens go only in the `Authorization` header, never in a URL; the one exception is `tooling.tokens.rotate`, whose
  credential is the form field `refresh_token` by Slack's design: that request body is never logged or put in an
  error. Every error text passes the token redactor (Orca's `sanitizeSlackRefusalDetail`: control and bidi characters
  collapsed, `xox*`/`xapp`/`xwfp` tokens replaced, 500 characters; commit 1383bddc1 shows why).
- `connection.ts` — one Socket Mode connection per installed coworker app, opened when the plugin starts or the app
  becomes `installed`, closed on disconnect, revoke and in dispose. Each envelope is written to the database first
  and acknowledged after the write (Slack resends an unacknowledged envelope); a worker then handles stored events
  in order per conversation, and a restart resumes the queue.
- `setup.ts` — config token rotation, manifest, app creation, install link, OAuth callback, states, update, forget.
- `service.ts` — the router (who wrote, which conversation, what to do), conversations, delivery, approvals and
  questions, people and access requests, files. Pure decisions are unit-tested without network, as in Telegram.
- `markup.ts` — Slack text in (Orca's `slack-message-markup.ts`, MIT, copied with its notice and test) and out (below).
- `local-paths.ts` — Orca's `slack-local-paths.ts` + `slack-local-path-patterns.ts` (MIT, copied with notice and
  test): local file paths in an answer become the file name before the text leaves the server.
- `strings` — every text the bot writes to a person in Slack, Russian and English, picked from the person's Slack
  `locale` (`ru*` → Russian, else English). Listed below for the owner's approval.

### Gateway path for the Allow page (step 1)

`1ma-gateway` gets a second public path: `GET /s/<slk_[0-9a-f]{16}>` → `/api/v1/plugins/1ma-bots/http/slack` with
header `X-1ma-Slack`; it keeps the query string (`code`, `state`, `error`), carries no body (a request that declares one is not
passed on; Go hides a chunked one from Caddy's matchers, so that is cut to 1 KiB, and the route reads none), and logs
without address
or query. The path holds no secret: the app id is public, the one-time `state` is the secret (like Telegram's pair
code), and `oauth.v2.access` needs the app's client secret, which never leaves the server. So the install link that
the agent shows the owner contains nothing that stays valid after the 30 minutes. The gateway is released with
`node scripts/release-linux.mjs`; 1ma-bots with the Desktop release (it is built in).

Consequence: connecting needs a 1ma server that the gateway reaches (today the owner's server). A 1ma without the
gateway gets a clear refusal from `bot_slack_connect` ("Slack needs the 1ma gateway on this server"). After setup
Slack traffic does not use the gateway.

### Connecting a coworker (step 1)

In the owner's own turn, in a task of the coworker (as Telegram):

1. The owner asks the coworker to connect Slack. The skill tells the agent to explain the steps in Orca's words: open
   api.slack.com/apps, find "Your App Configuration Tokens" and choose Generate Token, pick the workspace, copy the
   **Refresh Token**; the same Slack account must then click Allow. Then it calls `bot_slack_connect`, which opens
   the secure form (handoff kind `slack`, owner turn only).
2. `bot_slack_finish` (owner turn) reads and removes the form file and checks the token's shape (Orca's
   `slackConfigTokenKind`: `xoxe.xoxp-…` is the access token → "That is the Access Token. Copy the Refresh Token, the
   one next to it."; not `xoxe-…` → "That is not a configuration refresh token. It starts with xoxe-."). Then:
   - `tooling.tokens.rotate` with the refresh token as the form field → config token, new refresh token, `team_id`,
     `user_id`. The pair is stored per workspace together with the grant's user (Orca keeps "its rotation" so later
     coworkers in the same workspace and manifest updates need no new paste). Every later use rotates again and
     stores the new pair before using it.
   - `apps.manifest.create` with the manifest below and `generate_app_token: true`. Stored per coworker: app id,
     client id, client secret, app-level token, workspace, **expected installer** = the grant's `team_id` + `user_id`,
     state `created`, manifest revision.
   - The install link: `oauth_authorize_url` with our `redirect_uri` (the public `/s/<slk_id>` address) and a
     one-time `state` (random, 30 minutes, single use, stored hashed). The tool returns it; the agent tells the owner
     to open it while signed in to the same Slack account and click Allow.
     Slack's refusal reasons are shown through the sanitiser. A timeout or an unreadable answer after
     `apps.manifest.create` was sent → state `uncertain` (Orca): the agent tells the owner to check api.slack.com/apps
     for an app with the coworker's name and delete it before trying again.
3. The owner clicks Allow. Slack sends the browser to `https://hooks.1ma.ai/s/<slk_id>?code=…&state=…`. The intake
   checks `state`, calls `oauth.v2.access`, and **before storing anything** compares the answer's `team.id` and
   `authed_user.id` with the expected installer. A mismatch (another Slack account approved, Orca's `other_user`;
   another workspace) stores no token and no owner, sends no greeting, keeps the app `created` with
   `oauthFailure: other_user`, and the browser page says so; the owner asks the coworker for a fresh link. A guest
   (`is_restricted`/`is_ultra_restricted`), bot or deactivated installer is refused the same way. On a match: bot
   token, `bot_user_id` and the installer as the **owner in Slack** are stored, state `installed`, the Socket Mode
   connection opens, and the bot writes a greeting to the owner's DM. A newer grant for the same coworker (a new paste
   while a link is pending) replaces the expected installer and voids the older `state`.
4. `bot_slack_status` (any turn): workspace name, app name, state (`not_created`, `created`, `uncertain`,
   `grant_expired`, `installed`, `token_revoked`, plus `oauthFailure`), the owner's Slack name, whether the connection
   is up, and in an owner-written turn the people. `bot_slack_disconnect` (owner turn): closes the connection,
   forgets the bot token, app-level token, client secret, owner, people and links; tasks stay. Removing does not
   delete the app in Slack (Orca: "Removing stops new work from Slack. It does not delete the app in Slack."); the
   agent tells the owner where to delete it. `bot_slack_forget_workspace` drops the stored config token pair.
5. `app_uninstalled` and `tokens_revoked` events, or `invalid_auth`/`token_revoked`/`account_inactive` from any call
   → state `token_revoked`, the connection closes, the owner is told through the coworker's next task.

One Slack app per coworker; a coworker has at most one Slack workspace in this block.

Manifest (revision 1, written from Slack's docs since Orca's is private):

- `display_information`: name = coworker name (cut to Slack's limit), description = coworker role (cut).
- `features.bot_user`: `display_name` = coworker name, `always_online: true`; `features.app_home`: messages tab on,
  writable.
- `oauth_config.redirect_urls`: the `/s/<slk_id>` address. Bot scopes, all of this block at once so the owner installs
  once: `app_mentions:read`, `chat:write`, `im:history`, `im:read`, `im:write`, `channels:history`, `groups:history`,
  `users:read`, `files:read`, `files:write`, `reactions:write`. No `mpim` (Orca: group DMs never arrive).
- `settings.socket_mode_enabled: true`; `settings.event_subscriptions.bot_events`: `app_mention`, `message.im`,
  `message.channels`, `message.groups`, `app_uninstalled`, `tokens_revoked` (no request URL);
  `settings.interactivity.is_enabled: true` (no request URL); `org_deploy_enabled: false`,
  `token_rotation_enabled: false`.
- A later revision (new scopes or events) sets `update_needed`; `bot_slack_connect` then runs `apps.manifest.update`
  and, if Slack asks, returns a new install link (Orca's `updateNeeded`).

### Conversations (steps 1 and 4)

- Key: `<botId>:<team>:<channel>:dm` for a DM (Orca: a DM is one chat); `<botId>:<team>:<channel>:thread:<rootTs>`
  for a channel thread (Orca: one chat per thread). Built from Slack ids only, never from text.
- **Message identity** is `<app>:<channel>:<ts>` (Slack's message `ts`). It is claimed once in the database (the bot's delivered-input hash holds the channel and `ts`) across
  event types and retries, so the `app_mention` and `message.channels` events of one mention (different `event_id`s)
  start one turn whichever arrives first, also after a restart; and it is part of the hashed input, so two identical
  texts at different `ts` are two turns (Telegram does the same with its message id).
- A key maps to one coworker task, as in Telegram: a new message goes into it; an archived or deleted task, or one
  moved to another coworker (rechecked before every send, delivery and button), gets a new task. Title
  `Slack: <first 60 chars>`.
- In a channel (step 4) a person with access starts a conversation by mentioning the bot, at the top level (the
  thread is rooted at that message) or inside a thread (rooted at the thread's root). Once the bot is in a thread,
  later messages there reach it without a mention (Orca). The agent can leave a thread when asked
  (`bot_slack_leave_thread`, Orca's `--leave-thread`): later replies there are ignored until someone mentions it.
- When the bot is first mentioned inside a thread, earlier messages of that thread come along as context
  (`conversations.replies`), with Orca's caps: up to 20 lines, 8,000 characters each, people without access labelled
  as such, other bots' posts labelled, "more was posted" when cut. A bare mention gets Orca's notes ("They mentioned
  you with no message…").
- Which turns answer in Slack: the Telegram rule (input hashes, `src/chat/turns.ts`), with Slack inputs that carry the
  message identity.
- Message to the agent (Orca's framing, adapted to our existing headers): a line naming the place (DM, public or
  private channel) and the writer (owner, or a person with access who is not the owner, with Slack's guest label),
  then the text; a person's text is fenced as theirs (`fenceQuotedText`), as in Telegram. Names are cut to letters,
  digits and ` .'_-`, 64 characters (Orca's `shownName`).
- Stale events after downtime: an envelope that was never acknowledged is resent by Slack; events older than 24 h
  (DM) or 30 min (channel) are dropped as in Telegram.
- Limits as Telegram: a person other than the owner starts at most 30 turns an hour per coworker; text over 8,000
  characters is cut with a note to the agent.
- Messages from bots (`bot_id` set, the bot's own posts, message subtypes other than plain messages and file shares)
  are ignored.

### Replies (step 1)

- On `thread.idle` of a linked task, for a Slack turn: `lastAssistantText` with local paths redacted, posted in the DM
  or in the thread (`thread_ts`) as a Block Kit `markdown` block (Slack renders standard Markdown in it, so no
  conversion is needed) with the same text as plain `text` fallback. Slack limits a message's markdown to 12,000
  characters: longer answers are split on paragraph or line boundaries, never inside a code fence or a surrogate pair;
  more than 3 parts → one `.md` file upload (Telegram's rule). If the `markdown` block turns out unusable when step 1
  checks Slack's docs, the fallback is `slackify-markdown` (MIT) to mrkdwn; step 1 settles it.
- Working sign (Orca): 👀 on the person's message when it reaches the task, removed and replaced by ✅ when the turn
  answered. `thread.failed` → one short notice in the conversation.
- `bot_slack_send({ text })` posts to the owner's DM (routines report there); 20 an hour per coworker.

### Approvals and questions (step 2)

Telegram's rule set, with Slack buttons:

- An approval goes to the **owner's DM** with the tool name, a summary of at most 600 characters and [Allow] [Deny];
  a question goes to the conversation (DM or thread) with its options as buttons, answerable by the owner or a person
  with access in that conversation. Only Slack turns send either. One single-choice question or an approval shown
  whole, else "Answer in 1ma" (same limits as Telegram).
- A button's `value` is a short random id stored in the database → thread + interaction. The press arrives as a
  `block_actions` envelope on the app's own Socket Mode connection: the presser's Slack id is checked against the
  owner / people with access before anything is resolved. The message is then updated ("✓ Allowed by <name>",
  "✗ Denied by <name>", "Answered in 1ma") through `chat.update`. Unknown or used ids → ephemeral "This request is no
  longer open".

### People and access requests (step 3)

- Owner: the installer. Approves, answers, adds and removes people.
- The owner adds people from 1ma: in an owner-written turn the agent calls `bot_slack_people` with `search <name>`
  (over `users.list`, full members, guests and people from other organisations labelled; "not everyone is listed,
  search by name" when the list is cut, Orca), then `add <user id>` / `remove <user id>` / `list`. Before `add`, the
  agent shows the owner who is being added and the Telegram disclosure (they can give the coworker tasks, and it works
  with all its access: files, keys, internet); the tool's answer repeats it. A removal ends the person's conversations
  and takes the buttons off their open questions, as in Telegram.
- A person without access who writes to the bot (DM or mention in a channel) gets a private note (ephemeral in a
  channel, a normal message in the DM) with a "Request access" button — once an hour per person. A press sends the
  owner a DM with the person's identity and the same disclosure, then [Allow] [Decline]. Identity is the Slack user id
  from the payload; the handle is shown but never trusted (Orca). Allow adds the person and tells them; Decline tells
  them nothing more. A request expires after 7 days; one open request per person.
- Nothing a person without access writes reaches a task, except as labelled context of a thread the bot is in.
- People's text is fenced as untrusted, and the hourly limits are counted in the database, as in Telegram.

### Files (step 5)

As in Telegram: files of a message (`files[]` in a `message` with subtype `file_share`, or in an `app_mention`) are
downloaded on arrival with the bot token from `url_private_download`, only over https from `files.slack.com`; redirects
are followed by hand and each hop must stay on a Slack file host, or the token is not sent; an HTML answer (a login
page) or a size that differs from `files.info` is a failure. Limit 30 MB per file (under 1ma's 35 MB upload limit).
Then the Telegram path: upload into the task's project, sanitised names and types, `localImage`/`localFile` items after
the text, notice to the sender once for a file that is too big or could not be fetched.

### Storage (plugin database, append-only migrations)

`slack_workspaces` (team, name, config token pair, grant user, rotated at), `slack_apps` (coworker, team, app id,
client id, client secret, app-level token, bot token, bot user, expected installer, owner user, state, oauth failure,
manifest revision, install state hash + expiry), `slack_people`, `slack_conversations` (key → task, last message ts),
`slack_events` (event id, message identity, received at, payload until handled, handled mark), `slack_buttons`
(id → task + interaction or access request), `slack_access_requests`, `slack_muted_threads`, `slack_inputs`
and `slack_marks` (Slack's own copies of Telegram's input-hash and hourly-limit tables; Telegram's stay as they are). Secrets are never returned by a tool, written to logs, prompts or task text
(same marker test as Telegram).

### Bot texts for the owner's approval (Russian / English)

Shown to the owner as a mockup with a question card before the step that uses them (shared rules §7). Texts that
Telegram already has (approvals, questions, limits, failures, the access disclosure, file notices except their
platform word) keep their approved wording. New for Slack:

| Where                             | Russian                                                                                                                                                              | English                                                                                                                                                       |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser after Allow               | «Готово: <имя> подключён к Slack. Можно закрыть страницу и вернуться в 1ma.»                                                                                         | "Done: <name> is connected to Slack. You can close this page and go back to 1ma."                                                                             |
| Browser, link expired or used     | «Ссылка устарела. Попросите <имя> в 1ma дать новую.»                                                                                                                 | "This link has expired. Ask <name> in 1ma for a new one."                                                                                                     |
| Browser, another account approved | «Ссылку одобрил другой аккаунт Slack. Попросите <имя> в 1ma дать новую ссылку и одобрите её из своего аккаунта.»                                                     | "Another Slack account approved this link. Ask <name> in 1ma for a new link and approve it from your own account."                                            |
| Browser, a guest or bot clicked   | «Подключить может только участник рабочего пространства, не гость.»                                                                                                  | "Only a full member of the workspace can connect it, not a guest."                                                                                            |
| Greeting to the owner's DM        | «Привет! Я <имя>. Пишите мне здесь или упомяните меня в канале.»                                                                                                     | "Hi! I'm <name>. Write to me here or mention me in a channel."                                                                                                |
| Note to a person without access   | «Мне могут писать только люди, которых добавил <владелец>.» [Запросить доступ]                                                                                       | "Only people <owner> added can ask me." [Request access]                                                                                                      |
| After the press                   | «Запрос отправлен <владелец>.»                                                                                                                                       | "Request sent to <owner>."                                                                                                                                    |
| Owner's DM                        | «<имя> (@ник) просит доступ к <коворкер>. Он сможет давать задачи, а <коворкер> работает со всеми своими доступами: файлы, ключи, интернет.» [Разрешить] [Отклонить] | "<name> (@handle) asks to talk to <coworker>. They will be able to give it tasks, and it works with all its access: files, keys, internet." [Allow] [Decline] |
| To the person when allowed        | «<владелец> дал вам доступ. Пишите.»                                                                                                                                 | "<owner> gave you access. Go ahead."                                                                                                                          |
| File over the limit               | «Файл больше 30 МБ: 1ma принимает файлы до 30 МБ. Пришлите ссылку на него.»                                                                                          | "The file is over 30 MB: 1ma takes files up to 30 MB. Send a link to it instead."                                                                             |

The app's description in Slack is the coworker's role as the owner wrote it.

## Order of work (one PR each, review and release per PR)

1. Gateway path for the Allow page; `turns.ts` to `src/chat/`; connect (config token, manifest with Socket Mode, install link,
   OAuth callback with the installer check, states, status, disconnect, forget); the Socket Mode connection and event
   store; DM conversations with the owner; replies (markdown block, chunks, file for long answers, path redaction);
   👀/✅; send tool; skill text.
2. Approvals and questions as buttons.
3. People: search, add, remove, list; "Request access"; disclosure; untrusted fence and limits for people.
4. Channels: mentions, threads, follow-ups without mention, leave thread, earlier thread messages.
5. Files in.

Each PR: `pnpm run check` and `pnpm run build` under heavy; unit tests with a fake Slack behind the client interface; a
bots-e2e case in GitHub Actions with an in-process fake Slack (the server takes `E2E_SLACK_API_BASE` only when it is
`http://127.0.0.1:<port>`, as `E2E_TELEGRAM_API_BASE`; the fake answers `apps.connections.open` with a loopback
WebSocket and pushes envelopes over it); GPT Astra code review (high); merge; release. There is no live Slack check
before the owner's own first connection (owner: «без теста будем»); each step's report names that as the remaining
risk.

### Tests that must exist (each seen red)

- Setup: access token pasted → the right hint, nothing sent; non-`xoxe-` refused; rotation sends `refresh_token` as a
  form field (the fake refuses it missing) and stores the new pair before using it; the manifest has Socket Mode on,
  no request URLs, and create asks for the app token; create failure after sending → `uncertain`; refusal reason
  sanitised (token in Slack's error never shown); form file removed on every path; no secret in tool output, errors
  or logs (marker test).
- OAuth: wrong, used or expired `state` refused; a valid `state` approved by another full member, by an account of
  another workspace, or after a newer grant replaced the pending one → no token stored, no owner, no greeting, no
  connection, and a fresh link then works for the right account; a guest, bot or deactivated installer refused; the
  matching installer becomes the owner; a second callback for the same app does not change the owner.
- Connection: an envelope is acknowledged only after it is stored; a resent envelope handled once; a restart handles
  what was stored; reconnect after Slack's refresh; disconnect and dispose close the socket.
- Router: two identical texts at different `ts` → two turns; `app_mention` + `message` of one `ts` → one turn in both
  orders, also across a restart; a person without access never reaches a task; the owner's text not fenced, a
  person's fenced; bot messages and the bot's own posts ignored; stale events dropped; a moved task gets nothing.
- Delivery: only Slack turns answer (mixed dispatch either way sends nothing); split never inside a code fence or a
  surrogate pair; over 3 parts → one file; local paths redacted (Orca's tests copied).
- Approvals: a press by a person on an approval refused; a press by someone without access on a question refused;
  used id refused; answered in 1ma updates the message; an approval never goes to a channel.
- People: search, add, remove; both add paths carry the disclosure in both languages; removal ends conversations and
  closes their questions; request access once per hour; a request's Allow by anyone but the owner refused; expired
  request refused.
- Channels: mention starts a thread task; follow-up without mention reaches it; after leave, only a mention reaches
  it; earlier messages passed with labels and caps; two threads keep two tasks after a restart.
- Files: token never sent to a non-Slack host or after a redirect off Slack; HTML answer refused; over 30 MB not
  downloaded; sender told once.

## Not in this plan

- Events API over HTTP (needs the manual URL check), Slack's agent surface (`agent_view`, `agents.sessions.setStatus`,
  streaming), slash commands (no `/new` in Slack: a DM is one conversation, as in Orca), group DMs.
- Setting the app's avatar (`apps.icon.set` exists; later, with coworker avatars).
- Sending files from the agent to Slack beyond the long-answer file, cards, scheduled posts, reactions as answers,
  Orca's mirror, hand-off and multi-machine features.
- Connecting on a 1ma without the gateway (needs another place for the Allow page).
- Applying path redaction to Telegram replies (worth doing; a separate small PR after this block).
- Any change to bb.

## Plan review

GPT Astra (high), round 1 on de6fee4: CHANGES NEEDED, six findings, all fixed in this revision. Author's scores
(frequency × severity) with basis:

1. Events API request URL needs a manual check — 10 × 6 = 60: every new connection would stay silent until someone
   acts in Slack's settings (manifest reference confirms). Fixed: Socket Mode with `generate_app_token`; the gateway
   only serves the Allow page.
2. Refresh token must be a form field — 10 × 6 = 60: `tooling.tokens.rotate` documents only the form argument, so
   setup would stop every time. Fixed: named exception, body never logged, fake refuses the field missing.
3. Install link revealed the gateway route token — 10 × 4 = 40: the token sat in every link in the transcript; the
   signing check still stood behind it. Fixed: the callback path holds no secret; the one-time `state` is the secret.
4. Another Slack account could become owner — 2 × 9 = 18, risk path: a link opened while signed in to another account
   would hand over approvals. Fixed: the installer must match the grant's team and user (Orca's `other_user`).
5. One message identity — 6 × 5 = 30: a repeated "continue" would be swallowed, a mention in a joined thread would
   start two turns. Fixed: `<app>:<channel>:<ts>` claimed once and hashed into the input.
6. Grant without the disclosure — 3 × 9 = 27, risk path: the owner could allow someone without knowing it gives full
   access. Fixed: Telegram's disclosure on both add paths.

To state (fixed in text): retry timing now follows Socket Mode resends; `apps.icon.set` named.
