Give recurring work a named AI bot with its own instructions, memory, work areas and tasks.

## What you get

- Bots with a name, role and look, created and edited on the **Bots** page. A look is a shape, an expression, a colour and a way of moving; in the sidebar the face moves while the bot works, gets bored after 30 idle minutes and falls asleep after 2 hours.
- Named sections that group bots in the sidebar; a bot's section can also be chosen on its page.
- A first task in which a new bot asks what its job is and writes its own instructions and key facts.
- An optional **Goal**: one or two sentences with a result you can measure. The bot sees it at the start of every task and routine run; only you change it.
- Private bot memory, at most 3,000 characters, that the bot keeps up to date itself.
- Work areas such as dev, marketing or accounting. Other plugins read them to give a bot their tools.
- Letters between bots, queued in the recipient's task. The owner chooses whom each bot may write to, and an exchange stops after a fixed number of letters.
- A **Bot** row in a task's Info tab to assign it to a bot, and an activity log on each bot's page.
- Manual **done** for bot tasks; idle tasks can be marked done automatically if you turn it on.
- A bot can have its own Telegram bot: ask it to connect one, paste the token from @BotFather into the secure form and send the Telegram bot the pair code. Your messages to the Telegram bot become the bot's tasks and its answers come back in Telegram, and you approve its actions with buttons there. Send the Telegram bot /add to let another person write to it and /people to see or remove them. Anyone else can ask you for access from the bot's chat, and you allow or decline it there. Add the Telegram bot to a group yourself and it answers there when you or the people you added mention it or reply to it; approvals still come to you privately. The token stays with 1ma.
- A bot can have its own Slack app: ask it to connect Slack, paste the app configuration token from api.slack.com into the secure form and click Allow on the link it gives. Your direct messages to the app become the bot's tasks and its answers come back in Slack. The tokens stay with 1ma.
- Bots archive their finished tasks themselves and can bring them back. A bot's task is deleted for good a month after its last change in the archive; until then you restore it in Settings → Archived tasks.

Type `@` and the first letters of a bot’s name in New task to start with that bot’s memory, instructions and tools. The sidebar **+** and the bot page’s **New task** also select its project and seed an empty draft. A bot left there without a word is gone once you come back from a task or open the app again. Use the normal model and workplace pickers. In an existing task a mention supplies the bot’s name and role for that turn. Use **Assign** to transfer the task.

## How it works

Bot state lives in the plugin's own database on the 1ma server, never in project files. A task started from a bot belongs to the bot from its first turn. In a bot's tasks 1ma adds the bot's instructions, memory and the first bots it may write to, and gives the agent eight tools: `bot_read`, `bot_memory_update`, `bot_update_identity`, `bot_find`, `bot_message`, `bot_tasks`, `bot_archive_task` and `bot_restore_task`.

A task that already ran becomes the bot's in place, with its subtasks: 1ma posts a note into it, and the agent reads its setup with `1ma bot whoami` and runs the same tools with `1ma bot call <tool>` until its session restarts with them. This works with any provider.

Ask any agent outside a bot's tasks to create a bot, change one or hand a task to it: it uses `1ma bot create`, `update`, `assign` and `sections`, taking the role and instructions from the conversation. A bot's own task can change only that bot.

What happened while the plugin was off is caught up with at the next start: deleted tasks, continued ones, questions, failures and new work. Removing a bot deletes its letters, exchanges and activity log; its tasks stay.

Other plugins ask `bots.v1.forThread` which bot a task belongs to and which work areas it has. The plugin works on its own: without a bots sidebar the regular 1ma panel stays as it is, and without plugins that read work areas the labels simply do nothing.

## Routines

A routine is a task a bot starts on its own at set times, with the project, model and permission mode chosen under **New tasks** on its page. Ask a bot in a task to set one up; it shows you a card to turn it on, and outside your own turn it can only propose one. The **Routines** tab next to the bots list shows every routine with search, filters and sorting: what it is doing now or when it runs next, a switch, a menu with **Run now**, **Pause** and **Delete**, and a page with its task and its runs, each linked to its task. **New routine** opens a task with the bot you pick that asks what to do and when. In a terminal: `1ma bot routines [<bot>]` and `1ma bot routine run|pause|resume|delete <routine>`.

## Settings

- **Mark idle bot tasks done after (hours)**: 0, off by default.
- **Letters per exchange between bots**: 6 by default. Your own message in a task starts a new exchange.
- **Letters per bot per hour**: 20 by default.
- **Keep bot letters and activity for (days)**: 0, everything kept, by default. Older records of bot activity and of who wrote to whom, and exchanges that ended, are deleted. Memory and instructions are never deleted, an exchange a task is still in stays, and tasks go only through the archive.

## Requirements

1ma 0.49 or newer. No account or external service; your agent provider's normal costs apply.

## Credits

Bot shapes, eyes and expressions are adapted from [bloub](https://github.com/jeremy-prt/bloub) by Jérémy Perret (MIT); see `THIRD_PARTY_NOTICES.md`.
