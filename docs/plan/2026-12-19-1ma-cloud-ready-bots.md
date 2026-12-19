# 1ma Cloud, block 1: ready bots for companies

19.12.2026. Status: plan, waiting for the owner's «ок» on «Приёмка» and for its one GPT Astra review. No product
code, server or purchase before both. Risk paths: personal data (company staff talk to the bots), login and
permissions (who may give a company bot work, who approves), the release mechanism (updates of every company
server), database changes (company records, key storage).

## Приёмка

Что станет работать, как проверим, чем рискуем. Пункты 1–4 проверяются на выдуманной компании с тестовыми
сотрудниками, пункт 5 — на первой настоящей.

1. **Компания получает готового бота одной командой.** Вы или Суперагент из своей 1ma создаёте компанию: на нашем
   сервере в Германии поднимается её отдельная 1ma с готовым помощником команды. Ответственный в компании
   добавляет бота в свой Telegram и вводит ключ модели по защищённой ссылке. *Проверка:* от команды до первого
   полезного ответа бота в Telegram — не больше 15 минут, без ручной работы на сервере.
2. **Бот работает круглосуточно и только для сотрудников.** Сотрудники пишут ему в личку и в общий чат; посторонний
   ответа не получает, но может попросить доступ. Действия наружу (письмо, запись в таблицу или CRM) — только после
   кнопки «Подтвердить» у ответственного. Раз в неделю ответственный получает отчёт: что бот сделал, что не
   получилось, сколько ушло на модели; не выполнилась задача по расписанию — сообщение сразу. *Проверка:* три
   тестовых сотрудника и один посторонний; ночная задача по расписанию при выключенных компьютерах; письмо без
   кнопки не уходит; после перезагрузки сервера бот поднимается сам.
3. **Компании отделены друг от друга, ключи спрятаны.** Бот компании не видит файлов, переписки и ключей другой
   компании; ключ модели компании нигде не показывается — ни боту, ни в вашей 1ma. *Проверка:* две тестовые
   компании; бот первой по прямой просьбе пытается достать данные второй и свой собственный ключ — отказ; ключа
   нет ни в чате, ни в журналах.
4. **Данные не теряются, обновления не ломают компании.** Каждую ночь копия данных каждой компании; новая версия
   1ma доходит до всех компаний одной командой, сначала до тестовой; если новая версия не поднялась, компания
   остаётся на старой. *Проверка:* удаляем данные тестовой компании и восстанавливаем из копии; выкатываем
   намеренно сломанную версию — компании продолжают работать на прежней.
5. **Первый пилот.** Знакомая компания: её бот работает на открытых моделях по её ключу, бесплатно за публичный
   кейс. *Проверка:* неделя работы; ответственный в компании подтверждает, что бот каждый день делал оговорённую
   работу без вашей ручной помощи.

**Чем рискуем.** Открытые модели (DeepSeek, GLM, Kimi) слабее Claude в сложных задачах: бот может ошибаться чаще —
сравним их на тестовой компании до пилота. Закон о персональных данных страны пилота может требовать договора на
обработку и согласий — проверяем сейчас, до ответа настоящие данные не загружаем. Деньги: один сервер в Германии,
примерно €15–30 в месяц; точную цену назову перед покупкой, покупаете и вводите доступы вы. Ошибка в настройке
может открыть чужой доступ — поэтому отдельная проверка «посторонний не проходит» и ревью другой моделью. Объём
крупный (несколько недель работы агентов); первым заработает пункт 1.

## Owner's decisions (19.12.2026, verbatim)

- Goal: «Я бы хотел начать с готовых ботов по примеру виктор. Это логичный вход для компании. А после готовых ботов
  мы уже будем им внедртяь 1ma в их контур или на нашем. Поэтому я бы начал с готовых ботов для компаний.»
- When companies later get 1ma itself: «У каждого своё + общие боты» (each employee a closed space, shared company
  bots). The design below must not block it.
- Pilot: «Тестовая, потом знакомая» (a made-up company, then one real company, free for a public case).
- Setup: «Мы, клиент лишь добавляет бота» (the owner or the superagent creates the company and its bots; the client
  adds the bot to its Telegram and enters its model key by a secure link).
- Audience: «Только сотрудникам» (staff only; the company's own customers are out of scope).
- Autonomy: «Наружу — только по кнопке» (inside work alone; outward actions only after the responsible person's
  button).
- Servers: «Германия, ЕС». A server purchase is asked separately with its price.
- Not in this block: «Оплата картой и кабинет, Enterprise у клиента, Наши токены, Windows, телефон, установщик; в
  целом все из этого можем делать позже. Это не приоритет.»
- Workers: «все задачи делай на gpt astra, можешь даже параллельно запускать согласно правилам проекта.»

## What this changes

- `2026-11-25-1ma-cloud-and-teams.md`: its stage 1 (required sign-in of the desktop app, admission list, signed
  updates) and its order (personal app, then Connect, then company functions) give way to this block. Its stage 2
  ideas (an always-on machine for bots, one EU gateway) are what this block builds first. That plan stays the record
  of the sign-in and update research for later blocks.
- Strategy of 15.12 (step order 6 → 1 → 2): the owner's new goal starts with step 2 (our server per client) in its
  bots-only form. Step 6 (sign-in, roles, journal) comes with the block that gives companies 1ma itself.
- `2026-12-10-coworker-events.md` gateway: from one server per domain to many company servers behind it.

## Shape

```
owner's 1ma ──(operator link, never public)──┐
                                             ▼
             cloud host (Germany): one isolated container per company
             ┌──────────────────────────────────────────────────────────┐
             │ company A: 1ma server + 1ma plugins + ready-bot template  │──▶ Telegram (long polling)
             │   model proxy A (holds A's key, budget, usage)            │──▶ model provider
             │ company B: …                                              │
             └──────────────────────────────────────────────────────────┘
                  ▲ webhooks, Slack Allow page, secure key link
hooks.1ma.ai VPS (frps, SNI passthrough) ── path or name per company
```

- **One isolated 1ma per company.** bb has no users and its local API has no sign-in, so companies are separated by
  real containers: own filesystem, data volume, network namespace, memory, CPU and process limits, no access to the
  host or to each other, no public port. Later the same company gets employee sign-in and personal spaces on top.
- **Image.** The company container runs the same 1ma server release as the owner's Linux server (patch 0008's
  `1ma-server-<v>.tgz`), with the 1ma plugins built in and the provider CLIs the bots use. Built in GitHub Actions,
  so every company runs a release that passed CI.
- **Operator link.** The owner's 1ma reaches each company server over an authenticated private link, never over the
  open internet. Creating, listing, pausing, updating and opening a company are one command each (CLI and an agent
  tool, so the superagent can do it from a chat).
- **Ready-bot template.** A coworker package (instructions, memory seed, routines, approval rules) installed into a
  new company on creation. The first template is a team assistant; the pilot's job package (for example a daily
  shift summary from a read-only log) is chosen with the pilot company.
- **Telegram.** One Telegram bot per company bot. The company's responsible person pairs with it and becomes its
  owner in Telegram terms: the person who adds staff, answers access requests and presses «Подтвердить». The
  operator manages the bot in the company's 1ma.
- **Models.** The company's own API key for an open model (Claude and ChatGPT subscriptions are a later block).
  The key goes in through a one-time secure link and is held by a per-company model proxy outside the bot's reach;
  the bot gets only a proxy address valid inside its own company. The proxy counts usage for the weekly report and
  stops at the company's monthly limit.
- **Outward actions.** A bot never holds write credentials of outside systems. Each allowed outward action is a
  tool that sends the exact payload to the responsible person as a card and runs only after «Подтвердить»; the
  credentials stay with the plugin. A bot with no such tool can only work inside its chats and files.
- **Gateway.** hooks.1ma.ai carries webhooks, Slack's Allow page and the secure key link to the right company,
  keeping TLS end to end; the VPS still accepts only the configured names.
- **Backups and updates.** A nightly copy of each company's data volume off the host; a staged update (test company
  first, then the rest) with a health check and automatic return to the previous release.

## Work packages

Each package is one PR by a GPT Astra worker (child task, `gpt-astra` family resolved at start, reasoning high
for risk paths) from a brief file; at most three run at once, and packages that change the same files never run at
the same time. Each PR passes `pnpm run check` and `pnpm run build` (under heavy) and its CI; anything that starts a
1ma server or a container is tested only in GitHub Actions.

| WP | Goal | Main files | Proven by | Size | After |
| --- | --- | --- | --- | --- | --- |
| 1 | Company image: 1ma server release + plugins + provider CLIs, non-root, health check | new `cloud/image/`, CI workflow | CI builds the image, starts it, health check green, a coworker answers a test message through a fake Telegram | M | — |
| 2 | Company lifecycle: create, list, pause, resume, update, delete (with the owner's confirmation), limits per company | new `cloud/` scripts or a `1ma-cloud` plugin in the owner's 1ma | CI: two companies created, isolation probes (A cannot read B's volume, network or processes) fail as expected, delete refuses without confirmation | L | 1 |
| 3 | Operator link and agent tool: the owner's 1ma lists companies and opens one; the superagent can call create/list | same as 2 | CI: unauthenticated request to a company server refused; tool call creates a company in a test harness | M | 2 |
| 4 | Gateway for many companies: route per company, key-link path, VPS policy for several names | `plugins/1ma-gateway` | tests of the policy and routing; CI: two companies' hooks reach only their own server | M | 1 |
| 5 | Ready-bot template: export and import of a coworker package; team-assistant template; install on create | `plugins/1ma-bots` | tests: import into an empty company gives the same coworker, routines and rules; a broken package is refused whole | M | — |
| 6 | Company responsible person in Telegram: pairing by the company, access requests and approvals go to that person | `plugins/1ma-bots` (telegram) | tests: approvals reach only the responsible person; staff without access cannot trigger work | S | 5 |
| 7 | Secure key link and model proxy: one-time link, encrypted storage, proxy with usage and monthly limit, bot never sees the key | new plugin or `plugins/1ma-bots`, image | tests: key never in task text, logs or tool output; limit stops calls; link works once | L | 1, 4 |
| 8 | Outward actions only by button: action tool with exact payload card, credentials held by the plugin | `plugins/1ma-bots` | tests: without «Подтвердить» nothing is sent; an old or changed payload is refused; a repeat press does not send twice | L | 6 |
| 9 | Weekly report and missed-run alert to the responsible person | `plugins/1ma-bots` (routines) | tests: report lists done, failed and usage; a missed scheduled run alerts once | S | 6, 7 |
| 10 | Backups, restore and staged updates with automatic return | `cloud/` | CI: restore a deleted company from its copy; a broken release returns to the previous one | M | 2 |

Parallel groups: first 1, 5 and 4 (different areas); then 2, 6 and 7; then 3, 8 and 10; then 9. Packages 5, 6, 8
and 9 touch `plugins/1ma-bots`, so they run one after another.

**Before the pilot (not code):** the owner buys the cloud host after a card with its price; the pilot's
data-processing terms and model choice follow the research on its country's rules; the test company runs a week
with made-up data and the chosen open models are compared on its tasks.

## Review and landing

- Each worker PR is reviewed by the coordinator (Claude Opus, high reasoning on risk paths): per shared rules §5 the
  coordinator's read of a GPT worker's change from a Claude brief is the cross-family review. Findings are scored by
  §5; the coordinator merges with `gh pr merge <n> --merge --match-head-commit <sha>` after green checks.
- Releases to the owner's server follow `node scripts/release-linux.mjs`; the cloud host gets its first release only
  after packages 1, 2 and 10 are merged.

## Not in this block

Card payments and the cabinet with credits; Enterprise on a client's server, anonymizer, SSO; selling our own
tokens; Windows, phone, installer; the company's own customers talking to bots; employee sign-in and personal spaces
(next block); Slack for company bots (after Telegram works for companies).

## Open questions (asked when they matter)

1. Who owns each company's Telegram bot identity: the company (recommended, with assisted setup) or 1ma.
2. The pilot's first job package, chosen with the pilot company from what data it can show.
3. A server for the cloud host: provider and size, with price, before WP 10's first real run.
