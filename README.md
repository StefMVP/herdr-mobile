<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/banner-dark.webp">
  <img src="docs/readme/banner-light.webp" width="100%" alt="herdr-mobile inbox on a phone with the storefront space marked, and its live terminal with a dictated reply">
</picture>

# herdr-mobile

Your Herdr coding agents, in your pocket. Watch live terminals, answer by voice and read reports from anywhere, private to your Tailscale network.

<img align="right" width="250" src="docs/readme/demo.webp" alt="Open a space, dictate a reply to an agent, then read its report">

## Why

- **Your agents keep working when you leave the desk.** See every space at a glance. A green number counts the agents still at work.
- **Start work with one tap.** Tap the mic, say the task, and Voice Dispatch sends it to the right space. When it is not sure, it asks first.
- **Talk instead of type.** Tap **Dictate**, speak, and send a reply to any agent.
- **The real terminal.** Not a summary: the live terminal, with a key bar for esc, ctrl, tab, arrows and ^C.
- **Reports, ready to read.** HTML, Markdown, PDF and images from folders you choose, newest first.
- **Opens at once.** The app shows the last known state, then goes live over one connection.
- **Only you get in.** No cloud and no account. Only your Tailscale devices.

It is a web app that you add to your home screen. You do not need an app store.

<br clear="right">

<table>
  <tr>
    <td align="center" width="25%">
      <picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/inbox-dark.webp"><img src="docs/readme/inbox-light.webp" alt="Inbox with one row for each space"></picture>
      <br><b>Inbox</b><br><sub>Every space by state</sub>
    </td>
    <td align="center" width="25%">
      <picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/space-dark.webp"><img src="docs/readme/space-light.webp" alt="A space with its lead and three agents"></picture>
      <br><b>Spaces</b><br><sub>Lead first, then agents</sub>
    </td>
    <td align="center" width="25%">
      <picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/voice-dark.webp"><img src="docs/readme/voice-light.webp" alt="A dictated reply over a live terminal"></picture>
      <br><b>Voice</b><br><sub>Speak, check, send</sub>
    </td>
    <td align="center" width="25%">
      <picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/report-dark.webp"><img src="docs/readme/report-light.webp" alt="An HTML report with a speed chart"></picture>
      <br><b>Reports</b><br><sub>Agent reports, rendered</sub>
    </td>
  </tr>
</table>

## Works with your desktop

The phone and your computer show the same agents. herdr-mobile reads the live state from `herdr-core` on your computer, so spaces, terminals, and read and pinned marks are the same in the [Herdr desktop app](https://github.com/herdrdev/herdr-app) and on your phone. Start a task at your desk, reply from the couch, and continue at your desk.

## Quick start

You need Linux with systemd, [Bun](https://bun.sh), [herdr-core](https://github.com/herdrdev/herdr-core) (`hc`) on the same machine, and [Tailscale](https://tailscale.com).

```sh
bun install && bun run build
cp scripts/herdr-mobile.service ~/.config/systemd/user/   # set WorkingDirectory to this folder
mkdir -p ~/.config/herdr-mobile && $EDITOR ~/.config/herdr-mobile/env
systemctl --user enable --now herdr-mobile
tailscale serve --bg --https=9443 http://127.0.0.1:7791
```

Open `https://<machine>.<tailnet>.ts.net:9443` on your phone, then **Share › Add to Home Screen**.

<details>
<summary><b>Optional extras</b></summary>

- The [Herdr desktop app](https://github.com/herdrdev/herdr-app) (`herdr-app`) adds **new space** and **close**. Without it, these controls do not show.
- [Hex](https://github.com/anomalyco/hex) with Labs › Transcribe files on, and `ffmpeg`, add dictation. Without them, the mic does not show.
- Reports are built in and need no other server. The app lists the files in the folders of `HM_REPORT_ROOTS` (default `~/reports`). Optionally set `HM_FOLIO_URL` (for example `http://127.0.0.1:7795`) to read reports from a local [Folio](https://github.com/StefMVP/folio) HTTP API, falling back to `HM_REPORT_ROOTS` if unreachable.

</details>

## Try it without Herdr

```sh
bun install && bun run build && bun scripts/demo.ts   # sample data on http://127.0.0.1:7799
```

Open it at phone size in your browser's device mode. `HM_DEMO_TICK=50` also sends the state every 50 ms, like busy agents.

## Compared with other tools

Other Herdr phone apps:

| | Phones | Install | Network | Push alerts |
|---|---|---|---|---|
| **herdr-mobile** | Phone browser | Home-screen web app | Tailscale only | No |
| [Herdr mobile](https://herdr.dev/mobile) | iPhone, iPad, Android | App Store, Google Play | SSH | No |
| [Heeler](https://apps.apple.com/app/id6797263135) | iPhone, iPad | App Store | SSH | Yes |
| [Herdr Mobile Relay](https://github.com/0cv/herdr-mobile-relay) | iPhone, Android | Home-screen web app | WebRTC gateway, Cloudflare or Tailscale | Yes |

Not for Herdr:

| | Works with | Install | Network |
|---|---|---|---|
| [Claude Code Remote Control](https://code.claude.com/docs/en/remote-control) | Claude Code, paid plan | Claude app or web | Anthropic API |
| [Happy Coder](https://github.com/slopus/happy) | Claude Code, Codex and more | App Store, Google Play | Happy relay server |
| [T3 Code](https://github.com/pingdotgg/t3code) | Claude Code, Codex, OpenCode and more | App Store, Google Play, web | LAN, Tailscale or T3 Connect |

Use herdr-mobile when you use Herdr and want voice replies, reports and no app store. Use a store app when you need push alerts. Use a tool from the second table when you do not use Herdr.

## Configure

Put the settings in `~/.config/herdr-mobile/env`. The server does not start without the first two.

```sh
HM_ALLOWED_LOGINS=you@example.com          # required: Tailscale logins
HM_ALLOWED_DEVICES=desk,my-phone           # required: Tailscale device names
HM_REPORT_ROOTS=~/reports:~/code/*/reports # report folders; "*" matches one folder level (default ~/reports)
HM_FOLIO_URL=http://127.0.0.1:7795         # optional: delegate reports to Folio HTTP API (falls back to HM_REPORT_ROOTS)
HM_PROJECT_DIRS=~/code                     # project folder roots for New space search (default ~)
HM_HOME_FILES=1                            # open home-folder file paths that agents print (default off)
HM_LINK_PREFIXES=http://localhost:8766/files/  # optional: URL prefixes that also point at home files
HM_PORT=7791
```

<details>
<summary><b>How each screen works</b></summary>

- **Inbox.** Agents that report status, in this order: pinned, needs you, done, working, idle. **Leads** (the default) shows one row for each space. **All agents** shows every agent. The lead of a space has `herdr.role=lead` or `herdr.role=coordinator`; without either label, the lead is the first pane of the first tab. Swipe right to mark read or unread, swipe left to send Esc, hold for more actions.
- **Bots.** Bot spaces (made by `herdr-bot`) are not in the inbox or the spaces list. The **Bots** tab shows each bot with its newest summary; a tap opens its lead and marks it read. The app reads `~/.local/share/herdr-bots/state.json` (`HM_BOTS_STATE`).
- **Spaces.** The lead first, then the other terminals. Each row shows the newest text from the agent, the git branch, and a spinner or the time of the last change.
- **Terminal.** The live terminal (xterm.js) with a key bar. **Write** sends text and photos as one paste. The mic in **Write** dictates text.
- **Reports.** HTML, Markdown, PDF and image files under the report folders, newest first. Search, or show the last 2 hours, 24 hours or all. Pull down to scan again.
- **New and close.** Make a space (a folder and an agent), close a terminal, or close a space. Closing the last terminal of a space closes the space.

Seen and pinned state use the `herdr.seen` and `herdr.pinned` labels, so the desktop app and this app agree.

</details>

<details>
<summary><b>Security</b></summary>

- The server listens on `127.0.0.1` only. `tailscale serve` is the only way in.
- A request must have a `Tailscale-User-Login` in the allowed logins, and `tailscale whois` of the caller must give the same login and an allowed device.
- Hidden files and folders are never served.

</details>

## Develop

```sh
bun run check                                   # types, lints and unit tests
scripts/deploy.sh                               # after a merge: build, restart, check the served build
bun test/e2e/stagehand.ts <url> <terminal> /tmp/hm-e2e
bun scripts/demo.ts & bun scripts/readme-media.ts   # README images from the demo (needs ImageMagick, ffmpeg)
```

The Stagehand walkthrough runs a local Chromium at phone size. It opens only the terminal that you name, and it refuses a terminal that reports agent status. Make a test terminal with `hc run --bg --name hm-e2e bash`. Set `HM_E2E_SPEECH` to a WAV file of speech to test dictation.

## License

MIT. See [LICENSE](LICENSE).
