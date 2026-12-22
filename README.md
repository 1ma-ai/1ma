# 1ma

1ma («one man army») is a desktop app where one person runs a team of AI agents:
give tasks to Claude Code, Codex and other agents, follow their work in one
window, and keep bots with their own role and memory.

It is free and open source. Working as a team? See [1ma for companies](#1ma-for-companies).

## Download

| System                            | How                                                                                 |
| --------------------------------- | ----------------------------------------------------------------------------------- |
| macOS, Apple silicon              | the `.dmg` from [Releases](https://github.com/1ma-ai/1ma/releases)                  |
| Linux and servers, in the browser | the `1ma-server` package from the same page; needs [Node.js](https://nodejs.org) 24 |

These are early builds. The Mac app is not signed with an Apple certificate yet,
so macOS asks you to confirm the first start: System Settings → Privacy &
Security → Open Anyway.

To remove 1ma, see [docs/uninstall.md](docs/uninstall.md).

## 1ma for companies

AI transformation for companies that need results today:

- **1ma for your company:** one platform for people and AI agents, on our servers
  (1ma Cloud) or on yours (1ma Enterprise).
- **AI teammates that get work done:** we build them for your processes, run them and
  look after them. Your team works with them in Slack or Telegram.
- **Services:** diagnostics, implementation and training.

The first call is free: **[1ma.ai](https://1ma.ai)**

## Built on bb

1ma is built on [bb](https://github.com/get-bb/bb), an open source app under the
MIT License. We add our plugins (`plugins/`), a short series of
changes (`desktop/patches/`) and our name and icons. 1ma is a separate product: the
authors of bb do not make, check or support it. Please report problems with 1ma
[here](https://github.com/1ma-ai/1ma/issues), not to bb.

## What you may do

The code in this repository is under the [MIT License](LICENSE). You may use it for
free, at work too, change it, share it and sell what you build with it. Keep the
license text with the copies.

The name 1ma and its logo are not part of that license: see
[TRADEMARKS.md](TRADEMARKS.md).

[1ma for companies](#1ma-for-companies) is a separate paid product. Its code is not in
this repository.

## Development

You need Node.js 24 and pnpm (through corepack).

```sh
corepack enable
pnpm install
pnpm run check
pnpm run build
```

```
plugins/      1ma plugins
desktop/      how the app is built from bb
marketplace/  the 1ma plugin list for bb
docs/         decisions and guides
```

Rules for people and agents: [AGENTS.md](AGENTS.md) and
[CONTRIBUTING.md](CONTRIBUTING.md).
