# 1ma Cloud, block 1: ready bots for companies

19.12.2026. Status: «Приёмка» accepted by the owner on 19.12.2026 («ок», with point 6 added at their request);
waiting for the plan's one GPT Astra review. No product code, server or purchase before it. Risk paths: personal
data (company staff talk to the bots), login and permissions (who may give a company bot work, who approves), the
release mechanism (updates of every company server), database changes (company records, key storage).

## Приёмка

Что станет работать, как проверим, чем рискуем. Пункты 1–4 и 6 проверяются на выдуманной компании с тестовыми
сотрудниками, пункт 5 — на первой настоящей.

1. **Компания получает готового бота одной командой.** Вы или Суперагент из своей 1ma создаёте компанию: в Германии
   поднимается её отдельный сервер с её 1ma и готовым помощником команды. Ответственный в компании добавляет бота в
   свой Telegram и вводит ключ модели по защищённой ссылке. *Проверка:* от команды до первого полезного ответа бота
   в Telegram — не больше 15 минут, без ручной работы на сервере.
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
6. **Серверы под присмотром: поломки чинятся, вы узнаёте сразу.** Каждую минуту проверяется каждая компания: жив ли
   сервер и бот, работает ли ключ модели, хватает ли места и памяти, сделана ли копия данных. Упавшее поднимается
   само. Если само не поднялось — через несколько минут вам сообщение в Telegram, а дежурный агент в вашей 1ma
   разбирается: перезапускает, возвращает прежнюю версию или готовит исправление кода через обычную проверку, потом
   пишет «починено» или что нужно от вас. Сторож стоит отдельно от серверов компаний и сообщит, даже если сервер
   выключился целиком. *Проверка:* на тестовой компании роняем программу — поднимается сама, приходит сообщение и
   «починено»; выключаем сервер целиком — сообщение не позже чем через 5 минут; ломаем настройку — дежурный агент
   находит причину и чинит; в сообщениях об ошибках нет переписки сотрудников и ключей.

**Чем рискуем.** Открытые модели (DeepSeek, GLM, Kimi) слабее Claude в сложных задачах: бот может ошибаться чаще —
сравним их на тестовой компании до пилота. Закон о персональных данных страны пилота может требовать договора на
обработку и согласий — проверяем сейчас, до ответа настоящие данные не загружаем. Деньги: у каждой компании свой
небольшой сервер в Германии, около €6–9 в месяц (на пилот два: тестовая и настоящая), и хранилище для копий около
€4 в месяц; точные цены назову перед покупкой, покупаете и вводите доступы вы. Самое трудное — не дать боту
добраться до ключей и токенов на его же сервере: это проверяем отдельным опытом в самом начале. Ошибка в настройке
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
- Acceptance: «ок, еще важно тк мы управляем сервером держать его в рабочем состоянии. Может если приходят ошибки,
  то чинить их. И как-то получать их быстро, если вдруг что сломалось.» (point 6)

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
owner's 1ma ── 1ma-cloud plugin: create / list / pause / update / roll back, fleet status, on-call routine
   │  hosting API (token in plugin storage)        SSH, forced command per company, typed operations only
   ▼                                               ▼
Germany: one small VM per company
┌────────────────────────────────────────────────────────────────────────────────┐
│ service user: 1ma server + plugins + ready-bot template, loopback only, sign-in │──▶ Telegram (long polling)
│   model proxy (holds the company's key, budget, usage ledger)                   │──▶ model provider
│ worker user: the agent; no access to 1ma data, tokens or the key; network to    │
│   the proxy and its own tool bridge only                                        │
│ health agent: every minute → watcher; restarts what fell                        │
│ short-lived setup page (one opaque name, single-use key link)                   │
└────────────────────────────────────────────────────────────────────────────────┘
      │ nightly encrypted copy                    │ heartbeat
      ▼                                           ▼
off-site backup store                    watcher outside all company VMs ──▶ Telegram to the owner
                                                                        └──▶ hook → owner's on-call routine
```

- **One VM per company.** A separate kernel, disk, data and restart cycle per company is the simplest strong
  isolation; at this size containers on a shared host save little (R2: €6.40–8.99 a month per company for 4 vCPU,
  8 GB with IPv4). Inbound default-deny except operator SSH; 1ma listens on loopback only with sign-in enforced, and
  an anonymous request to its API or socket fails (checked after every start).
- **Bundle.** Every company runs the 1ma server release that passed CI (patch 0008's `1ma-server-<v>.tgz`) with the
  1ma plugins and pinned provider CLIs, checksummed and attested in GitHub Actions. In-app, plugin and provider
  self-updates are off; only the staged rollout changes versions.
- **Worker apart from the service.** The model-driven agent runs as its own user without the service's home,
  plugin databases, channel tokens, owner credentials or cloud metadata, and reaches only the model proxy and its
  own tool bridge. Prompts are not a boundary; this is. Proven first by a spike with sentinel secrets.
- **Models.** The company's own API key for an open model (Claude and ChatGPT subscriptions are a later block). The
  key comes in through a single-use HTTPS link and lives only in the proxy; the worker gets a proxy key valid on its
  own VM. The proxy reserves budget before each call, stops at the monthly limit and keeps the usage ledger for the
  weekly report. No fallback to the owner's accounts.
- **Ready-bot template.** A coworker package (instructions, memory seed, routines, approval rules, tool grants)
  installed on creation; re-applying a newer version keeps the company's approvals, people and conversations.
- **Telegram.** We create each company bot (owner's decision) and can hand it over to the company later. The
  company's responsible person pairs first and becomes the approver: adds staff, answers access requests, presses
  «Подтвердить». One poller per bot token at any time: updates and restores fence the old instance first.
- **Outward actions.** A bot never holds write credentials of outside systems. Each allowed outward action is a tool
  that sends the exact payload to the responsible person as a card and runs only after «Подтвердить», bound to that
  payload; credentials stay with the plugin.
- **Operator link.** The owner's 1ma reaches each company over SSH to a restricted account whose forced command runs
  only typed operations (status, diagnostics without message contents, restart, pause, resume, apply release, roll
  back, back up), each logged. The owner opens a company's 1ma through an on-demand SSH forward and the server
  switcher. Temporary for up to about twenty companies; beyond that an outbound check-in controller replaces it
  (R2 §4).
- **Watch and repair.** A health agent on each VM checks every minute (server, poll age, proxy and key, budget,
  memory and OOM, disk, queue age, missed runs, backup age, error counts with redacted codes), restarts what fell and
  sends a heartbeat. A watcher outside every company VM alerts after three missed heartbeats or a red check: a
  Telegram message straight to the owner, and a hook to the owner's 1ma where an on-call routine starts an agent
  with the fleet operations. It fixes what the operations can fix, opens a PR for a code fix (normal review and
  release), and reports «fixed» or what it needs from the owner. Alerts carry no conversation text, names or keys.
- **Backups and updates.** A nightly encrypted copy of each company's quiesced data off the VM, restore drills on a
  fresh VM; a staged update (test company, then the rest) with a health window and return to the previous release.

## Work packages

Each package is one PR by a GPT Astra worker (child task, `astra` family resolved at start, reasoning high on risk
paths) from a brief file; at most three run at once, and packages that change the same files never run at the same
time. Each PR passes `pnpm run check` and `pnpm run build` (under heavy) and its CI; anything that starts a 1ma
server, a VM or a sandbox is tested only in GitHub Actions. Real hosting is touched only at the pilot gate.

| WP  | Goal                                                                                                                                            | Main files                                              | Proven by                                                                                                                                                                 | Size | After |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ----- |
| 1   | Company bundle: server release + plugins + pinned provider CLIs, self-updates off, sign-in enforced, checksum and attestation                   | `.github/workflows/`, new `cloud/bundle/`               | CI starts the bundle on a clean runner: anonymous API and socket refused, plugin routes checked, a coworker answers through a fake Telegram                               | M    | —     |
| 2   | Worker apart from the service: spike, then the launcher and system profile                                                                      | new `cloud/worker/`, provider launch config             | CI: the agent asked to read sentinel tokens, plugin databases, the owner credential or the 1ma API gets nothing; its tools still work                                     | L    | —     |
| 3   | Model proxy and secure key link: proxy with budget and ledger, single-use setup page                                                            | new `cloud/proxy/`, `cloud/setup/`                      | tests: key never in task text, logs or tool output; limit stops calls before they go out; link works once and expires                                                     | L    | 1     |
| 4   | Company servers: hosting API adapter, cloud-init, firewall, systemd; `1ma-cloud` plugin with CLI and agent tools                                | new `plugins/1ma-cloud/`, `cloud/provision/`            | tests with a fake hosting API: lost create response gives one VM; delete needs the owner's confirmation; the hosting token never reaches a task                           | L    | 1     |
| 5   | Operator link: forced-command fleet operations, audit, on-demand forward for the owner                                                          | `plugins/1ma-cloud/`, `cloud/fleet/`                    | tests: an operation outside the typed set is refused; diagnostics carry no message text; one company's key cannot act on another                                          | M    | 4     |
| 6   | Ready-bot template and responsible person: export and import of a coworker package, team-assistant template, first pairing becomes the approver | `plugins/1ma-bots`                                      | tests: import into an empty company gives the same coworker, routines and rules; re-apply keeps people and approvals; outsiders get nothing                               | M    | —     |
| 7   | Outward actions only by button                                                                                                                  | `plugins/1ma-bots`                                      | tests: without «Подтвердить» nothing is sent; an old or changed payload is refused; a repeat press does not send twice                                                    | L    | 6     |
| 8   | Weekly report and missed-run alert to the responsible person                                                                                    | `plugins/1ma-bots` (routines)                           | tests: report lists done, failed and usage; a missed scheduled run alerts once                                                                                            | S    | 3, 7  |
| 9   | Watch and repair: health agent, outside watcher, owner alerts, on-call routine                                                                  | `cloud/health/`, `plugins/1ma-cloud/`                   | CI: killed server restarts and reports «fixed»; silent VM alerts within 5 minutes; alert text has no conversation or key                                                  | L    | 4, 5  |
| 10  | Backups, restore and staged updates                                                                                                             | `cloud/backup/`, `cloud/rollout/`, `plugins/1ma-cloud/` | CI: restore a deleted company on a fresh VM with no outward effects; a broken release stops the rollout and the company stays on the old one; one poller after every step | M    | 4, 5  |
| 11  | Synthetic company end to end, then the pilot runbook                                                                                            | `.github/workflows/`, `docs/runbooks/cloud-pilot.md`    | the checks of points 1–4 and 6 pass on the test company; memory and spend recorded                                                                                        | M    | all   |

Waves: 1, 2 and 6 first (different areas; 2 is the riskiest and starts as a spike); then 3, 4 and 7; then 5, 8 and
10; then 9 and 11. Packages 6, 7 and 8 touch `plugins/1ma-bots` and run one after another; 4, 5, 9 and 10 touch
`plugins/1ma-cloud` and run one after another. Proven open-source parts are copied, not invented: a model proxy with
virtual keys and budgets (LiteLLM, pinned by hash, or a small own proxy if its footprint fails), restic for backups,
a push-heartbeat watcher (Uptime Kuma or Healthchecks), Kamal's limited batches for rollout.

**Before the pilot (not code):** the owner opens the hosting account and the backup store after a card with prices
and enters their tokens through 1ma's secret form; the pilot's data-processing terms and model choice follow the
research on its country's rules; the test company runs a week with made-up data and the chosen open models are
compared on its tasks.

## Review and landing

- Each worker PR is reviewed by the coordinator (Claude Opus, high reasoning on risk paths): per shared rules §5 the
  coordinator's read of a GPT worker's change from a Claude brief is the cross-family review. Findings are scored by
  §5; the coordinator merges with `gh pr merge <n> --merge --match-head-commit <sha>` after green checks.
- Releases to the owner's server follow `node scripts/release-linux.mjs`; company servers get their first release
  only after packages 1, 2, 4 and 10 are merged.

## Not in this block

Card payments and the cabinet with credits; Enterprise on a client's server, anonymizer, SSO; selling our own
tokens; Windows, phone, installer; the company's own customers talking to bots; employee sign-in and personal spaces
(next block); Slack, webhooks and the multi-company gateway for company bots (after Telegram works for companies).

## Open questions (asked when they matter)

1. The pilot's first job package, chosen with the pilot company from what data it can show.
2. Hosting provider and VM size with prices, before WP 4's first real run (Hetzner recommended for its API and
   provisioning speed; Contabo is cheaper).
3. Where the outside watcher runs: on the existing EU gateway VPS if it fits, otherwise a small separate VM.
