# Orca

Файлы в `orca/` скопированы без изменений из [Orca](https://github.com/stablyai/orca)
(MIT, Copyright (c) 2026 Lovecast Inc., текст лицензии в `THIRD_PARTY_NOTICES.md`
плагина), коммит `bd2acd9024a37b54623b134eb1a31a331964da86` (2026-12-13),
сняты 13.12.2026. Каталоги внутри `orca/` повторяют пути Orca, чтобы
относительные импорты остались прежними:

| Здесь                                                | В Orca                                              |
| ---------------------------------------------------- | --------------------------------------------------- |
| `orca/main/telegram/telegram-format.ts`              | `src/main/telegram/telegram-format.ts`              |
| `orca/main/telegram/telegram-format.test.ts`         | `src/main/telegram/telegram-format.test.ts`         |
| `orca/main/telegram/telegram-markdown-code.ts`       | `src/main/telegram/telegram-markdown-code.ts`       |
| `orca/main/telegram/telegram-markdown-links.ts`      | `src/main/telegram/telegram-markdown-links.ts`      |
| `orca/main/telegram/telegram-claim-codes.ts`         | `src/main/telegram/telegram-claim-codes.ts`         |
| `orca/shared/markdown/markdown-inline-code-spans.ts` | `src/shared/markdown/markdown-inline-code-spans.ts` |
| `orca/shared/markdown/markdown-code-span-runs.ts`    | `src/shared/markdown/markdown-code-span-runs.ts`    |
| `orca/shared/markdown/markdown-code-span-scanner.ts` | `src/shared/markdown/markdown-code-span-scanner.ts` |
| `orca/shared/markdown/markdown-fence-scanner.ts`     | `src/shared/markdown/markdown-fence-scanner.ts`     |

Внешних зависимостей нет (только `node:crypto`). Оформление Orca сохранено,
поэтому каталог исключён из `oxfmt` и `oxlint`. Свой код 1ma — в остальных
файлах `src/telegram/`.

## Правки 1ma

Одна правка, отдельным коммитом после копии: в `markdown-code-span-runs.ts` и
`markdown-fence-scanner.ts` к обращениям по индексу добавлены утверждения `!`
(11 мест), потому что `tsconfig` 1ma включает `noUncheckedIndexedAccess`, а
Orca нет. Поведение не меняется. В `telegram-claim-codes.ts` проверка с `consume = false` оставляет код действующим до проверки контакта компании.

## Обновление

Сравнить файлы с новым коммитом Orca и перенести одним коммитом «перенос
апстрима», затем снова добавить утверждения `!` там, где их потребует `tsc`,
отдельным коммитом и сохранить проверку кода без погашения.
