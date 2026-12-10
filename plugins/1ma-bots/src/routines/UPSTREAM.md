# Источник

Файлы ниже скопированы без изменений из встроенного плагина `plugins/automations`
репозитория bb (https://github.com/get-bb/bb, MIT, Copyright (c) 2026 Michael Yong),
тег `desktop-v0.51.0`, коммит `2f766f523f448b2e2167a5cf8370448e1ab93406`
(«Prepare bb-app 0.51.0 (#8564)», 2026-12-02),
сняты 09.12.2026:

| Здесь                      | В bb                                                                                               |
| -------------------------- | -------------------------------------------------------------------------------------------------- |
| `schedule-helpers.ts`      | `plugins/automations/src/schedule-helpers.ts`                                                      |
| `retry-handoff.ts`         | `plugins/automations/src/retry-handoff.ts`                                                         |
| `schedule-helpers.test.ts` | блок `describe("schedule helpers")` из `plugins/automations/src/automations.test.ts` и его импорты |

Своих вспомогательных модулей они не импортируют; внешние зависимости —
`cron-parser` (^5.10.3, как у bb) и `zod`. У `retry-handoff.ts` в bb нет
отдельных тестов (его проверяет `server-harness.test.ts` через весь плагин),
поэтому его тесты в `retry-handoff.test.ts` написаны в 1ma.

Свой код 1ma — в остальных файлах этого каталога; эти три файла не правятся.

## Обновление на новый выпуск bb

1. Сравнить три файла с той же парой путей нового тега.
2. Перенести изменения одним коммитом «перенос апстрима», не смешивая с
   правками 1ma, и обновить здесь тег, коммит и дату.
3. Прогнать тесты плагина: `schedule.test.ts` и `scheduler.test.ts` проверяют
   поведение, на которое опирается 1ma (переход времени, решение
   provider-retry).

# Orca

Файлы в `orca/` скопированы без изменений из [Orca](https://github.com/stablyai/orca)
(MIT, Copyright (c) 2026 Lovecast Inc., текст лицензии в `THIRD_PARTY_NOTICES.md`
плагина), коммит `cadff971545dcc4d1d8e523c44f4d3d173b15453` (2026-12-10),
сняты 10.12.2026:

| Здесь                                         | В Orca                                                          |
| --------------------------------------------- | --------------------------------------------------------------- |
| `orca/webhook-matcher.ts`                     | `cloud/packages/connector-contract/src/webhook-matcher.ts`      |
| `orca/webhook-matcher.test.ts`                | `cloud/packages/connector-contract/src/webhook-matcher.test.ts` |
| `orca/quoted-text-fence.ts`                   | `src/shared/quoted-text-fence.ts`                               |
| `orca/quoted-text-fence.test.ts`              | `src/shared/quoted-text-fence.test.ts`                          |
| `orca/text/surrogate-safe-text-slice.ts`      | `src/shared/text/surrogate-safe-text-slice.ts`                  |
| `orca/text/surrogate-safe-text-slice.test.ts` | `src/shared/text/surrogate-safe-text-slice.test.ts`             |

Внешних зависимостей нет. Оформление Orca сохранено, поэтому каталог исключён
из `oxfmt` и `oxlint`. `untrustedContent` в `quoted-text-fence.ts` пишет
строку с именем Orca и 1ma не используется: 1ma берёт `fenceQuotedText` и
`inlineUntrusted`. Обновление — так же, как выше: сравнить файлы с новым
коммитом и перенести одним коммитом «перенос апстрима».
