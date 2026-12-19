# Telegram: a person without access asks the owner for it

Status: plan, GPT Astra review round 1 answered (below). Branch `bb/telegram-access`. Risk paths: permissions (who may give a coworker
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
   [Request access] (callback data `q:<pairing>`, where `<pairing>` is the first 16 hex characters of
   SHA-256 over the bot id, the owner's Telegram id and the bot's `connected_at`). <owner> is the owner's Telegram name
   as the bot knows it. Nothing the stranger writes reaches a task, as today. If this person has a request whose owner
   message was delivered, or a request declined less than 7 days ago (counted from the decline), the note goes without
   the button (a declined person cannot make the owner answer again and again).
2. **Press.** Identity is `callback_query.from.id`, which Telegram fills; names and usernames are shown, never trusted.
   The press counts only when it comes from that person's own private chat with the bot (`query.message.chat.id ===
query.from.id`), the bot has an owner, the presser is not the owner and not an added person, and `<pairing>` matches
   the current pairing. A note from before the bot was paired again (a new token, maybe a new owner) therefore never
   sends anything to the current owner: its press gets the `closed` toast and the button is taken off. Otherwise the
   press is answered with nothing done (`closed` toast for a known person).
   - The person's request is declined less than 7 days ago: `closed` toast, the button is taken off, nothing is sent.
     The same check sits in the write (below), so an older note's button cannot get around it.
   - An open request of this person exists whose owner message was delivered: the toast says "Request sent to
     <owner>." and nothing else happens.
   - An open request exists whose owner message was not delivered (the send failed, or 1ma stopped between storing
     and sending): the owner message is sent now, as below. This is how a failed delivery is resumed.
   - The bot already sent the owner 10 requests in the last hour (a `telegram_marks` count): the toast is the
     existing "Too many messages this hour. Try again later." and nothing is sent. This holds for a new request and
     for an undelivered one sent again alike.
   - Telegram reports the person's forwarded messages hidden (`getChat`, `has_private_forwards`): the link would not
     open their account in the owner's chat, so nothing goes to the owner and the toast says "Telegram hides your
     account from <owner>. Ask <owner> to add you." (owner's choice, 19.12.2026): the owner can add them with `/add`
     from the owner's own contacts.
   - Otherwise a request is stored (below) with no owner message yet, and the owner gets a message in the owner's
     language: "<name> (@handle) asks to talk to <coworker>. They will be able to give it tasks, and it works with all
     its access: files, keys, internet." [Allow] [Decline] (callback data `ga:<id>` / `gd:<id>`, id 16 hex characters).
     `(@handle)` is left out when the person has no username. `<name>` is a link to the person's own account
     (`<a href="tg://user?id=<id>">`, which Telegram resolves because the person has written to the bot), so the owner
     can open the exact account Allow would add; two accounts with the same name and handle text are told apart by
     it. The visible text stays the approved one.
   - Telegram's answer must link the very account: a `text_mention` entity with the person's id. A handle is no proof
     (it can be changed or passed to someone else between the request and Allow). Otherwise the owner message is
     deleted, the unsent request goes, it still counts toward the hourly limit, and the person gets the same toast:
     Allow never acts on a message that does not link the account it would add.
   - Only after Telegram accepted the owner message: its message id and text are stored on the request, the hourly
     count goes up, the note's message is edited to the note text plus "Request sent to <owner>." with no button, and
     the toast says the same. If the send fails, nothing is confirmed to the person: a passing error makes polling
     try the same press again (updates of a bot are handled one at a time), a lasting one (the owner blocked the bot)
     leaves the request undelivered, and the person's next press tries again. A message sent whose id was not stored
     (1ma stopped in between) has buttons that answer `closed`, because Allow and Decline match the stored message id:
     exactly one owner message can act on a request.
3. **Owner's answer.** Only the owner, only in the owner's own chat, only on the message that carries this request,
   only for a request of the bot the press came to.
   - Allow: in one transaction the request is checked (still open, not expired, made under this owner, this message)
     and the person is added exactly as `/add` adds them (`addPerson`, fenced on the owner), which deletes the request
     row (point 5). The owner's message keeps its stored text and loses its buttons, with the existing "✓ Allowed by
     <owner>" line. The person gets, in their language, "<owner> gave you access. Go ahead."
   - Decline: the request becomes declined with its decision time; the owner's message gets the existing "✗ Denied by
     <owner>" line and loses its buttons. The person is told nothing more.
   - A press on a request that is no longer open (answered, expired, its bot reconnected, the person already added
     through `/add`): toast "This request is no longer open." and the buttons are taken off that message. This
     includes a former owner pressing in their own chat after the bot was paired with someone else.
4. **Expiry.** A request is open for 7 days. After that it can no longer be allowed, and the person may ask again
   (from the next hourly note).
5. **Adding and removing a person ends their request.** `addPerson` (both `/add` and Allow) and `removePerson` delete
   the person's request row in the same transaction, open or declined. So an old owner message cannot add a person the
   owner added and then removed (its Allow finds no row: `closed`), a decline does not outlive an `/add`, and a person
   removed with `/people` is a stranger again who may ask again.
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
  owner_message_id INTEGER,     -- NULL until Telegram accepted the owner message
  owner_html TEXT,              -- that message's text, kept for the closing edit
  state TEXT NOT NULL,          -- open | declined
  created_at INTEGER NOT NULL,
  decided_at INTEGER,           -- when it was declined
  PRIMARY KEY (bot_id, tg_user_id)
);
```

One row per person and bot: a new request replaces a row that is open and expired (`created_at` older than 7 days) or
declined more than 7 days ago (`decided_at`), in the same statement that checks it (`INSERT … ON CONFLICT DO UPDATE …
WHERE`), so two presses at once make one request and no button gets around the decline. The row keeps only what the
owner's message shows (name, username, language and that text), and goes with the bot, with `/add` and with removal.
The closing edits of the owner's message use the stored `owner_html`, because a callback carries only the chat and
message id; a rename of the coworker or a change of the owner's language meanwhile does not change it.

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
- Press from the stranger's own chat: one owner message with the person's name linked to `tg://user?id=<their id>`,
  handle and the disclosure; the note loses its button; a second press makes no second owner message.
- Two different ids with the same name and handle text: each owner message links the id that its Allow adds.
- Press from another chat, by the owner, by an added person, with forged callback data: nothing stored, nothing sent.
- Press on a note from before the bot was paired again with another owner: no row, nothing sent to the new owner,
  `closed`; a fresh note's press works.
- The owner message fails with a passing error: nothing confirmed; the retried press sends exactly one owner
  message, and only it acts. A lasting failure leaves the request undelivered; the next note has the button and the
  next press delivers. A stored request without a message id (1ma stopped) is delivered on the next press, and an
  owner message whose id was never stored answers `closed`.
- Allow by the owner adds the person (they can then write and their turn starts), tells them, edits the owner's
  message; a second Allow or a Decline after it answers `closed`.
- Allow pressed by anyone but the owner, or outside the owner's chat, or on another message: refused.
- Allow after 7 days: refused, buttons taken off; the person can ask again.
- Allow after the bot was reconnected (new token, new owner): refused, no person added.
- Decline: no person, nothing sent to the stranger; their next note has no button for 7 days from the decline; after
  that it has one. A request made on day 0 and declined on day 6 cannot be renewed before day 13, neither from a new
  note nor from an older note's button.
- The eleventh request in an hour gets `overLimit` and no owner message.
- A person removed with `/people` gets the note with the button again and can ask.
- Request, then `/add`, then removal: the old Allow answers `closed` and adds no one; a fresh request works.
  The same after decline, then `/add`, then removal.
- Two presses at once make one request (store test).
- Forgetting the coworker deletes its requests (store test).

## Out of scope

Groups (point 6); Slack's own request flow (Slack step 3 builds it with the same rules); showing requests in 1ma's
panel (the bot section of the Info panel, later, with its own mockup).

## Review round 1 (GPT Astra, 19.12.2026)

Report: thread storage `review-tg-access-plan-astra.md`. Scores are reviewer's / mine (frequency × severity).

1. Old note reaches a new owner: 1×9 / 1×9 — rare (a bot paired again while a stranger keeps an old note), but a
   person's name and handle go to someone they did not ask; risk path with severity 9: fixed (note bound to the
   pairing).
2. Same name and handle for two accounts: 2×10 / 2×10 — needs someone copying a colleague's name, and Allow then gives
   that account access: fixed (the name links to the exact account).
3. Failed owner message leaves a dead request: 3×6 / 3×5 = 15 — a Telegram outage or restart at that moment; the
   person waits a week: fixed (undelivered until accepted, resumed on the next press).
4. Late decline shortens the cooldown: 3×5 / 3×4 = 12 — below 15, but the plan itself promises 7 days from the
   decline, so the data model is corrected to keep that requirement (`decided_at`, checked in the write).
5. Manual add and removal leave an old request: 2×9 / 2×9 — removed access could come back from an old button:
   fixed (add and removal delete the request).

To state (closing edits after a rename or language change): answered in "Data" (`owner_html`).

## Code review round 1 (GPT Astra, 19.12.2026)

Report: thread storage `review-tg-access-pr-astra.md`. Scores are reviewer's / mine (frequency × severity).

1. Owner message without a usable account link: 2×10 / 2×10 — Telegram drops a `tg://user` link when the person hides
   forwarded messages (Bot API, formatting options), so an impostor with a colleague's name and no username could be
   allowed unseen; risk path with severity 10: fixed (`getChat` check before sending, entity check on Telegram's
   answer, Allow only on a message that links the account). Test: "never lets the owner allow an account its message
   cannot link", seen red with the entity check removed.
2. A decision on one bot changes another: 1×9 / 1×9 — needs forged callback data from the owner's own account; risk
   path with severity 9: fixed (bot id in both SQL predicates). Test: "keeps an answer to the bot whose owner message
   it came on", seen red without the predicate.
3. Undelivered requests skip the hourly limit: 2×4 / 2×4 — below 15, but it breaks the written limit in this plan,
   which always blocks: fixed (the limit is checked before any send). Test: "counts a request sent again after a
   failed delivery against the hourly limit", seen red with the old check.

To state (former owner's old Allow): point 3 now says it gets `closed` and loses its buttons; test "closes a former
owner's Allow after the bot was paired again".

## Code review round 2 (GPT Astra, 19.12.2026)

Report: thread storage `review-tg-access-pr-astra-r2.md`. #2, #3 and the to-state line resolved.

1. Round 1 #1 not resolved: a `@handle` mention was accepted as proof, but a handle can change hands between the
   request and Allow, so the owner could open one account while Allow adds another: 1×10 / 1×10 — needs a handle
   change during an open request; risk path with severity 10: fixed (only a `text_mention` with the person's id
   counts; the `getChat` check runs for every requester; the toast is the owner's new choice). Test: "never lets the
   owner allow an account its message cannot link" now sends a handle-only message and Allow answers `closed`; seen
   red with the mention fallback put back.
   Evidence caveat on #2's test: its bot_b fixture now has a paired row with the same owner, so `addPerson` alone no
   longer refuses it; seen red without the grant predicate.
