# Coworker in Slack: people talk to a coworker from Slack

Status: plan, before review. Branch `bb/coworker-slack`. Risk paths: permissions (who may command an agent and who may
approve), secrets (Slack tokens and the app's signing secret), personal data (Slack names, messages and files).
It follows the Telegram block (`2026-12-13-coworker-telegram.md`, released in five steps) and reuses its rules
wherever Slack does not force a difference.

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
  Slack user who installs owns the bot in Slack. Orca's Slack server is private (Orca Cloud): its manifest, event
  intake, Block Kit shapes and Slack-side texts are not public. Its client side, contract, setup texts, access rule,
  prompt framing and path redaction are public.
- Orca receives Slack through webhooks to its cloud. bb's own `examples/plugins/slack-bot` also uses the Events API
  over `bb.http.route` with Slack's signature check. Our counterpart of Orca's cloud is the 1ma gateway
  (`hooks.1ma.ai`, plugin `1ma-gateway`), which already brings webhooks to the owner's server.
- Slack's Socket Mode needs no public address but needs an app-level token and, without a redirect, a bot token copied
  by hand from the app page: two extra pastes, against the owner's "one key and one button". Not chosen (see "Not in
  this plan").
- Slack API facts used below (research8, with doc links): `tooling.tokens.rotate` (refresh → new config token and new
  refresh token), `apps.manifest.create` (→ `app_id`, `credentials.{client_id, client_secret, signing_secret}`,
  `oauth_authorize_url`), `apps.manifest.update`, `oauth.v2.access` (code → bot token `xoxb-`, `bot_user_id`,
  `team.id`, `authed_user.id`), request signing v0 (HMAC-SHA256 of `v0:<timestamp>:<body>`, 5-minute window),
  `url_verification` challenge, retries with `X-Slack-Retry-Num` (3 tries over about an hour), `chat.postMessage`,
  `chat.postEphemeral`, `chat.update`, `reactions.add/remove`, `users.info` (`locale`, `is_restricted`,
  `is_ultra_restricted`, `is_bot`, `deleted`), `users.list`, `conversations.replies`, `files.info`,
  `url_private_download` (bot token, host `files.slack.com`), Block Kit buttons and `block_actions` payloads. The
  manifest has no icon field: a custom avatar is set by hand in Slack, otherwise Slack gives a default one.

## What bb and 1ma give (checked on main at df48cab)

- `bb.http.route(method, path, handler, { auth: "none" })`: the bots plugin already serves the gateway's
  `/hooks` intake this way (`server.ts:2004`).
- The gateway (`plugins/1ma-gateway/src/render.ts`) passes `GET`/`POST /h/<rtn_…>/<token>` (≤ 64 KB) to that
  intake as headers and drops the query string. Slack needs a second path (below).
- Everything the Telegram block built: the secure key form with its own handoff kind (`purpose`), the coworker
  launcher, "which turns answer" by input hashes (`src/telegram/turns.ts`), interaction → buttons model
  (`src/telegram/prompts.ts`), file upload into the task's project (`src/telegram/attach.ts`), untrusted text fence
  (`src/routines/orca/quoted-text-fence.ts`, already copied from Orca), reassignment rechecks, hourly limits in the
  database.

## Design

### Shape

A new module group `plugins/1ma-bots/src/slack/` beside `src/telegram/`. Pieces that are not tied to Telegram
(`turns.ts`, `prompts.ts`, `attach.ts`, the inputs-hash store) are moved to `src/chat/` in step 1 with no change of
behaviour (Telegram's tests must stay green unchanged), and both transports use them. No other refactor of the
released Telegram code.

- `api.ts` — a small Web API client over `fetch` (form-encoded or JSON per method, `ok:false` → typed error with
  Slack's `error` code, 429 → `Retry-After`). Tokens are sent only in the `Authorization` header, never in a URL;
  every error text passes the token redactor. No dependency (Orca's and bb's example use plain fetch too).
- `intake.ts` — the HTTP handler at `/slack` (route below): signature check, `url_verification`, event dedupe by
  `event_id`, interaction payloads, OAuth callback. It writes each accepted event to the database and answers 200
  at once (Slack wants an answer within 3 seconds); a worker then handles queued events in order per conversation.
  A restart resumes the queue.
- `setup.ts` — config token rotation, manifest, app creation, install link, OAuth exchange, states, update, forget.
- `service.ts` — the router (who wrote, which conversation, what to do), conversations, delivery, approvals and
  questions, people and access requests, files. Pure decisions are unit-tested without network, as in Telegram.
- `markup.ts` — Slack text in (Orca's `slack-message-markup.ts`, MIT, copied with its notice and test) and out (below).
- `local-paths.ts` — Orca's `slack-local-paths.ts` + `slack-local-path-patterns.ts` (MIT, copied with notice and
  test): local file paths in an answer become the file name before the text leaves the server.
- `strings` — every text the bot writes to a person in Slack, Russian and English, picked from the person's Slack
  `locale` (`ru*` → Russian, else English). Listed below for the owner's approval.

### Gateway path (step 1)

`1ma-gateway` gets a second public path: `GET|POST /s/<slk_[0-9a-f]{16}>/<token 32–128 [A-Za-z0-9_-]>` →
`/api/v1/plugins/1ma-bots/http/slack` with headers `X-1ma-Slack` and `X-1ma-Token`; same 64 KB cap, same logs without
address or header. Unlike `/h/`, it keeps the query string (the OAuth callback carries `code` and `state`). The route
id and token are made per Slack app; the token is compared in constant time; an unknown route answers 404 at the
intake. The gateway is released with `node scripts/release-linux.mjs`; 1ma-bots with the Desktop release (it is built
in).

Consequence: Slack works on a 1ma server that the gateway reaches (today the owner's server). A 1ma without the
gateway gets a clear refusal from `bot_slack_connect` ("Slack needs the 1ma gateway on this server"); Socket Mode for
such machines is a later step.

### Connecting a coworker (step 1)

In the owner's own turn, in a task of the coworker (as Telegram):

1. The owner asks the coworker to connect Slack. The skill tells the agent to explain the three steps in Orca's
   words: open api.slack.com/apps, find "Your App Configuration Tokens" and choose Generate Token, pick the
   workspace, copy the **Refresh Token**. Then it calls `bot_slack_connect`, which opens the secure form (handoff
   kind `slack`, owner turn only).
2. `bot_slack_finish` (owner turn) reads and removes the form file and checks the token's shape (Orca's
   `slackConfigTokenKind`: `xoxe.xoxp-…` is the access token → "That is the Access Token. Copy the Refresh Token, the
   one next to it."; not `xoxe-…` → "That is not a configuration refresh token. It starts with xoxe-."). Then:
   - `tooling.tokens.rotate` with the refresh token → config token + new refresh token. The pair is stored per
     workspace in the plugin database (Orca keeps "its rotation" so later coworkers in the same workspace and
     manifest updates need no new paste). Every later use rotates again and stores the new pair before using it.
   - New route id and token for the gateway path; then `apps.manifest.create` with the manifest below. Stored per
     coworker: app id, client id, client secret, signing secret, route, state `created`, manifest revision.
   - The install link: `oauth_authorize_url` with our `redirect_uri` and a one-time `state` (random, 30 minutes,
     single use). The tool returns it; the agent tells the owner to open it and click Allow.
     Slack's refusal reasons are shown through Orca's sanitiser (`sanitizeSlackRefusalDetail`: control and bidi
     characters collapsed, `xox*`/`xapp`/`xwfp` tokens replaced, 500 characters) — commit 1383bddc1 shows why.
     Timeouts or an answer we could not read after `apps.manifest.create` was sent → state `uncertain` (Orca): the
     agent tells the owner to check api.slack.com/apps for an app with the coworker's name and delete it before trying
     again.
3. The owner clicks Allow. Slack sends the browser to `https://hooks.1ma.ai/s/<route>/<token>?code=…&state=…`. The
   intake checks `state`, calls `oauth.v2.access`, stores the bot token, `bot_user_id`, `team.id`, and the installing
   user (`authed_user.id`) as the **owner in Slack** — the counterpart of Telegram's pair code: the link exists only
   in the owner's 1ma task, for 30 minutes, once. A guest (`is_restricted`/`is_ultra_restricted`), a bot or a
   deactivated user cannot become the owner. The browser gets a short page "Connected" or what went wrong (texts
   below). State `installed`; the bot writes a greeting to the owner's DM in Slack.
4. `bot_slack_status` (any turn): workspace name, app name, state (`not_created`, `created`, `uncertain`,
   `grant_expired`, `installed`, `token_revoked`), the owner's Slack name, and in an owner-written turn the people.
   `bot_slack_disconnect` (owner turn): stops handling, forgets the bot token, secrets, owner, people and links; tasks
   stay. Removing does not delete the app in Slack (Orca: "Removing stops new work from Slack. It does not delete the
   app in Slack."); the agent tells the owner where to delete it. `bot_slack_forget_workspace` drops the stored config
   token pair.
5. `app_uninstalled` and `tokens_revoked` events, or `invalid_auth`/`token_revoked`/`account_inactive` from any call
   → state `token_revoked`, handling stops, the owner is told through the coworker's next task.

One Slack app per coworker; a coworker has at most one Slack workspace in this block.

Manifest (revision 1, written from Slack's docs since Orca's is private):

- `display_information`: name = coworker name (cut to Slack's limit), description = coworker role (cut).
- `features.bot_user`: `display_name` = coworker name, `always_online: true`; `features.app_home`: messages tab on,
  writable.
- `oauth_config.redirect_urls`: the route address. Bot scopes, all of this block at once so the owner installs once:
  `app_mentions:read`, `chat:write`, `im:history`, `im:read`, `im:write`, `channels:history`, `groups:history`,
  `users:read`, `files:read`, `files:write`, `reactions:write`. No `mpim` (Orca: group DMs never arrive).
- `settings.event_subscriptions`: request URL = route address; bot events `app_mention`, `message.im`,
  `message.channels`, `message.groups`, `app_uninstalled`, `tokens_revoked`. `settings.interactivity`: on, same URL.
  `socket_mode_enabled: false`, `org_deploy_enabled: false`, `token_rotation_enabled: false`.
- A later revision (new scopes or events) sets `update_needed`; `bot_slack_connect` then runs
  `apps.manifest.update` and, if Slack asks, returns a new install link (Orca's `updateNeeded`).

### Conversations (steps 1 and 4)

- Key: `<botId>:<team>:<channel>:dm` for a DM (Orca: a DM is one chat); `<botId>:<team>:<channel>:thread:<rootTs>`
  for a channel thread (Orca: one chat per thread). Built from Slack ids only, never from text.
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
- Which turns answer in Slack: the Telegram rule unchanged (input hashes, `src/chat/turns.ts`), with Slack inputs.
- Message to the agent (Orca's framing, adapted to our existing headers): a line naming the place (DM, public or
  private channel) and the writer (owner, or a person with access who is not the owner, with Slack's guest label),
  then the text; a person's text is fenced as theirs (`fenceQuotedText`), as in Telegram. Names are cut to letters,
  digits and ` .'_-`, 64 characters (Orca's `shownName`).
- Stale events after downtime: Slack retries for about an hour, so nothing older than that arrives; events older than
  24 h (DM) or 30 min (channel) are dropped as in Telegram.
- Limits as Telegram: a person other than the owner starts at most 30 turns an hour per coworker; text over 8,000
  characters is cut with a note to the agent.
- Messages from bots (`bot_id` set, the bot's own posts, message subtypes other than plain messages and file shares)
  are ignored.

### Replies (step 1)

- On `thread.idle` of a linked task, for a Slack turn: `lastAssistantText` with local paths redacted, posted in the
  DM or in the thread (`thread_ts`) as a Block Kit `markdown` block (Slack renders standard Markdown in it, so no
  conversion is needed) with the same text as plain `text` fallback. Slack limits a message's markdown to 12,000
  characters: longer answers are split on paragraph or line boundaries, never inside a code fence or a surrogate
  pair; more than 3 parts → one `.md` file upload (Telegram's rule). If the `markdown` block is refused by Slack at
  build time in the fake or in Slack's docs check, the fallback is `slackify-markdown` (MIT) to mrkdwn; step 1
  settles it.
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
  signed `block_actions` payload: the presser's Slack id is checked against the owner / people with access before
  anything is resolved. The message is then updated ("✓ Allowed by <name>", "✗ Denied by <name>", "Answered in
  1ma") through `chat.update`. Unknown or used ids → ephemeral "This request is no longer open".

### People and access requests (step 3)

- Owner: the installer. Approves, answers, adds and removes people.
- The owner adds people from 1ma: in an owner-written turn the agent calls `bot_slack_people` with `search <name>`
  (over `users.list`, full members, guests and people from other organisations labelled; "not everyone is listed,
  search by name" when the list is cut, Orca), then `add <user id>` / `remove <user id>` / `list`. A removal ends the
  person's conversations and takes the buttons off their open questions, as in Telegram.
- A person without access who writes to the bot (DM or mention in a channel) gets a private note (ephemeral in a
  channel, a normal message in the DM) with a "Request access" button — once an hour per person. A press sends the
  owner a DM: "<real name> (@handle) asks to talk to <coworker>." [Allow] [Decline]. Identity is the Slack user id
  from the signed payload; the handle is shown but never trusted (Orca). Allow adds the person and tells them;
  Decline tells them nothing more. A request expires after 7 days; one open request per person.
- Nothing a person without access writes reaches a task, except as labelled context of a thread the bot is in.
- People's text is fenced as untrusted, and the hourly limits are counted in the database, as in Telegram.

### Files (step 5)

As in Telegram: files of a message (`files[]` in a `message` with subtype `file_share`, or in an `app_mention`) are
downloaded on arrival with the bot token from `url_private_download`, only over https from `files.slack.com`;
redirects are followed by hand and each hop must stay on a Slack file host, or the token is not sent; an HTML answer
(a login page) or a size that differs from `files.info` is a failure. Limit 30 MB per file (under 1ma's 35 MB upload
limit). Then the Telegram path: upload into the task's project, sanitised names and types, `localImage`/`localFile`
items after the text, notice to the sender once for a file that is too big or could not be fetched.

### Storage (plugin database, append-only migrations)

`slack_workspaces` (team, name, config token pair, rotated at), `slack_apps` (coworker, team, app id, client id,
client secret, signing secret, route id, route token, bot token, bot user, owner user, state, manifest revision,
install state + expiry), `slack_people`, `slack_conversations` (key → task, last message ts), `slack_events` (event
id, received at, payload until handled, handled mark), `slack_buttons` (id → task + interaction or access request),
`slack_access_requests`, `slack_muted_threads`, and the shared inputs/marks tables moved to `src/chat/`. Secrets are
never returned by a tool, written to logs, prompts or task text (same marker test as Telegram).

### Bot texts for the owner's approval (Russian / English)

Shown to the owner as a mockup with a question card before the step that uses them (shared rules §7). Texts that
Telegram already has (approvals, questions, limits, failures, file notices except their platform word) keep their
approved wording. New for Slack:

| Where                           | Russian                                                                        | English                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| Browser after Allow             | «Готово: <имя> подключён к Slack. Можно закрыть страницу и вернуться в 1ma.»   | "Done: <name> is connected to Slack. You can close this page and go back to 1ma." |
| Browser, link expired or used   | «Ссылка устарела. Попросите <имя> в 1ma дать новую.»                           | "This link has expired. Ask <name> in 1ma for a new one."                         |
| Browser, a guest or bot clicked | «Подключить может только участник рабочего пространства, не гость.»            | "Only a full member of the workspace can connect it, not a guest."                |
| Greeting to the owner's DM      | «Привет! Я <имя>. Пишите мне здесь или упомяните меня в канале.»               | "Hi! I'm <name>. Write to me here or mention me in a channel."                    |
| Note to a person without access | «Мне могут писать только люди, которых добавил <владелец>.» [Запросить доступ] | "Only people <owner> added can ask me." [Request access]                          |
| After the press                 | «Запрос отправлен <владелец>.»                                                 | "Request sent to <owner>."                                                        |
| Owner's DM                      | «<имя> (@ник) просит доступ к <коворкер>.» [Разрешить] [Отклонить]             | "<name> (@handle) asks to talk to <coworker>." [Allow] [Decline]                  |
| To the person when allowed      | «<владелец> дал вам доступ. Пишите.»                                           | "<owner> gave you access. Go ahead."                                              |
| File over the limit             | «Файл больше 30 МБ: 1ma принимает файлы до 30 МБ. Пришлите ссылку на него.»    | "The file is over 30 MB: 1ma takes files up to 30 MB. Send a link to it instead." |

The app's description in Slack is the coworker's role as the owner wrote it.

## Order of work (one PR each, review and release per PR)

1. Gateway path; `src/chat/` move; connect (config token, manifest, install link, OAuth callback, states, status,
   disconnect, forget); DM conversations with the owner; replies (markdown block, chunks, file for long answers,
   path redaction); 👀/✅; send tool; skill text.
2. Approvals and questions as buttons.
3. People: search, add, remove, list; "Request access"; untrusted fence and limits for people.
4. Channels: mentions, threads, follow-ups without mention, leave thread, earlier thread messages.
5. Files in.

Each PR: `pnpm run check` and `pnpm run build` under heavy; unit tests with a fake Slack Web API in-process; a bots-e2e
case in GitHub Actions with the fake Slack (the server takes `E2E_SLACK_API_BASE` only when it is
`http://127.0.0.1:<port>`, as `E2E_TELEGRAM_API_BASE`) that sends signed events to the plugin's `/slack` route; GPT
Astra code review (high); merge; release. There is no live Slack check before the owner's own first connection (owner:
«без теста будем»); the plan names that as the remaining risk in each step's report.

### Tests that must exist (each seen red)

- Setup: access token pasted → the right hint, nothing sent; non-`xoxe-` refused; rotation stores the new pair before
  using it; create failure after sending → `uncertain`; refusal reason sanitised (token in Slack's error never shown);
  form file removed on every path; no secret in tool output, errors or logs (marker test).
- OAuth: wrong, used or expired `state` refused; a guest, bot or deactivated installer refused; the installer becomes
  the owner; a second callback for the same app does not change the owner.
- Intake: bad or old signature (over 5 minutes) → 401 and nothing stored; `url_verification` answered only with a
  valid signature; the same `event_id` (Slack retry) handled once; unknown route or token → 404; 200 before handling,
  and a restart handles what was stored.
- Router: a person without access never reaches a task; the owner's text not fenced, a person's fenced; bot messages
  and the bot's own posts ignored; stale events dropped; a moved task gets nothing.
- Delivery: only Slack turns answer (mixed dispatch either way sends nothing); split never inside a code fence or a
  surrogate pair; over 3 parts → one file; local paths redacted (Orca's tests copied).
- Approvals: a press by a person on an approval refused; a press by someone without access on a question refused;
  used id refused; answered in 1ma updates the message; an approval never goes to a channel.
- People: search, add, remove; removal ends conversations and closes their questions; request access once per hour;
  a request's Allow by anyone but the owner refused; expired request refused.
- Channels: mention starts a thread task; follow-up without mention reaches it; after leave, only a mention reaches
  it; earlier messages passed with labels and caps; two threads keep two tasks after a restart.
- Files: token never sent to a non-Slack host or after a redirect off Slack; HTML answer refused; over 30 MB not
  downloaded; sender told once.

## Not in this plan

- Socket Mode (for a 1ma without the gateway), Slack's agent surface (`agent_view`, `agents.sessions.setStatus`,
  streaming), slash commands (no `/new` in Slack: a DM is one conversation, as in Orca), group DMs.
- Setting the app's avatar (Slack has no API for it; the person can upload one in Slack).
- Sending files from the agent to Slack beyond the long-answer file, cards, scheduled posts, reactions as answers,
  Orca's mirror, hand-off and multi-machine features.
- Applying path redaction to Telegram replies (worth doing; a separate small PR after this block).
- Any change to bb.
