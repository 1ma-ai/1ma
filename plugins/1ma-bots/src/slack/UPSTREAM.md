# Orca

Файлы в `orca/` скопированы из [Orca](https://github.com/stablyai/orca)
(MIT, Copyright (c) 2026 Lovecast Inc., текст лицензии в `THIRD_PARTY_NOTICES.md`
плагина), коммит `eba55227c6f1204a0812251e3ffd7e6bf561b271` (2026-12-14),
сняты 14.12.2026. Каталоги внутри `orca/` повторяют пути Orca, чтобы
относительные импорты остались прежними:

| Здесь                                                 | В Orca                                                              |
| ----------------------------------------------------- | ------------------------------------------------------------------- |
| `orca/shared/connectors/slack-local-paths.ts`         | `src/shared/connectors/slack-local-paths.ts`                        |
| `orca/shared/connectors/slack-local-paths.test.ts`    | `src/shared/connectors/slack-local-paths.test.ts`                   |
| `orca/shared/connectors/slack-local-path-patterns.ts` | `src/shared/connectors/slack-local-path-patterns.ts`                |
| `orca/shared/connectors/slack-message-markup.ts`      | `src/shared/connectors/slack-message-markup.ts`                     |
| `orca/shared/connectors/slack-message-markup.test.ts` | `src/shared/connectors/slack-message-markup.test.ts`                |
| `orca/shared/connector-bot-slack-contract.ts`         | `src/shared/connector-bot-slack-contract.ts`, строки 7–25 и 158–175 |
| `orca/shared/connector-asker-prompt.ts`               | `src/shared/connector-asker-prompt.ts`, строки 33 и 43–52           |

Из `connector-bot-slack-contract.ts` взяты только два куска без изменений: проверка вида
вставленного ключа (`slackConfigTokenKind`) и очистка причины отказа Slack
(`sanitizeSlackRefusalDetail`); остальная часть файла — контракт облака Orca, его
в 1ma нет. Из `connector-asker-prompt.ts` взяты только имя человека в строке
для агента (`shownName`) и его предел длины. Внешних зависимостей нет. Оформление Orca сохранено, поэтому каталог исключён
из `oxfmt` и `oxlint`. Свой код 1ma — в остальных файлах `src/slack/`.

## Правки 1ma

Отдельным коммитом после копии: из `slack-message-markup.test.ts` убран один
тест («draws a link to the URL Slack sent…»), который разбирает Markdown
пакетами `remark-parse` и `unified`; в плагине их нет, а `slackMarkupShownText`,
которую он проверяет, 1ma не использует. Второй коммит: в
`slack-local-paths.ts` к обращениям по индексу добавлены утверждения `!` (10 мест),
потому что `tsconfig` 1ma включает `noUncheckedIndexedAccess`, а Orca нет.
Поведение не меняется. Третий коммит: `shownName` в
`connector-asker-prompt.ts` помечена `export`, потому что в Orca её вызывает
сам файл, а в 1ma — `setup.ts`. Других правок нет.
