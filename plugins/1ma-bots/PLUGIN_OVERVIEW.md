Give recurring work a named AI coworker with its own instructions, memory, work areas and threads.

## What you get

- Coworkers with a name, role and look, created and edited on the **Coworkers** page. A look is a shape, an expression, a colour and a way of moving; in the sidebar the face moves while the coworker works, gets bored after 30 idle minutes and falls asleep after 2 hours.
- Named sections that group coworkers in the sidebar; a coworker's section can also be chosen on its page.
- A first thread in which a new coworker asks what its job is and writes its own instructions and key facts.
- Private coworker memory, at most 3,000 characters, that the coworker keeps up to date itself.
- Work areas such as dev, marketing or accounting. Other plugins read them to give a coworker their tools.
- Letters between coworkers, queued in the recipient's thread. The owner chooses whom each coworker may write to, and an exchange stops after a fixed number of letters.
- A **Coworker** row in a thread's Info tab to assign it to a coworker, and an activity log on each coworker's page.
- Manual **done** for coworker threads; idle threads can be marked done automatically if you turn it on.
- Coworkers archive their finished threads themselves and can bring them back. A coworker's thread is deleted for good a month after its last change in the archive; until then you restore it in Settings → Archived threads.

Type `@` and the first letters of a coworker’s name in New thread to start with that coworker’s memory, instructions and tools. The sidebar **+** and the coworker page’s **New thread** also select its project and seed an empty draft. Use the normal model and workplace pickers. In an existing thread a mention supplies the coworker’s name and role for that turn. Use **Assign** to transfer the thread.

## How it works

Coworker state lives in the plugin's own database on the 1ma server, never in project files. A thread started from a coworker belongs to the coworker from its first turn. In a coworker's threads 1ma adds the coworker's instructions, memory and the first coworkers it may write to, and gives the agent eight tools: `bot_read`, `bot_memory_update`, `bot_update_identity`, `bot_find`, `bot_message`, `bot_threads`, `bot_archive_thread` and `bot_restore_thread`.

A thread that already ran becomes the coworker's in place, with its sub-threads: 1ma posts a note into it, and the agent reads its setup with `1ma 1ma-bots whoami` and runs the same tools with `1ma 1ma-bots call <tool>` until its session restarts with them. This works with any provider.

Ask any agent outside a coworker's threads to create a coworker, change one or hand a thread to it: it uses `1ma 1ma-bots create`, `update`, `assign` and `sections`, taking the role and instructions from the conversation. A coworker's own thread can change only that coworker.

What happened while the plugin was off is caught up with at the next start: deleted threads, continued ones, questions, failures and new work. Removing a coworker deletes its letters, exchanges and activity log; its threads stay.

Other plugins ask `bots.v1.forThread` which coworker a thread belongs to and which work areas it has. The plugin works on its own: without a coworkers sidebar the regular 1ma panel stays as it is, and without plugins that read work areas the labels simply do nothing.

## Settings

- **Mark idle coworker threads done after (hours)**: 0, off by default.
- **Letters per exchange between coworkers**: 6 by default. Your own message in a thread starts a new exchange.
- **Letters per coworker per hour**: 20 by default.
- **Keep coworker letters and activity for (days)**: 0, everything kept, by default. Older records of coworker activity and of who wrote to whom, and exchanges that ended, are deleted. Memory and instructions are never deleted, an exchange a thread is still in stays, and threads go only through the archive.

## Requirements

1ma 0.49 or newer. No account or external service; your agent provider's normal costs apply.

## Credits

Coworker shapes, eyes and expressions are adapted from [bloub](https://github.com/jeremy-prt/bloub) by Jérémy Perret (MIT); see `THIRD_PARTY_NOTICES.md`.
