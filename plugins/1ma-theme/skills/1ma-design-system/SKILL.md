---
name: 1ma-design-system
description: "1ma's design system: corner, shadow and text steps by role, and where a plugin takes its components. Use before building or changing anything a user sees in 1ma: a plugin page, panel, dialog, card, list row, button or form."
---

# 1ma's design system

The full document, with every table, is
https://github.com/1ma-ai/1ma/blob/main/docs/design-system.md. Read it before
you build a surface; the rules below are the ones most often missed.

## The scale differs from Tailwind's

| Class             | 1ma    | Tailwind's default |
| ----------------- | ------ | ------------------ |
| `rounded-sm`      | 4px    | 4px                |
| `rounded-compact` | 6px    | (none)             |
| `rounded-md`      | 8px    | 6px                |
| `rounded-lg`      | 12px   | 8px                |
| `rounded-xl`      | 16px   | 12px               |
| `rounded-full`    | circle | circle             |

No `rounded-2xl`, `rounded-3xl`, bare `rounded` or arbitrary `rounded-[…]`.

## Pick the step by role

- `sm`: menu and select items, badges, inline code, buttons of 20px and less.
- `compact`: sidebar and list rows of 24–32px, tooltips, compact 28px controls,
  question options.
- `md`: buttons, inputs, select triggers, menus, popovers, code blocks, list
  containers.
- `lg`: cards, settings groups, empty states.
- `xl`: dialogs, the composer and the cards on or above it.
- Shadows: `xs` controls, `md` menus and popovers, `lg` dialogs, `xl` toasts.
- A padded container's inner element: outer corner minus the inset, as a
  scale step, never above its own role's step.

## Build with what is shared

- Take components from 1ma's registry: `1ma plugin new` copies button, card,
  input, checkbox and dialog; `npx shadcn add @bb/<name>` adds more. They
  already carry 1ma's corners, shadows and states; do not re-round or re-pad
  them from outside.
- Use tokens, never literals: `text-foreground`, `text-muted-foreground`,
  `bg-card`, `border-border`, `bg-state-hover`, the `text-*` steps.
- Icons: `experimental_Icon` from `@get-bb/plugin-sdk/app`, 16px in buttons.
- Never style another surface from outside with a selector such as
  `[role=dialog] h2`; change the component that draws it.
