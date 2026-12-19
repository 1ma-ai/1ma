# Telegram: a person without access asks the owner for it

Status: plan, before GPT Astra review. Branch `bb/telegram-access`. Risk paths: permissions (who may give a coworker
tasks), database changes (a new table), personal data (Telegram names of people who ask). One PR.

## Owner's decision (19.12.2026, verbatim)

«давай в телеграме допуск внешних сотрудинков сделаем как в слаке, чтобы они могли запросить. доступ а owner
подтвердит, тогда будет везде одинаково и правлиьно.»

So Telegram gets the access request the Slack plan (`2026-12-14-coworker-slack.md`, "People and access requests",
step 3) already describes, with the same texts the owner approved there on 14.12. Nothing else changes: the owner
still adds people with `/add` (Telegram's contact picker), lists and removes them with `/people`.

## Today

A direct message from someone who is neither the owner nor an added person gets, at most once an hour per chat,
"Only people the owner invited can write here." (`telegramText.stranger`) and nothing reaches a task. In a group, the
bot ignores anyone the owner did not add.

## Behaviour

1. **Note with a button.** A stranger's direct message gets, at most once an hour per chat (the existing `once` mark),
   the approved note in the stranger's language: "Only people <owner> added can ask me." with one button
   [Request access] (callback data `q`). <owner> is the owner's Telegram name as the bot knows it. Nothing the stranger
   writes reaches a task, as today. If this person has a request that is open, or declined less than 7 days ago, the
   note goes without the button (a declined person cannot make the owner answer again and again).
2. **Press.** Identity is `callback_query.from.id`, which Telegram fills; names and usernames are shown, never trusted.
   The press counts only when it comes from that person's own private chat with the bot (`query.message.chat.id ===
query.from.id`), the bot has an owner, the presser is not the owner and not an added person. Otherwise the press is
   answered with nothing done (`closed` toast for a known person).
   - An open request of this person exists: the toast says "Request sent to <owner>." and nothing else happens.
   - The bot already sent the owner 10 new requests in the last hour (a `telegram_marks` count): the toast is the
     existing "Too many messages this hour. Try again later." and no request is made.
   - Otherwise a request is stored (below), the note's message is edited to the note text plus "Request sent to
     <owner>." with no button, and the owner gets a message in the owner's language: "<name> (@handle) asks to talk to
     <coworker>. They will be able to give it tasks, and it works with all its access: files, keys, internet."
     [Allow] [Decline] (callback data `ga:<id>` / `gd:<id>`, id 16 hex characters). `(@handle)` is left out when the
     person has no username.
3. **Owner's answer.** Only the owner, only in the owner's own chat, only on the message that carries this request.
   - Allow: in one transaction the request is closed as granted (only if it is still open, not expired, and made under
     this owner) and the person is added exactly as `/add` adds them (`addPerson`, fenced on the owner). The owner's
     message keeps its text and loses its buttons, with the existing "✓ Allowed by <owner>" line. The person gets, in
     their language, "<owner> gave you access. Go ahead."
   - Decline: the request is closed as declined; the owner's message gets the existing "✗ Denied by <owner>" line and
     loses its buttons. The person is told nothing more.
   - A press on a request that is no longer open (answered, expired, its bot reconnected, the person already added
     through `/add`): toast "This request is no longer open." and the buttons are taken off that message.
4. **Expiry.** A request is open for 7 days. After that it can no longer be allowed, and the person may ask again
   (from the next hourly note).
5. **Later removal.** A person removed with `/people` is a stranger again and may ask again; their old request row does
   not block them.
6. **Groups: unchanged.** Telegram has no private messages inside a group, so a note there would be posted for
   everyone at every mention. A stranger in a group is still ignored; they can open the bot's chat and ask there.
7. **Owner reconnects or forgets the bot.** `connect()` and `forget()` already delete every per-bot table; the new
   table joins `TELEGRAM_BOT_TABLES`, so no request survives a new token or a deleted coworker. A request also stores
   the owner's Telegram id it was made under, and Allow checks it, so a request made before a change of owner can
   never add a person for the new one.

## Data

New migration appended to `MIGRATIONS` (no change to existing tables):

```sql
CREATE TABLE telegram_access_requests (
  bot_id TEXT NOT NULL,
  tg_user_id INTEGER NOT NULL,
  id TEXT NOT NULL UNIQUE,
  owner_tg_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  username TEXT,
  language TEXT NOT NULL DEFAULT '',
  owner_message_id INTEGER,
  state TEXT NOT NULL,          -- open | granted | declined
  created_at INTEGER NOT NULL,
  PRIMARY KEY (bot_id, tg_user_id)
);
```

One row per person and bot: a new request replaces a row that is granted, expired, or declined more than 7 days ago,
in the same statement that checks it (`INSERT … ON CONFLICT DO UPDATE … WHERE`), so two presses at once make one
request. The row keeps only what the owner's message shows (name, username, language), and goes with the bot.

## Texts

All approved by the owner for Slack on 14.12 (Slack plan, "Texts"), now in `telegramText` (en, ru):

| Where                           | Russian                                                                                                                                                              | English                                                                                                                                                       |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Note to a person without access | «Мне могут писать только люди, которых добавил <владелец>.» [Запросить доступ]                                                                                       | "Only people <owner> added can ask me." [Request access]                                                                                                      |
| After the press                 | «Запрос отправлен <владелец>.»                                                                                                                                       | "Request sent to <owner>."                                                                                                                                    |
| Owner's message                 | «<имя> (@ник) просит доступ к <коворкер>. Он сможет давать задачи, а <коворкер> работает со всеми своими доступами: файлы, ключи, интернет.» [Разрешить] [Отклонить] | "<name> (@handle) asks to talk to <coworker>. They will be able to give it tasks, and it works with all its access: files, keys, internet." [Allow] [Decline] |
| To the person when allowed      | «<владелец> дал вам доступ. Пишите.»                                                                                                                                 | "<owner> gave you access. Go ahead."                                                                                                                          |

The owner's buttons are new strings "Allow"/"Decline" («Разрешить»/«Отклонить»), as approved for requests (the
approvals' English "Deny" stays for approvals). Reused Telegram texts (approved 14.12): result lines `allowedBy`,
`deniedBy`; `closed`; `overLimit`. The old
`stranger` text is replaced by the note. The README and PLUGIN_OVERVIEW lines about who may write gain one sentence
("Anyone else can ask the owner for access from the bot's chat").

## Tests (unit, fake Telegram, each seen red)

- A stranger's message gets the note with the button once an hour; nothing reaches a task.
- Press from the stranger's own chat: one owner message with the person's id-derived name, handle and the disclosure;
  the note loses its button; a second press makes no second owner message.
- Press from another chat, by the owner, by an added person, with forged callback data: nothing stored, nothing sent.
- Allow by the owner adds the person (they can then write and their turn starts), tells them, edits the owner's
  message; a second Allow or a Decline after it answers `closed`.
- Allow pressed by anyone but the owner, or outside the owner's chat, or on another message: refused.
- Allow after 7 days: refused, buttons taken off; the person can ask again.
- Allow after the bot was reconnected (new token, new owner): refused, no person added.
- Decline: no person, nothing sent to the stranger; their next note has no button for 7 days; after that it has one.
- The eleventh request in an hour gets `overLimit` and no owner message.
- A person removed with `/people` gets the note with the button again and can ask.
- Two presses at once make one request (store test).
- Forgetting the coworker deletes its requests (store test).

## Out of scope

Groups (point 6); Slack's own request flow (Slack step 3 builds it with the same rules); showing requests in 1ma's
panel (the bot section of the Info panel, later, with its own mockup).
