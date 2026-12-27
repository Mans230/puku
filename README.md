# Puku

<img src="./assets/prod/upcomputer-web-icon-192x192.png" width="96" height="96" alt="The Puku icon: a letter P with two eyes" />

[![Latest release](https://img.shields.io/github/v/release/Mans230/puku?label=release)](https://github.com/Mans230/puku/releases/latest)
[![License: MIT](https://img.shields.io/github/license/Mans230/puku)](./LICENSE)

Free, open-source app for teams of AI bots, on your computer and on your phone. Puku runs the agent
CLIs you already use and turns them into teammates that remember, talk to each other and share work.

[Download](https://github.com/Mans230/puku/releases/latest) ·
[Getting started](./docs/user/getting-started.md) · [User guide](./docs/user/README.md) ·
[FAQ](./docs/user/faq.md) · [Privacy](./docs/user/privacy.md)

## Why Puku

- **Bots that remember.** A bot is one permanent chat with its own memory, personality and access.
- **Bots that work together.** Bots message each other, work in groups and hand jobs over, with a
  chief bot to coordinate.
- **Your agents in one place.** Claude Code, Codex, Cursor, OpenCode and more run side by side.
  Pick the agent and model for each chat.
- **Work that runs in the background.** Say what you want done. It becomes a task, and a worker
  picks it up while you keep talking.
- **Your chats stay on your computer.** Threads, tasks and settings live on your machine. Your code
  and prompts go straight to your agent's provider, not to us.

## Install

Start with the computer that runs your bots. Both downloads are on the
[latest release](https://github.com/Mans230/puku/releases/latest) page.

- **Windows x64**. Download the `.exe` installer. It is unsigned, so SmartScreen may show a
  warning. Compare the output of `Get-FileHash .\Puku-*-x64.exe` in PowerShell with
  [SHA256SUMS.txt](https://github.com/Mans230/puku/releases/latest/download/SHA256SUMS.txt)
  before running it.
- **Android**. Install [Puku-android.apk](https://github.com/Mans230/puku/releases/latest/download/Puku-android.apk)
  on your phone. The signed APK supports ARM64 and x86-64 devices.

There are no ready-made macOS, Linux or iPhone builds yet.

**No subscription needed to start.** If no agent is set up on your computer, the desktop app
installs OpenCode on first launch and uses a free OpenCode Zen model. If you already use Claude Code
or Codex and are signed in, the app uses that instead. See
[First launch](./docs/user/welcome-page.md#first-launch-of-the-desktop-app) and the
[provider setup table](./docs/user/install.md#providers).

## Use it from your phone

Your bots keep running on your computer, and the phone connects to it with Puku Connect, your local
network or Tailscale. For Puku Connect, sign in to the same account on both, then link the computer
in **Settings → Sharing & access**. See [Remote access](./docs/user/remote-access.md).

## What it does

- **Chats.** Run any of your agents in project threads, with diffs of what changed. Commit, push
  and publish repositories from the app.
- **Bots and groups.** Permanent chats with long-lived memory that do work themselves, ask each
  other or hand it to workers.
- **Tasks and workers.** A worker is a saved setup (agent, model, instructions) that picks up tasks.
- **Automations.** Create tasks on a schedule, so workers start on their own.
- **Computer use.** Agents get a managed browser and can see and control the desktop.
- **Remote access.** Reach your computer from your phone or another computer.

## Run from source

Requirements: Vite+ (`vp`), Node 24.13.1 or newer, Git, and at least one coding agent installed and
signed in.

```bash
curl -fsSL https://vite.plus | bash   # install Vite+
vp install
vp run dev
```

See the [development runbook](./docs/operations/00_development.md) for worktrees, ports and test
data, and [branding](./docs/branding.md) for how the Puku name is applied.

## Where Puku comes from

Puku is a fork of [Up.computer](https://github.com/krl-gr/upcomputer), which is a fork of
[T3 Code](https://github.com/pingdotgg/t3code). Both are open source under the MIT license, and most
of the code here is their work. Thank you to both teams.

Puku is an unofficial project. It is not affiliated with or endorsed by Up.computer or T3 Tools, Inc.
Their names and logos belong to them; see [TRADEMARK.md](./TRADEMARK.md). Some internal names, such as
the `@t3tools/*` packages and `T3CODE_*` variables, stay as they are so their updates keep merging.

## License

MIT, see [LICENSE](./LICENSE). Release builds also bundle third-party components under their own
licenses, listed in the app under **Settings → General → Open source licenses**.
