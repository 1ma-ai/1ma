# 1ma Cloud, block 1: ready bots for companies

19.12.2026. Status: «Приёмка» accepted by the owner on 19.12.2026 («ок», with point 6 added at their request);
its one GPT Astra review (round 1, 13 findings) answered in this revision. No server or purchase before gate B.
Risk paths: personal data (company staff talk to the bots), login and permissions (who may give a company bot work,
who approves), the release mechanism (updates of every company server), database changes (company records, key
storage).

## Приёмка

Что станет работать, как проверим, чем рискуем. Пункты 1–4 и 6 проверяются на выдуманной компании с тестовыми
сотрудниками, пункт 5 — на первой настоящей.

1. **Компания получает готового бота одной командой.** Вы или Суперагент из своей 1ma создаёте компанию: в Германии
   поднимается её отдельный сервер с её 1ma и готовым помощником команды. Ответственный в компании добавляет бота в
   свой Telegram и вводит ключ модели по защищённой ссылке. _Проверка:_ от команды до первого полезного ответа бота
   в Telegram — не больше 15 минут, без ручной работы на сервере.
2. **Бот работает круглосуточно и только для сотрудников.** Сотрудники пишут ему в личку и в общий чат; посторонний
   ответа не получает, но может попросить доступ. Действия наружу (письмо, запись в таблицу или CRM) — только после
   кнопки «Подтвердить» у того, кто попросил, или у ответственного. За задачи по расписанию решает только
   ответственный. Не выполнилась, не уложилась во время или не запустилась задача по расписанию — ответственный
   сразу получает сообщение в личку. _Проверка:_ три
   тестовых сотрудника и один посторонний; ночная задача по расписанию при выключенных компьютерах; письмо без
   кнопки не уходит; после перезагрузки сервера бот поднимается сам.
3. **Компании отделены друг от друга, ключи спрятаны.** Бот компании не видит файлов, переписки и ключей другой
   компании; ключ модели компании нигде не показывается — ни боту, ни в вашей 1ma. _Проверка:_ две тестовые
   компании; бот первой по прямой просьбе пытается достать данные второй и свой собственный ключ — отказ; ключа
   нет ни в чате, ни в журналах.
4. **Данные не теряются, обновления не ломают компании.** Каждую ночь копия данных каждой компании; новая версия
   1ma доходит до всех компаний одной командой, сначала до тестовой; если новая версия не поднялась, компания
   остаётся на старой. _Проверка:_ удаляем данные тестовой компании и восстанавливаем из копии; выкатываем
   намеренно сломанную версию — компании продолжают работать на прежней.
5. **Первый пилот.** Знакомая компания: её бот работает на открытых моделях по её ключу, бесплатно за публичный
   кейс. _Проверка:_ неделя работы; ответственный в компании подтверждает, что бот каждый день делал оговорённую
   работу без вашей ручной помощи.
6. **Серверы под присмотром: поломки чинятся, вы узнаёте сразу.** Каждую минуту проверяется каждая компания: жив ли
   сервер и бот, работает ли ключ модели, хватает ли места и памяти, сделана ли копия данных. Упавшее поднимается
   само. Если само не поднялось — через несколько минут вам уведомление от 1ma, а дежурный агент в вашей 1ma
   разбирается: перезапускает, возвращает прежнюю версию или готовит исправление кода через обычную проверку, потом
   пишет «починено» или что нужно от вас. Сторож стоит отдельно от серверов компаний и сообщит, даже если сервер
   выключился целиком. _Проверка:_ на тестовой компании роняем программу — поднимается сама, приходит уведомление и
   «починено»; выключаем сервер целиком — уведомление не позже чем через 5 минут; ломаем настройку — дежурный агент
   находит причину и чинит; в сообщениях об ошибках нет переписки сотрудников и ключей.

**Чем рискуем.** Открытые модели (DeepSeek, GLM, Kimi) слабее Claude в сложных задачах: бот может ошибаться чаще —
сравним их на тестовой компании до пилота. Закон о персональных данных страны пилота может требовать договора на
обработку и согласий — проверяем сейчас, до ответа настоящие данные не загружаем. Деньги: у каждой компании свой
небольшой сервер в Германии, около €6–9 в месяц (на пилот два: тестовая и настоящая), хранилище для копий около
€4 в месяц. Управление — на вашем сервере. Точные цены назову перед
покупкой. Агент спросит вас в 1ma перед покупкой или удалением сервера. Самое трудное — не дать боту добраться до ключей и токенов на его же
сервере: это проверяем отдельным опытом в самом начале. Ошибка в настройке может открыть чужой доступ — поэтому
отдельная проверка «посторонний не проходит» и ревью другой моделью. Объём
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
  In groups this includes everyone the company put in the group (owner, 19.12.2026).
- Autonomy: «Наружу — только по кнопке», «Кто попросил» (inside work alone. The person who asked or the
  responsible person confirms outward actions. Only the responsible person confirms scheduled actions).
- Servers: «Германия, ЕС». A server purchase is asked separately with its price.
- Not in this block: «Оплата картой и кабинет, Enterprise у клиента, Наши токены, Windows, телефон, установщик; в
  целом все из этого можем делать позже. Это не приоритет.»
- Workers: «все задачи делай на gpt astra, можешь даже параллельно запускать согласно правилам проекта.»
- Acceptance: «ок, еще важно тк мы управляем сервером держать его в рабочем состоянии. Может если приходят ошибки,
  то чинить их. И как-то получать их быстро, если вдруг что сломалось.» (point 6)
- Features: «так делают конкуренты? Если да - делаем. Если нет - не усложняй там, где можно не усложнять». The
  weekly report was dropped: competitors message at once on a failure and make reports only on request.

## What this changes

- `2026-11-25-1ma-cloud-and-teams.md`: its stage 1 (required sign-in of the desktop app, admission list, signed
  updates) and its order (personal app, then Connect, then company functions) give way to this block. Its stage 2
  ideas (an always-on machine for bots) are what this block builds first. That plan stays the record of the sign-in
  and update research for later blocks.
- Strategy of 15.12 (step order 6 → 1 → 2): the owner's new goal starts with step 2 (our server per client, with 2a
  keys hidden from the bot) in its bots-only form. Step 6 (sign-in, roles, journal) comes with the block that gives
  companies 1ma itself.
- The gateway stays one server per domain: company bots use Telegram long polling, so company servers need no public
  entry. Many companies behind hooks.1ma.ai comes with Slack and webhooks for companies, later.

## Shape

```
owner's 1ma ── 1ma-cloud plugin: CLI and agent tools, fleet status, on-call routine
   │  scoped controller token: typed operations only, no credentials
   ▼
owner's host, separate system account
   controller: hosting, DNS, backup and SSH credentials; desired state per company; release promotion
   five-server cap, seven-day restore window; watcher with alerts to the owner
   │  SSH to each company, forced command: typed operations only, health read every minute
   ▼
Germany: one small VM per company
┌────────────────────────────────────────────────────────────────────────────────┐
│ service user: 1ma server + plugins + ready-bot template, loopback only, sign-in │──▶ Telegram (long polling)
│   model proxy (holds the company's key, budget, usage ledger)                   │──▶ model provider
│ worker user: the agent; no access to 1ma data, tokens or the key; network to    │
│   the proxy and its own tool bridge only                                        │
│ health agent: checks every minute, restarts what fell, reports to the watcher   │
│ setup page: reachable from outside only while a key link is open                │
└────────────────────────────────────────────────────────────────────────────────┘
      │ nightly encrypted copy, matched snapshot before every update
      ▼
off-site backup store
```

- **One VM per company.** A separate kernel, disk, data and restart cycle per company is the simplest strong
  isolation; at this size containers on a shared host save little (R2: €6.40–8.99 a month per company for 4 vCPU,
  8 GB with IPv4). Inbound default-deny except SSH from the controller and, while a key link is open, HTTPS to the
  setup page; 1ma listens on loopback only with sign-in enforced, and an anonymous request to its API or socket
  fails (checked after every start).
- **Bundle.** Every company runs the 1ma server release that passed CI (patch 0008's `1ma-server-<v>.tgz`) with the
  1ma plugins and pinned provider CLIs, checksummed and attested in GitHub Actions. In-app, plugin and provider
  self-updates are off; a company server installs only a release the controller verified and promoted.
- **Worker apart from the service.** The model-driven agent runs as its own user without the service's home,
  plugin databases, channel tokens, owner credentials or cloud metadata, and reaches only the model proxy and its
  own tool bridge. Prompts are not a boundary; this is. Proven first by a spike with sentinel secrets.
- **Controller apart from the owner's agents.** Owner decision, 19.12.2026. A separate system account on the
  owner's server holds the hosting, DNS, backup and SSH credentials and the controller database. Agents run
  without sudo. The installer fills the owner's plugin settings with a loopback URL and a scoped token.
  Before buying or deleting, the agent asks the owner in 1ma, naming the company, size and monthly price.
  This is an ordinary question. The controller enforces a five-server cap, one purchase per request ID and a
  fresh price check. Delete powers the VM off. Restore can bring it back for seven days before final removal.
  Every release path requires a verified, promoted release. Desired state includes the release, managed
  settings and template version.
- **Models.** The company's own API key for an open model (Claude and ChatGPT subscriptions are a later block). The
  worker gets a proxy key valid on its own VM; the vendor key lives only in the proxy. The proxy reserves budget
  before each call, stops at the monthly limit and keeps the usage ledger. No fallback to the
  owner's accounts.
- **Key link.** Sent by the bot only into the enrolled responsible person's private chat, single-use, short expiry.
  While it is open, a hardened HTTPS listener on the company VM answers only the setup path under one opaque name;
  1ma and the proxy stay unreachable from outside. The page shows which company it is for and returns only a status.
- **Ready-bot template.** A coworker package (instructions, memory seed, routines, approval rules, tool grants)
  installed on creation; re-applying a newer version keeps the company's approvals, people and conversations.
- **Telegram.** We create each company bot (owner's decision): the owner keeps a small pool of fresh bot tokens
  made in BotFather and entered through 1ma's secret form; the create command binds one to the new VM. The owner
  records the responsible person's phone number at creation; the enrollment code works only for the account that
  shares that same number as its own Telegram contact, so a forwarded code is useless to anyone else. The
  responsible person then adds staff, answers access requests and presses «Подтвердить». One poller per bot token at
  any time: updates and restores fence the old instance first.
- **Who hears a reply.** Owner’s decision (19.12.2026): «все ок, только думаю это лишнее писать в личку, если в руппе посторонний. Как это у конкурентов? мне кажется не нужно усложнять. Бот может как вариант не принимать особщения и задачи от постороннего.»
  Later that day the owner decided: «давай тоже не усложнять с "кому отвечать", а кому нет. Мне кажется собственник просто добавляет сам в группу или канал и все в этой гурппе могут общатсья с ботом. Давай не усложнять. Поэтому давай как у всех - компания сама решает, в какие группы добавить бота»
  Risk: everyone in a group the company added the bot to can use it and see its replies. An outward action waits for a button press by the person who asked or by the responsible person (owner, 19.12.2026). The company budget caps spend (WP3).
- **Outward actions.** A bot never holds write credentials of outside systems. Each allowed outward action is a tool
  that shows the exact payload and destination in the requesting chat. Only the person who asked or the current
  responsible person can confirm or decline. Routines ask only the responsible person in private. The first valid
  decision within 24 hours binds the bot, requester, approver, destination and payload digest. Only «Подтвердить»
  releases a write. Credentials stay with the plugin.
- **Watch and repair.** A health agent on each VM checks every minute (server, poll age, proxy and key, budget,
  memory and OOM, disk, backup age), restarts what fell, within a cap, and writes a status without names or text.
  The watcher on the owner’s server reads that status over SSH every minute (company VMs never connect to the
  owner's host). A status older than three minutes counts as red, so a stopped health agent alerts too. The watcher
  alerts after three failed reads or a red check: a 1ma notification straight to the owner, and a hook to the
  owner's 1ma where an on-call routine
  starts an agent with the typed operations, including restoring managed settings to the desired state. It fixes
  what the operations can fix, opens a PR for a code fix (normal review and release), and reports «fixed» after a
  fresh green check, or what it needs from the owner. Alerts carry no conversation text, names or keys.
- **Backups and updates.** A nightly encrypted copy of each company's data off the VM, taken while the bot runs:
  each database is consistent on its own, different databases may differ by moments. Before an update the bot stops
  taking work, a matched snapshot of all data is taken, then the new release migrates; if it fails readiness, the
  snapshot and the old release come back. After any restore the bot reopens held: the responsible person confirms
  the staff list again, and outward actions since the copy are listed, not repeated.

## Work packages

Each package except 13 is one PR by a GPT Astra worker (child task, `astra` family resolved at start, reasoning
high on risk paths) from a brief file; at most three run at once, and packages that change the same files never run
at the same time. Each PR passes `pnpm run check` and `pnpm run build` (under heavy) and its CI; anything that starts
a 1ma server, a VM or a sandbox is tested only in GitHub Actions.

| WP  | Goal                                                                                                                                                                                                 | Main files                                                        | Proven by                                                                                                                                                                                                                                                                                                                                                                                              | Size | After   |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---- | ------- |
| 1   | Company bundle: server release + plugins + pinned provider CLIs, self-updates off, sign-in enforced, checksum and attestation                                                                        | `.github/workflows/`, new `cloud/bundle/`                         | CI starts the bundle on a clean runner: anonymous API and socket refused, plugin routes checked, a coworker answers through a fake Telegram; a tampered or unattested bundle is refused                                                                                                                                                                                                                | M    | —       |
| 2   | Worker apart from the service: spike, then the launcher and system profile                                                                                                                           | new `cloud/worker/`, provider launch config                       | CI: the agent asked to read sentinel tokens, plugin databases, the owner credential or the 1ma API gets nothing; its tools still work                                                                                                                                                                                                                                                                  | L    | —       |
| 3   | Model proxy and key link: proxy with budget and ledger, setup page with its temporary outside route                                                                                                  | new `cloud/proxy/`, `cloud/setup/`                                | CI with the production firewall rules: the page answers from outside only on its path and only while the link is valid; 1ma and the proxy stay unreachable before, during and after; the link opens only for the person it was issued to, works once, expires; the key never appears in task text, logs or tool output; the limit stops calls before they go out                                       | L    | 1       |
| 4   | Controller and company servers under a separate system account on the owner's host, plus the 1ma Cloud plugin                                                                                        | new `cloud/controller/`, `cloud/provision/`, `plugins/1ma-cloud/` | Fake hosting proves the cap, price recheck, one VM per request including lost responses, power-off and seven-day restore before permanent deletion. CI checks credential and database isolation, scoped operations, firewall, users and worker limits.                                                                                                                                                 | L    | 1       |
| 5   | Typed operations: status, redacted diagnostics, restart, pause, resume, restore managed settings, change of the responsible person; audit; the owner's access to a company's 1ma                     | `cloud/controller/`, `cloud/fleet/`, `plugins/1ma-cloud/`         | tests: an operation outside the set is refused; diagnostics carry no message text; one company's key cannot act on another; a forward-only session without the company's 1ma sign-in gets nothing                                                                                                                                                                                                      | M    | 4       |
| 6   | Ready-bot template, responsible person and audience: package export and import, team-assistant template, enrollment bound to the recorded phone, group-wide requests, non-interactive Telegram setup | `plugins/1ma-bots`                                                | tests: import into an empty company gives the same coworker, routines and rules; re-import keeps people and approvals; a wrong account with a valid code first, then the intended person: only the latter enrolls and gets approvals; a non-staff member gets an answer in an owner-added group, a group added by anyone else receives no reply; the token never reaches a task                        | M    | —       |
| 7   | Outward actions only by button                                                                                                                                                                       | `plugins/1ma-bots`                                                | tests with a recording connector: zero writes for another member, a revoked approver, changed payload or destination, expiry or replay. Exactly one write as shown for the requester or current responsible person, named on the card. Only the responsible person confirms a routine in private. No credentials in tool results, tasks or logs                                                        | L    | 6       |
| 8   | Immediate failure messages to the responsible person                                                                                                                                                 | `plugins/1ma-bots` (routines)                                     | tests: the final failure, timeout and missed run of a scheduled task each send one private message at once; none while a retry is still possible                                                                                                                                                                                                                                                       | S    | 6       |
| 9   | One-command company: create binds a fresh bot token from the pool, starts the poller, issues the enrollment, sends the key link after enrollment                                                     | `plugins/1ma-cloud/`, `cloud/controller/`                         | CI with fake hosting and Telegram: from the command with an unconnected token to a useful reply, customer steps included, with no operator step on the VM                                                                                                                                                                                                                                              | M    | 3, 5, 6 |
| 10  | Watch and repair: health agent, watcher, owner alerts, on-call routine                                                                                                                               | `cloud/health/`, `cloud/controller/`, `plugins/1ma-cloud/`        | CI: a killed server restarts and reports «fixed»; a silent VM and a stopped health agent behind a working SSH each alert within 5 minutes; a broken managed setting is diagnosed, restored and confirmed by a fresh green check; alert text has no conversation or key                                                                                                                                 | L    | 5       |
| 11  | Backups, restore, staged updates, apply release and roll back                                                                                                                                        | `cloud/backup/`, `cloud/rollout/`, `cloud/controller/`            | CI: restore on a fresh VM with no outward effects; a release failing after its migration returns to the snapshot and the old release serving the last pre-update record; a person removed after the copy stays out until the responsible person confirms the list; a delivered action is not repeated; one poller after every step; an unverified or unpromoted release is refused on every apply path | M    | 5       |
| 12  | Test company on real hosting, then the pilot runbook                                                                                                                                                 | `.github/workflows/`, `docs/runbooks/cloud-pilot.md`              | gate B below: points 1–4 and 6 pass on the test company, the 15 minutes timed from a fresh command; memory and spend recorded                                                                                                                                                                                                                                                                          | M    | 1–11    |
| 13  | Pilot week (coordinator, not a PR)                                                                                                                                                                   | —                                                                 | gate C below, then a week of the agreed daily job on the company's own key; the responsible person confirms it ran without operator help; company evidence kept private                                                                                                                                                                                                                                | —    | 12      |

Order: three lanes run side by side. Bots: 6 → 7 → 8 (all change `plugins/1ma-bots`). Cloud: 1 → 4 → 5 → 9 →
10 → 11 (4, 5, 9, 10 and 11 change `plugins/1ma-cloud` and the controller). Separate: 2 from the start, 3 after 1.
First wave 1, 2 and 6; then 3, 4 and 7. 12 waits for all, 13 for 12. Proven open-source parts are copied, not
invented: a model proxy with virtual keys and budgets (LiteLLM, pinned by hash, or a small own proxy if its
footprint fails), restic for backups, a polling watcher (as Uptime Kuma does), Kamal's limited
batches for rollout.

## Gates

- **A. Simulation.** Every package's checks pass in GitHub Actions with fake hosting, Telegram and model. Merging
  packages proves only this.
- **B. Test company on real hosting.** The owner opens the hosting account and the backup store after
  seeing the prices, then supplies credentials directly to the controller installer. Package 12 then runs points
  1–4 and 6 with made-up data; the chosen open models are compared on its tasks.
- **C. Real pilot.** The owner approves the spend; the pilot's data-processing terms, model vendor confirmation and
  any required screening for its country are done; the job is agreed with the company. Only then real data.

## Review and landing

- Each worker PR is reviewed by the coordinator (Claude Opus, high reasoning on risk paths): per shared rules §5 the
  coordinator's read of a GPT worker's change from a Claude brief is the cross-family review. Findings are scored by
  §5; the coordinator merges with `gh pr merge <n> --merge --match-head-commit <sha>` after green checks.
- Releases to the owner's server follow `node scripts/release-linux.mjs`; company servers get their first release
  only at gate B.

## Not in this block

Card payments and the cabinet with credits; Enterprise on a client's server, anonymizer, SSO; selling our own
tokens; Windows, phone, installer; the company's own customers talking to bots; employee sign-in and personal spaces
(next block); Slack, inbound webhooks and the multi-company gateway for company bots (after Telegram works for companies).

## Open questions (asked when they matter)

1. The pilot's first job package, chosen with the pilot company from what data it can show.
2. Hosting provider and VM size with prices, before gate B (Hetzner recommended for its API and provisioning speed;
   Contabo is cheaper).
3. Which company runs the first real pilot: the legal checks of gate C differ by country and take time.
