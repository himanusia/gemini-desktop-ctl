# gemini-desktop-ctl

High-level CLI wrapper for controlling **Gemini Desktop** (`com.google.GeminiMacOS`) on macOS using a pluggable computer-use backend (default: `orca computer`).

## Commands

```bash
gemini-desktop-ctl status [--json]
gemini-desktop-ctl list-chats [--json]
gemini-desktop-ctl switch-chat "<query>" [--json]
gemini-desktop-ctl new-chat [--json]
gemini-desktop-ctl send "<prompt>" [--new-chat] [--wait] [--timeout <ms>] [--notify-approval] [--json]
gemini-desktop-ctl wait [--timeout <ms>] [--notify-approval] [--json]
gemini-desktop-ctl read-reply [--json]
```

## Architecture

- `bin/gemini-desktop-ctl.mjs` — Backend-agnostic high-level CLI commands.
- `src/tree-parser.mjs` — Accessibility tree parser for Gemini Desktop (`New chat`, sidebar chats, input box, `Stop response` state, assistant replies, and approval prompt detector).
- `src/backends/orca-computer.mjs` — Default backend adapter talking to `/usr/local/bin/orca computer ... --json` with `background=true` input (no focus stealing).

## Safety (Human-in-the-Loop)

`gemini-desktop-ctl` **never** auto-clicks `Accept`, `Approve`, `Allow`, or `Confirm` buttons. During `wait` / `send --wait`, if an approval card appears it pauses immediately, exits with code `2` (`status: "awaiting_approval"`), and can ping Telegram via `tg-notify` when `--notify-approval` is passed.
