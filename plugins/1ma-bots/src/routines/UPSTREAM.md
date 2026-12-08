# Источник

Файлы ниже скопированы без изменений из встроенного плагина `plugins/automations`
репозитория bb (https://github.com/get-bb/bb, MIT, Copyright (c) 2026 Michael Yong),
тег `desktop-v0.50.1`, коммит `a08e116566d1785bc04578a866df8a0359157dd4`
(«Fix stable desktop builds and prepare bb-app 0.50.1 (#7778)», 2026-11-18),
сняты 08.12.2026:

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
