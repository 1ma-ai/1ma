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
| `rounded-xs`      | 2px    | 2px                |
| `rounded-sm`      | 4px    | 4px                |
| `rounded-compact` | 6px    | (none)             |
| `rounded-md`      | 8px    | 6px                |
| `rounded-lg`      | 12px   | 8px                |
| `rounded-xl`      | 16px   | 12px               |
| `rounded-full`    | circle | circle             |

The steps are `calc(var(--radius) ± n)` with `--radius` 8px, in
`apps/app/src/components/ui/theme.css` of the prepared tree. Do not use
`rounded-2xl`, `rounded-3xl`, bare `rounded` or arbitrary values such as
`rounded-[10px]`: they are outside the scale and do not follow a theme's
`--radius`. The only other values are `rounded-none`, `rounded-[inherit]`
for an overlay that repeats its parent's corner (a card's focus ring), and
`rounded-(--bb-frame-card-radius)`, the desktop window frame's own corner.
The steps are also variables at runtime (`--radius-xs` … `--radius-xl`, a
static theme block), so an inline style or a plugin's CSS takes a step as
`var(--radius-md)`, never a number or a formula of its own; a full circle
outside a class is `calc(infinity * 1px)`. A plugin that draws inside a web
page passes the steps it needs into the page as its own variables (the
annotation overlay's `--bb-radius-sm` and `--bb-radius-md`). bb's
`corner-scale.test.ts` holds these rules. It reads the steps from
`theme.css` and parses every source with TypeScript, so it fails on any
other corner: as a class in any string (across lines, in nested templates,
with variants and `!`), as an inline radius or one of its sides (a number,
a string, a constant or object field holding one, or a formula of its
own), or as a CSS radius, in the app, shared components and plugins. It
also fails when a mark of 12px or less (a `size-*` class, a `w-*` and
`h-*` pair, or an inline width and height) takes a step other than `xs`
or `full`. A mark sized at run time, such as Theme Preview's colour
swatches, has its own test.

## Principles

1. **Tokens hold values; components pick a step by role.** A dialog is
   `rounded-xl shadow-lg` because it is a dialog, not because it should look
   rounder. Find the role in the tables below and take its step.
2. **Use the shared component.** Buttons, inputs, selects, menus, dialogs and
   tooltips already carry their role's corner, shadow, states and spacing. Pick
   one of their sizes; do not re-pad or re-round them from outside, except
   with the one compact field recipe under "Controls".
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

| Role                                                                                                                                                                                                                                                                                         | Step      |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| Marks of 12px and less: chart legend and context swatches, a project's colour square, the squares of the diff tally, parts of a drawn icon                                                                                                                                                   | `xs`      |
| Menu and select items, badges, inline code, inline text buttons, buttons of 20px and less, text-line placeholders                                                                                                                                                                            | `sm`      |
| Sidebar rows (projects, tasks, sections), list rows of 24–32px, tab pills on their own (question tabs, a view switch), tooltips, compact 28px fields (see "Controls"), question options (an MCP form's too), timeline and card work rows, tool result frames                                 | `compact` |
| Buttons (icon buttons of 24–28px too), inputs, select triggers, menus and popovers, toasts (as in t3), code, diff and terminal blocks (and the empty frame that stands in for one), pictures and embeds in a document, diagrams, list containers, a tab inside the tab list (rule 4: 12 − 4) | `md`      |
| Cards (in the chat too: browser previews, document and task cards, workflow cards), notices everywhere (errors, warnings and hints in cards, dialogs, settings and plugins), settings groups, panels inside dialogs, resource detail panels, empty states, the tab list                      | `lg`      |
| Dialogs (on a phone, a bottom sheet rounded at the top), the composer, the message bubble and its placeholder, cards on and above the composer, the queue, the question card                                                                                                                 | `xl`      |
| Avatars, status dots and icon placeholders, the file drop pill, buttons that send to the agent, every button in a card on or above the composer (see below)                                                                                                                                  | `full`    |

Buttons that send the person's message or typed answer to the agent are
round, as in t3: the composer's send and stop (and its voice controls), the
queue's Send now, Schedule send in the send-later dialog, the tasks comment
arrow, and Next and Submit of an answer form (the question card, Pi's typed
replies, an MCP form's Submit response). They all take one shared class,
`SEND_SHAPE_CLASS` (bb code imports it from `@bb/shared-ui/send-shape`; for a
plugin see "How a plugin gets this"), so a new sending action takes it too
instead of its own `rounded-full`. The send button shows an up
arrow (`ArrowUp`), as in t3.

Every button in a card on or above the composer is round too, so one row
never mixes two shapes; the main action is marked by its fill, not its shape
(owner's decision, 12.12.2026). That covers Back, Cancel and a form's Stop
turn, approvals (Allow, Deny, Decline, Accept, Yes and No), the queue's Edit
and Delete, a card's details chevron, banner actions, a background
command's Stop and the pull request merge group. The card shells
`PendingInteractionShell` and `PromptStackCard` mark themselves with
`data-composer-card`, and the shared `Button` takes
`in-data-composer-card:rounded-full`, so a new button in such a card, a
plugin's included, is round without a class of its own. A card built without
these shells carries the attribute itself, as the Workflows plugin's cards
do; a hand-drawn button in it takes `rounded-full`. The context card's menu
keeps its control's step, because the same trigger sits in the thread
header.
Rows and segments in these cards keep their row step: disclosure rows, list
rows, question options and full-height edge segments. Everywhere else a
button keeps its control's step. Icon actions without a background, such as
a message's actions, have no shape to round.

Placeholders take the shape of what they stand in for, through bb's one
shared `Skeleton`: a line of text is `sm` (its default, as in t3), the
message bubble's placeholder `xl`, an icon's or an avatar's `full`, a
button's or a field's `md`, a card's `lg`, a sidebar row's `compact`. Give a
placeholder its role's step, never a radius of its own, and never draw one
by hand. bb's `skeleton-shapes.test.ts` holds two of these rules: a square
placeholder names an icon or control step, and only `Skeleton` pulses.

A mark at the corner of an avatar, such as the state on a folded bot's face,
stands in a notch cut out of the avatar (a mask), never on a disc painted in
the background's colour: the row under it changes colour when it is hovered,
selected or takes a drop, and the disc would show (owner, 22.12.2026).

A message the person sent is a filled bubble without a border, as in t3:
`rounded-xl bg-surface-recessed p-3`, at most 80% of the column wide; a short
message takes only the width of its text. Its editor takes the whole 80%, and
the whole column on a phone. The message quoted at the top of a side chat
takes the same corners and keeps its own 6px inset (owner's decision,
12.12.2026).

## Shadows by role

| Step     | Role                                                                                                          | Light                              | Dark                                                                |
| -------- | ------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------- |
| `xs`     | Controls: outline buttons, inputs, triggers, toggles, checkboxes, filled badges (`2xs` and `shadow` equal it) | `0 1px 2px rgb(0 0 0/5%)`          | the same                                                            |
| `sm`     | Small raised cards                                                                                            | Tailwind's `sm`                    | Tailwind's `sm`                                                     |
| `md`     | Menus, popovers, select lists, hover cards, floating toolbars, dragged items, the file drop pill              | `0 16px 40px -18px rgb(0 0 0/55%)` | `0 18px 44px -18px rgb(0 0 0/80%)`                                  |
| `lg`     | Dialogs, sheets, the command palette                                                                          | `0 24px 64px -24px rgb(0 0 0/65%)` | `inset 0 1px rgb(255 255 255/4%), 0 24px 72px -20px rgb(0 0 0/90%)` |
| `xl`     | Toasts                                                                                                        | Tailwind's `xl` at 25%             | the same                                                            |
| `lift`   | The composer                                                                                                  | `0 1px 2px rgb(0 0 0/5%)`          | `inset 0 1px rgb(255 255 255/3%)` (no drop shadow)                  |
| `banner` | Cards on or above the composer: approval, question, queue                                                     | `0 1px 2px rgb(0 0 0/5%)`          | `0 14px 32px -18px rgb(0 0 0/75%)`                                  |

Control states, as t3code draws them ("pressed" in bb is `:active`,
`aria-pressed` and `data-state=open|on`):

| Control                              | At rest                                                                                                                        | Pressed or open                                       | Disabled           | Focused or invalid          |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- | ------------------ | --------------------------- |
| Outline button, outline toggle       | `xs` and a 1px inner line drawn as `::before` with the control's corner: black 4% at the bottom; dark mode white 6% at the top | no shadow; dark mode keeps a white 2% line at the top | no shadow, no line | no change                   |
| Select trigger                       | as the outline button                                                                                                          | no shadow, no line                                    | no shadow, no line | no shadow, no line          |
| Input, textarea                      | `xs` and the same line as an inset shadow inside the border (a native field has no `::before`)                                 | —                                                     | no shadow, no line | no shadow, no line          |
| Checkbox                             | `xs` and the line of the outline button                                                                                        | checked: no shadow, no line                           | no shadow, no line | invalid: no shadow, no line |
| Filled button (default, destructive) | `xs` in the button's own colour at 24% (`shadow-primary/24`) and a white 16% line at the top                                   | no shadow; a black 8% inner line at the top           | no shadow, no line | no change                   |

Two cases built from these rows:

- A field or trigger that shows no frame at rest (a value edited in place, a
  search line inside a popover) takes `UNFRAMED_FIELD_CLASS`
  (`@bb/shared-ui/unframed-field`): no border, no shadow, no inner line.
  `border-transparent` alone leaves the line.
- Filled buttons joined into one (send and its menu arrow) are raised as one:
  the group carries `FILLED_BUTTON_ELEVATION_CLASS`, its parts carry nothing.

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
`muted-foreground`, `subtle-foreground` (the 1ma palette gives the last two
the same value). Assistant answers read at 90% of `foreground`.

Help text (a setting's description, a note under a field) and the hint in an
empty field take `subtle-foreground` whole, as in t3code. bb faded them once
more (`/75`, `opacity-70`), which on white leaves about 3:1 where text needs
4.5:1. The fade stays on carets, icons and section labels.

What the agent did in a chat (a command, a read, a folded group, a turn) stays
in its grey after it ends; bb faded finished rows to 40%. A failed step is red
whole, icon and text, set by the row's title tone `error`; a folded group shows
only its count of errors in red. Interrupted and denied steps stay grey.

Open item: the 90% tone is still a rule of the 1ma palette
(`plugins/1ma-theme/themes/1ma.css`) aimed at bb's message markup, the one
exception to principle 3. It holds only under the 1ma palette until bb's
assistant message component carries it.

## Colour

Do not write colour literals; take a token.

| Role                    | Tokens                                                                       |
| ----------------------- | ---------------------------------------------------------------------------- |
| Page and panels         | `background`, `card`, `popover`, `surface-raised`, `surface-recessed`        |
| Text                    | `foreground`, `muted-foreground`, `subtle-foreground`                        |
| Lines and focus         | `border`, `input`, `ring`                                                    |
| Actions                 | `primary`, `destructive`, each with its `-foreground`                        |
| Errors and failures     | `text-destructive-text`; `destructive` is only a fill                        |
| Hover and pressed fills | `bg-state-hover`, `bg-state-active`                                          |
| Task status             | `text-status-working`, `text-status-input`, `text-status-unread` (bb's base) |

## Controls

Sizes the shared components offer; pick one with the component's `size` prop.

| Control        | Sizes                                                                                    | Corner |
| -------------- | ---------------------------------------------------------------------------------------- | ------ |
| Button         | `default` 36px (`px-4`); `sm` 32px (`px-3`, `text-xs`); `lg` 40px (`px-8`); `icon` 36×36 | `md`   |
| Toggle         | `default` 36px; `sm` 32px; `lg` 40px                                                     | `md`   |
| Input          | 36px; 40px on a phone                                                                    | `md`   |
| Select trigger | 36px; 32px at the end of a settings row (`SETTINGS_INLINE_SELECT_CLASS`)                 | `md`   |
| Send and stop  | 32px; 40px on a phone                                                                    | `full` |

The shared controls have no 28px size. Where a dense form needs one (bb's
remote folder and machine setup dialogs), the field is an `Input` given
`h-7 rounded-compact text-xs max-md:pointer-coarse:rounded-md` at the call
site: 28px with the `compact` corner on a desktop, the regular 40px field with
`md` on a phone. This is the one supported override at a call site; selects and
toggles keep the sizes above.

| State    | Rule                                                                                                                                   |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Focus    | `focus-visible:ring-1 ring-ring`, no outline                                                                                           |
| Disabled | 50% opacity. Buttons and toggles also take no pointer events; inputs, select triggers and checkboxes show `cursor-not-allowed` instead |
| Hover    | see "Motion"                                                                                                                           |

## Spacing

| Surface                  | Spacing (shared classes)                                                                                                                  |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Dialog                   | `p-6`, `gap-4` between header, body and footer; footer buttons `gap-2`, stacked in reverse on a narrow screen                             |
| Dialog as a bottom sheet | body `px-4 pt-2 pb-4`, `gap-4`                                                                                                            |
| Menu                     | panel `p-1`; item `px-2`, 5px vertical (8px on a phone), `gap-2` to its icon, `text-xs`; items with a check or radio column indent `pl-8` |
| Select list              | panel `p-1`; item `py-1.5 pl-2 pr-8`, `text-sm`                                                                                           |
| Popover                  | `p-4`, 384px wide                                                                                                                         |
| Tooltip                  | `px-3 py-1.5`, `text-xs`                                                                                                                  |
| Settings group           | `rounded-lg border bg-card px-4 py-3.5`; rows `py-2.5`, the first and last flush with the group; label and control `gap-3` to `gap-5`     |
| Composer                 | `rounded-xl border shadow-lift`; attachments `px-3 pt-1.5`; toolbar `pt-1.5 pb-2 pl-3.5 pr-[13px]`, `gap-3`; toolbar chips 32px, `px-2.5` |

## Icons

Use the host's icon component by name (`experimental_Icon` from
`@get-bb/plugin-sdk/app`), not an icon package of your own.

| Where                                 | Size                  |
| ------------------------------------- | --------------------- |
| Buttons, toggles, menu items, selects | 16px (`size-4`)       |
| Detail rows                           | 12px; 16px on a phone |
| Menu radio dot                        | 8px                   |

## Motion

| What                               | Rule                                                                                   |
| ---------------------------------- | -------------------------------------------------------------------------------------- |
| Control hover                      | colour changes at once on hover and fades back over 150ms (`CONTROL_HOVER_TRANSITION`) |
| List rows                          | no transition (`LIST_HOVER_TRANSITION`)                                                |
| Dialogs, menus, popovers, tooltips | fade and zoom from 95% in and out (`animate-in`, `animate-out`); dialogs 200ms         |
| Composer toolbar                   | 180ms, `cubic-bezier(0.16,1,0.3,1)`; none with reduced motion                          |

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
  themselves. The registry URL resolves only once that commit is on GitHub:
  an app built from an unpushed commit still copies the starter components,
  but `npx shadcn add` fails until the commit is pushed. The shared classes
  come the same way: `npx shadcn add @bb/send-shape` and `@bb/unframed-field`,
  then import `SEND_SHAPE_CLASS` from `@/components/ui/send-shape` and
  `UNFRAMED_FIELD_CLASS` from `@/components/ui/unframed-field`. A plugin
  cannot import `@bb/shared-ui`: only bb's own code sees that package.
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
