<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/banner-dark.webp">
  <img src="docs/readme/banner-light.webp" width="100%" alt="herdr-mobile inbox on a phone showing spaces, bots, and latest reports, and Clean Reader with a dictated reply">
</picture>

# herdr-mobile

Your Herdr coding agents, in your pocket. Read clean output, toggle the live terminal, reply by voice or photo, and open reports over Tailscale.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/demo-dark.webp">
  <img align="right" width="250" src="docs/readme/demo-light.webp" alt="Open a space in Clean Reader, dictate a reply, then open a rendered HTML report">
</picture>

## Why

- **One clean Inbox for spaces, bots, and reports.** Green badges count working agents in each space, bots show unread summaries and age, and your newest reports sit right below a bottom-anchored dock (**Inbox**, **Reports**, **Speak**).
- **Clean Reader by default, Raw TTY one tap away.** Open Markdown prose highlights technical entities inline, collapses tool bursts and noisy diffs until tapped, parses `<hc>` inter-agent cards, keeps live progress on one line, and loads deep scrollback (`Load earlier`), with a top-right **TTY** toggle into the full `xterm.js` terminal and key bar.
- **Voice, text, photos, and clipboard paste.** Tap **Speak** on the dock to route a new task to the right space, or tap the mic inside any thread to dictate, attach photos, or paste screenshots straight from the clipboard.
- **Built for iPhone safe areas and quiet focus.** Fixed headers clear the status bar, notifications default off (`HM_DEFAULT_NOTIFICATIONS=off`), and live updates never eat taps.
- **Reports, ready to read.** HTML, Markdown, PDF, and images from local folders or [Folio](https://github.com/StefMVP/folio), newest first.
- **Only you get in.** No cloud and no account. Only your Tailscale devices.

It is a web app that you add to your home screen. You do not need an app store.

<br clear="right">

<table>
  <tr>
    <td align="center" width="25%">
      <picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/inbox-dark.webp"><img src="docs/readme/inbox-light.webp" alt="Unified inbox showing spaces, bots, latest reports, and bottom dock"></picture>
      <br><b>Inbox</b><br><sub>Spaces, bots, and reports</sub>
    </td>
    <td align="center" width="25%">
      <picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/reader-dark.webp"><img src="docs/readme/reader-light.webp" alt="Clean Reader view with open prose, highlighted entities, collapsed tool and diff bursts, structured hc worker card, 1-line live status, and Esc Reply Mic footer"></picture>
      <br><b>Clean Reader</b><br><sub>Readable output, 1-tap TTY</sub>
    </td>
    <td align="center" width="25%">
      <picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/voice-dark.webp"><img src="docs/readme/voice-light.webp" alt="Unified voice and photo compose sheet over a live thread"></picture>
      <br><b>Voice &amp; Compose</b><br><sub>Dictate, attach, or paste</sub>
    </td>
    <td align="center" width="25%">
      <picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/report-dark.webp"><img src="docs/readme/report-light.webp" alt="Rendered HTML report with speed bars under a fixed top header"></picture>
      <br><b>Reports</b><br><sub>Agent reports, rendered</sub>
    </td>
  </tr>
</table>

## Works with your desktop

The phone and your computer show the same agents. herdr-mobile reads live state from `herdr-core` on your computer, so spaces, terminals, and read marks stay in sync with the [Herdr desktop app](https://github.com/herdrdev/herdr-app). Pair your desktop app with [herdr-mods](https://github.com/StefMVP/herdr-mods) for the same Clean Reader, flowing sidebar, and zero-flash mute. Start a task at your desk, reply from your phone, and continue at your desk.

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
- Reports are built in and need no other server. The app lists files under `HM_REPORT_ROOTS` (default `~/reports`). Optionally set `HM_FOLIO_URL` (for example `http://127.0.0.1:7795`) to read reports from a local [Folio](https://github.com/StefMVP/folio) HTTP API, falling back to `HM_REPORT_ROOTS` if unreachable.

</details>

## Try it without Herdr

```sh
bun install && bun run build && bun scripts/demo.ts   # sample data on http://127.0.0.1:7799
```

Open it at phone size in your browser's device mode. `HM_DEMO_TICK=50` also sends state updates every 50 ms, like busy agents.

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

Use herdr-mobile when you use Herdr and want Clean Reader, voice replies, reports, and no app store. Use a store app when you need push alerts. Use a tool from the second table when you do not use Herdr.

## Configure

Put settings in `~/.config/herdr-mobile/env`. The server does not start without the first two.

```sh
HM_ALLOWED_LOGINS=you@example.com              # required: Tailscale logins
HM_ALLOWED_DEVICES=desk,my-phone               # required: Tailscale device names
HM_DEFAULT_NOTIFICATIONS=off                   # optional: off | all (default off)
HM_DEFAULT_TERMINAL_VIEW=clean                 # optional: clean | tty (default clean)
HM_REPORT_ROOTS=~/reports:~/code/*/reports     # report folders; "*" matches one folder level
HM_FOLIO_URL=http://127.0.0.1:7795             # optional: Folio HTTP API (falls back to HM_REPORT_ROOTS)
HM_PROJECT_DIRS=~/code                         # project folder roots for New space search (default ~)
HM_HOME_FILES=1                                # open home-folder file paths that agents print (default off)
HM_LINK_PREFIXES=http://localhost:8766/files/  # optional: URL prefixes that also point at home files
HM_PORT=7791
```

<details>
<summary><b>How each screen works</b></summary>

- **Inbox.** Shows spaces ordered by live activity, followed by bots (read from `~/.local/share/herdr-bots/state.json` or `HM_BOTS_STATE`) and your most recent reports. Tap any space to open its lead terminal. Swipe right to toggle read state; swipe left to send Esc.
- **Clean Reader &amp; Raw TTY.** Agent sessions open in Clean Reader with open Markdown prose, inline entity highlights, collapsed tool and diff bursts (tap to expand), structured `<hc>` worker cards, a 1-line live status bar, progressive scrollback (`Load earlier` up to 5,000 lines), and an **Esc / Reply / Mic** footer. Tap **TTY** in the header to switch to the full `xterm.js` terminal with key bar.
- **Voice Dispatch &amp; Compose.** Tap **Speak** on the bottom dock to start or route a task by voice, text, photo, or clipboard paste. Tap the mic inside a thread to reply with the same toolbar. Tap outside any sheet to dismiss.
- **Reports.** HTML, Markdown, PDF, and image files under your configured roots or Folio API, newest first. Filter by search or time window.
- **New space &amp; Settings.** Create a space from recent or project folders (`+`), switch theme, default view (`Clean` or `TTY`), text size, or notification mode in Settings.

</details>

<details>
<summary><b>Security</b></summary>

- The server listens on `127.0.0.1` only. `tailscale serve` is the only way in.
- A request must have a `Tailscale-User-Login` in the allowed logins, and `tailscale whois` of the caller must give the same login and an allowed device.
- Hidden files and folders are never served.

</details>

## Develop

```sh
bun run check                                       # types, lints and unit tests
scripts/deploy.sh                                   # after a merge: build, restart, check the served build
bun test/e2e/stagehand.ts <url> <terminal> /tmp/hm-e2e
bun scripts/demo.ts & bun scripts/readme-media.ts   # README images from the demo (needs ImageMagick, ffmpeg)
```

The Stagehand walkthrough runs a local Chromium at phone size. It opens only the terminal that you name, and it refuses a terminal that reports agent status. Make a test terminal with `hc run --bg --name hm-e2e bash`. Set `HM_E2E_SPEECH` to a WAV file of speech to test dictation.

## License

MIT. See [LICENSE](LICENSE).
