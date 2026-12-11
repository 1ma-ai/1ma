# 1ma Theme

Тема 1ma для bb: `themes/1ma.css` задаёт якоря палитры, акцент, уровни текста,
семантические цвета, шрифты и палитру терминала для светлого и тёмного
режимов. Основа — тема bb по умолчанию (см. `UPSTREAM.md`); отличия 1ma
помечены в файле «1ma:»: шрифт Inter везде, цвета текста по образцу t3code
(MIT), заголовки и код в ответах. Фон, поверхности и рамки остаются как у bb:
меняются только цвета текста, якоря `--ink` и `--canvas` не трогаются.
Шкала текста (14px на компьютере, 16px на телефоне), скругления и тени — не
в теме, а в основе bb (правка Desktop «design tokens»): они одинаковы при
любой палитре.

Правила для элементов ставятся только на роли (`role="menuitem"`, `dialog`) и
data-атрибуты bb (`data-markdown-preview`, `data-settings-anchor`,
`data-promptbox-editor-content`), не на классы Tailwind. Что тема обещает,
проверяет сквозной тест `e2e/bots` (описание «1ma theme typography»): он
измеряет размеры и цвета на настоящем сервере на компьютере и телефоне и
падает, если новый выпуск bb убрал одну из этих зацепок.

## Включить

```sh
bb plugin install ./plugins/1ma-theme     # из корня репозитория, или через маркетплейс 1ma
bb theme set plugin:1ma-theme:1ma
```

Или Settings → Appearance → палитра «1ma».

## Разработка

```sh
pnpm --filter bb-plugin-1ma-theme run test       # полнота токенов, роли текста
pnpm --filter bb-plugin-1ma-theme run build      # bb plugin build
bb plugin reload 1ma-theme                        # после правок CSS
```
