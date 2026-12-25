# Rolling out plugins to a Linux server

`node scripts/release-linux.mjs [commit]` installs on the server the plugins of
one commit of `main` (without an argument, the latest one) and records how it
ended. You can run the command from any copy of the repository: the script of
the commit being rolled out does the work, and the copy itself does not change.

## Where things are

- `~/.local/share/1ma/releases/<commit>/`: the folder of the rolled-out commit.
  The plugin runs directly from it. Folders that something runs from, and the
  last three, stay; the rollout itself deletes the others.
- `~/.local/share/1ma/releases/record.json`: the record: what is installed, the
  last verified rollout and the attempts. Do not edit it by hand.
- `~/.local/share/1ma/release.lock`: one rollout per server at a time.

A rollout touches only plugins that are already installed from its folders. It
takes a new plugin, or a plugin installed from another place, with
`--add=<id>`. Plugins built into the application are updated together with it.

## How it ended

| Code | What it means                                            | What to do                                                 |
| ---- | -------------------------------------------------------- | ---------------------------------------------------------- |
| 0    | rolled out and verified                                  | nothing                                                    |
| 2    | refused, nothing changed on the server                   | read the reason; the reply names the flag that removes it  |
| 10   | did not work, the server went back to the last rollout   | fix the cause, then `--retry-of=<attempt>` or a new commit |
| 11   | did not work and not everything went back                | look at the named plugins now                              |
| 12   | the commit folder did not build, the server is untouched | fix the cause, then `--retry-of=<attempt>`                 |
| 64   | wrong arguments                                          | fix the command                                            |
| 65   | the record cannot be read                                | do not delete it; find out who wrote it                    |
| 74   | the record cannot be read from or written to disk        | check the disk and permissions                             |
| 75   | the server, the queue or GitHub is busy                  | try again later                                            |

"Rolled out and verified" means that every plugin that worked before the rollout
works after it too, even if the rollout did not change it. If it now waits for
settings, that is a failure: the server goes back to the last rollout. If the
plugin still does not work after going back, rollouts do not pass until it is
configured or turned off. A plugin that was already waiting for settings before
the rollout does not block it.

`--allow-older` installs a commit older than the rolled-out one. Before it and
before `--retry-of`, stop automatic rollouts, otherwise the next one moves the
server forward again.

## The first rollout

Before this script the plugins ran from one shared tree
`~/.local/share/1ma/release`. The first rollout finds them there and moves them
to a commit folder. There is no verified rollout before it, so a failure of the
first one always ends with code 11, even if the plugins went back to the old
tree.

Delete the old tree by hand when `1ma plugin list --json` no longer shows any
plugin from it:
`git worktree remove ~/.local/share/1ma/release`.
