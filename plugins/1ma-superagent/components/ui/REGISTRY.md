# Components from bb's registry

`components/ui/button.tsx`, `components/ui/motion.ts` and `lib/utils.ts` are
bb's plugin registry items `button` and its dependencies, copied unchanged
from the same prepared tree as `plugins/1ma-bots/components/ui` (see
`plugins/1ma-bots/components/ui/REGISTRY.md` for the bb release and the patch
series). The card's and the release panel's buttons use them, so they take
the corner, shadow and states of every other button in 1ma. Refresh them
together with the bots copies; do not edit them here.
