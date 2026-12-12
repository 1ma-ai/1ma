# 1ma design system

How 1ma looks, and how a plugin or a screen gets the same look. Read this
before you build or change anything a user sees: a plugin page, a dialog, a
card, a row, a button.

1ma is bb with a series of patches (`desktop/patches/`) and a palette
(`plugins/1ma-theme`). The patches put 1ma's corners, shadows and status
colours into bb's base tokens and shared components, so they hold under every
palette a user can pick. Corners and shadows are copied whole from t3code; text
sizes and weights are bb's; text colours are t3code's (owner's decisions, 11
December 2026).

## The scale in 1ma differs from Tailwind's

| Class             | 1ma    | Tailwind's default |
| ----------------- | ------ | ------------------ |
| `rounded-sm`      | 4px    | 4px                |
| `rounded-compact` | 6px    | (none)             |
| `rounded-md`      | 8px    | 6px                |
| `rounded-lg`      | 12px   | 8px                |
| `rounded-xl`      | 16px   | 12px               |
| `rounded-full`    | circle | circle             |

The steps are `calc(var(--radius) ± n)` with `--radius` 8px, in
`apps/app/src/components/ui/theme.css` of the prepared tree. Do not use
`rounded-2xl`, `rounded-3xl`, bare `rounded` or arbitrary values such as
`rounded-[10px]`: they are outside the scale.

## Principles

1. **Tokens hold values; components pick a step by role.** A dialog is
   `rounded-xl shadow-lg` because it is a dialog, not because it should look
   rounder. Find the role in the tables below and take its step.
2. **Use the shared component.** Buttons, inputs, selects, menus, dialogs and
   tooltips already carry their role's corner, shadow, states and spacing. Do
   not re-pad or re-round them from outside.
3. **A theme sets only its palette.** Colours, fonts and terminal colours. No
   rule in a theme or a plugin aims at one element of another surface from
   outside (`[role=dialog] h2 { … }`): change the component that draws it.
4. **Inner corner = outer corner − inset,** rounded to a scale step and never
   above the inner element's own role: a 24px row in a 16px card with a 4px
   inset is `compact`, not 12 (that would be a pill).
5. **Copy a reference whole.** When 1ma follows another product, it takes all
   of its steps and states, not some of them.
6. **Keep it simple.** One rule in its shared place beats a rule per element.

## Corners by role

| Role                                                                                                                                                                                       | Step      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------- |
| Menu and select items, badges, inline code, inline text buttons, buttons of 20px and less                                                                                                  | `sm`      |
| Sidebar rows (projects, tasks, sections), list rows of 24–32px, tooltips, compact (28px, small text) inputs, selects and toggles, question options, timeline work rows, tool result frames | `compact` |
| Buttons (icon buttons of 24–28px too), inputs, select triggers, menus and popovers, code, diff and terminal blocks, list containers                                                        | `md`      |
| Cards, settings groups, empty states, the tab list                                                                                                                                         | `lg`      |
| Dialogs (on a phone, a bottom sheet rounded at the top), the composer, the message bubble, cards on and above the composer, the queue, the question card                                   | `xl`      |
| Avatars, status dots, the send and stop buttons                                                                                                                                            | `full`    |

A compact input that grows to a regular 40px field on a phone (the shared
`Input` on a narrow touch screen) takes the regular field's step there:
`rounded-compact max-md:pointer-coarse:rounded-md`.

## Shadows by role

| Step     | Role                                                                                                          | Light                              | Dark                                                                |
| -------- | ------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------- |
| `xs`     | Controls: outline buttons, inputs, triggers, toggles, checkboxes, filled badges (`2xs` and `shadow` equal it) | `0 1px 2px rgb(0 0 0/5%)`          | the same                                                            |
| `sm`     | Small raised cards                                                                                            | Tailwind's `sm`                    | Tailwind's `sm`                                                     |
| `md`     | Menus, popovers, select lists, hover cards, floating toolbars, dragged items                                  | `0 16px 40px -18px rgb(0 0 0/55%)` | `0 18px 44px -18px rgb(0 0 0/80%)`                                  |
| `lg`     | Dialogs, sheets, the command palette                                                                          | `0 24px 64px -24px rgb(0 0 0/65%)` | `inset 0 1px rgb(255 255 255/4%), 0 24px 72px -20px rgb(0 0 0/90%)` |
| `xl`     | Toasts                                                                                                        | Tailwind's `xl` at 25%             | the same                                                            |
| `lift`   | The composer                                                                                                  | `0 1px 2px rgb(0 0 0/5%)`          | `inset 0 1px rgb(255 255 255/3%)` (no drop shadow)                  |
| `banner` | Cards on or above the composer: approval, question, queue                                                     | `0 1px 2px rgb(0 0 0/5%)`          | `0 14px 32px -18px rgb(0 0 0/75%)`                                  |

Control states, as t3code draws them:

- **Outline controls** add a 1px inner line to `xs`: black 4% at the bottom,
  white 6% at the top in dark mode. Buttons, triggers, toggles and checkboxes
  draw it as a `::before` with the control's corner; native `input` and
  `textarea` cannot, so they carry it as an inset shadow inside the border.
- **Filled buttons** take `xs` in the button's own colour at 24%
  (`shadow-primary/24`) and a white 16% highlight at the top.
- **No shadow** while pressed, open or disabled; inputs and triggers also while
  focused or invalid, checkboxes while checked or invalid. A pressed filled
  button gets a black 8% inner line instead. In bb "pressed" is `:active`,
  `aria-pressed` and `data-state=open|on`.

## Text

| Role                  | Token or class                              | Desktop | Phone |
| --------------------- | ------------------------------------------- | ------- | ----- |
| Chrome (counts, ids)  | `text-2xs`, never below `subtle-foreground` | 10px    | 11px  |
| Secondary text, menus | `text-xs`                                   | 12px    | 14px  |
| Body                  | `text-sm`                                   | 13px    | 15px  |
| Large body            | `text-base`                                 | 15px    | 16px  |

"Phone" is a viewport under 768px with a coarse pointer; the tokens switch
there, so `text-sm` is enough and no responsive text class is needed. Weights
are bb's: regular, `font-medium` for labels and buttons, `font-semibold` for
titles. The font is Inter (`--font-sans`), set by the palette.

Text colour tiers, from strongest to quietest: `foreground`,
`muted-foreground`, `subtle-foreground`. Assistant answers read at 90% of
`foreground`. Do not write colour literals; take a token.

Open item: the 90% tone is still a rule of the 1ma palette
(`plugins/1ma-theme/themes/1ma.css`) aimed at bb's message markup, the one
exception to principle 3. It holds only under the 1ma palette until bb's
assistant message component carries it.

## Colour

Surfaces and text come from the palette's tokens (`background`, `card`,
`popover`, `surface-raised`, `surface-recessed`, `foreground` tiers, `border`,
`input`, `ring`, `primary`, `destructive`). Hover and pressed fills are
`bg-state-hover` and `bg-state-active`. Task status uses
`text-status-working`, `text-status-input` and `text-status-unread`, defined in
bb's base for light and dark.

## Controls and states

| Control                | Height                                        |
| ---------------------- | --------------------------------------------- |
| Button                 | 36px; `sm` 32px; `lg` 40px; `icon` 36×36      |
| Select trigger, toggle | 36px; compact 28px                            |
| Send and stop          | 32px, round (`rounded-full`); 40px on a phone |

- Focus: `focus-visible:ring-1 ring-ring`, no outline.
- Disabled: 50% opacity and no pointer events.
- Hover: colour changes are instant on hover and fade out over 150ms
  (`CONTROL_HOVER_TRANSITION`); list rows do not animate.

## Icons

Use the host's icon component by name (`experimental_Icon` from
`@get-bb/plugin-sdk/app`), not an icon package of your own. Icons in buttons
are 16px (`size-4`); detail-row icons are 12px, 16px on a phone.

## How a plugin gets this

- **Tokens.** A plugin built from source on a 1ma server (an embedded 1ma
  plugin, or one installed from git) compiles its Tailwind with 1ma's tokens:
  `rounded-md`, `shadow-md` and `text-sm` mean 1ma's values. An npm plugin
  with a prebuilt UI keeps the steps of the bb it was built with.
- **Components.** `1ma plugin new` copies button, card, input, checkbox and
  dialog into the plugin, and `npx shadcn add @bb/<name>` adds more. Both come
  from 1ma's registry, `desktop/registry/r/` of the 1ma commit the app was
  built from, so a new plugin's components already carry 1ma's corners,
  shadows and states. Edit the copies freely; they do not update by
  themselves.
- **1ma's own plugins** take their bb copies from the prepared (patched) tree
  (`plugins/1ma-sidebar/UPSTREAM.md`, `plugins/1ma-bots/components/ui/REGISTRY.md`).

## Checks that keep it

- `desktop/design/inventory.json`: every corner and shadow in bb's prepared
  tree. Prepare fails when a bb update adds or moves one; the author gives each
  new site its role's step from the tables above (`desktop/design/README.md`).
- `desktop/design/plugins.json`: the same for 1ma's own plugins, checked by
  `pnpm run check`.
- `desktop/registry/r/`: prepare fails when the registry generated from the
  patched sources differs from the committed one, and points new plugins at
  the committed one (`--update-registry-lock` refreshes it).
- The bots end-to-end suite measures each role (buttons in every state,
  inputs, menus, dialogs, sidebar rows, the composer and its cards, the
  question card, badges, send and stop) on desktop and phone, in light and
  dark, and under bb's own palette too.

## Decisions

- 11 December 2026: corners and shadows copied whole from t3code, in bb's
  base so every palette keeps them; send and stop are round; 1ma's plugin
  components come from 1ma's registry; 1ma's bb copies follow the patched
  tree.
- 11 December 2026: text sizes and weights return to bb's; text colours stay
  t3code's, with answers at 90%.
- 11 December 2026: the sidebar's tree lines and "Show more" follow t3code;
  "Show more" takes the project header's step and colour.
- 12 December 2026: the component registry is published from this repository
  and pinned to the 1ma commit each build is prepared from.
