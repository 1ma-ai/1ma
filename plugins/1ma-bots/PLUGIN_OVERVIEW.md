Give recurring work a named AI coworker with its own instructions, memory, work areas and tasks.

## What you get

- Coworkers with a name, role and look, created and edited on the **Coworkers** page. A look is a shape, an expression, a colour and a way of moving; in the sidebar the face moves while the coworker works, gets bored after 30 idle minutes and falls asleep after 2 hours.
- Named sections that group coworkers in the sidebar; a coworker's section can also be chosen on its page.
- A first task in which a new coworker asks what its job is and writes its own instructions and key facts.
- An optional **Goal**: one or two sentences with a result you can measure. The coworker sees it at the start of every task and routine run; only you change it.
- Private coworker memory, at most 3,000 characters, that the coworker keeps up to date itself.
- Work areas such as dev, marketing or accounting. Other plugins read them to give a coworker their tools.
- Letters between coworkers, queued in the recipient's task. The owner chooses whom each coworker may write to, and an exchange stops after a fixed number of letters.
- A **Coworker** row in a task's Info tab to assign it to a coworker, and an activity log on each coworker's page.
- Manual **done** for coworker tasks; idle tasks can be marked done automatically if you turn it on.
- A coworker can have its own Telegram bot: ask it to connect one, paste the token from @BotFather into the secure form and send the bot the pair code. Your messages to the bot become the coworker's tasks and its answers come back in Telegram. The token stays with 1ma.
- Coworkers archive their finished tasks themselves and can bring them back. A coworker's task is deleted for good a month after its last change in the archive; until then you restore it in Settings → Archived tasks.

Type `@` and the first letters of a coworker’s name in New task to start with that coworker’s memory, instructions and tools. The sidebar **+** and the coworker page’s **New task** also select its project and seed an empty draft. Use the normal model and workplace pickers. In an existing task a mention supplies the coworker’s name and role for that turn. Use **Assign** to transfer the task.

## How it works

Coworker state lives in the plugin's own database on the 1ma server, never in project files. A task started from a coworker belongs to the coworker from its first turn. In a coworker's tasks 1ma adds the coworker's instructions, memory and the first coworkers it may write to, and gives the agent eight tools: `coworker_read`, `coworker_memory_update`, `coworker_update_identity`, `coworker_find`, `coworker_message`, `coworker_tasks`, `coworker_archive_task` and `coworker_restore_task`.

A task that already ran becomes the coworker's in place, with its subtasks: 1ma posts a note into it, and the agent reads its setup with `1ma coworker whoami` and runs the same tools with `1ma coworker call <tool>` until its session restarts with them. This works with any provider.

Ask any agent outside a coworker's tasks to create a coworker, change one or hand a task to it: it uses `1ma coworker create`, `update`, `assign` and `sections`, taking the role and instructions from the conversation. A coworker's own task can change only that coworker.

What happened while the plugin was off is caught up with at the next start: deleted tasks, continued ones, questions, failures and new work. Removing a coworker deletes its letters, exchanges and activity log; its tasks stay.

Other plugins ask `bots.v1.forThread` which coworker a task belongs to and which work areas it has. The plugin works on its own: without a coworkers sidebar the regular 1ma panel stays as it is, and without plugins that read work areas the labels simply do nothing.

## Routines

A routine is a task a coworker starts on its own at set times, with the project, model and permission mode chosen under **New tasks** on its page. Ask a coworker in a task to set one up; it shows you a card to turn it on, and outside your own turn it can only propose one. The **Routines** tab next to the coworkers list shows every routine with search, filters and sorting: what it is doing now or when it runs next, a switch, a menu with **Run now**, **Pause** and **Delete**, and a page with its task and its runs, each linked to its task. **New routine** opens a task with the coworker you pick that asks what to do and when. In a terminal: `1ma coworker routines [<coworker>]` and `1ma coworker routine run|pause|resume|delete <routine>`.

## Settings

- **Mark idle coworker tasks done after (hours)**: 0, off by default.
- **Letters per exchange between coworkers**: 6 by default. Your own message in a task starts a new exchange.
- **Letters per coworker per hour**: 20 by default.
- **Keep coworker letters and activity for (days)**: 0, everything kept, by default. Older records of coworker activity and of who wrote to whom, and exchanges that ended, are deleted. Memory and instructions are never deleted, an exchange a task is still in stays, and tasks go only through the archive.

## Requirements

1ma 0.49 or newer. No account or external service; your agent provider's normal costs apply.

## Credits

Coworker shapes, eyes and expressions are adapted from [bloub](https://github.com/jeremy-prt/bloub) by Jérémy Perret (MIT); see `THIRD_PARTY_NOTICES.md`.
