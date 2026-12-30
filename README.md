# gemini-desktop-ctl

High-level, backend-agnostic, concurrency-safe CLI wrapper and skill for orchestrating the macOS **Gemini Desktop** app (`com.google.GeminiMacOS`) via **Orca computer use** (`orca computer`).

## Features

- **Multi-agent orchestration & tracking**: Spawn multiple concurrent Gemini Desktop subagents (`spawn`), sync their live status (`agents --sync`), poll until completion (`poll`), and read clean deduplicated replies (`read`).
- **Bound to one chat**: `send`, `wait` and `approve` name their chat and check it again before acting. A title that matches several chats is an error, never a guess. `send` succeeds only once the message shows up in the chat.
- **Shares the app with its user**: Waits, then gives up, instead of switching chats while the user is typing in Gemini. Never overwrites an unsent message. A command that fails puts the user's chat back; if that is not possible, the result has a `warning`.
- **Self-healing tracker**: Follows renamed chats by comparing the first message with the agent's prompt. An agent whose chat cannot be found becomes `missing` instead of staying `running`.
- **Concurrency safety across sessions**:
  - Cross-process UI mutex (`~/.config/gemini-desktop-ctl/ui.lock`) with automatic queueing. Only a dead owner's lock is taken over.
  - Per-session `--namespace` isolation with atomic registry writes (`~/.config/gemini-desktop-ctl/agents.json`).
  - Uses macOS Accessibility `setValue` first so it never clobbers your system clipboard.
- **Model switching**: Inspect (`list-models`), switch (`set-model <name>`), or spawn directly on a specific model (`spawn --model <name>`).
- **Explicit human-in-the-loop approval**: Detects permission cards and supports passive alerts (`--notify-approval`) or explicit Telegram inline confirmation (`--tg-confirm` via `tg-notify --approve`). A confirmation counts only for the chat and request it showed, and clicks the narrowest permission ("Allow once"). Never auto-accepts silently.
- **One Telegram poller**: A bot allows one `getUpdates` caller. Whoever holds `127.0.0.1:18790` ([tg-switchboard](https://github.com/himanusia/tg-switchboard), `gemini-tg-bridge`, or a lone `--tg-confirm`) polls and passes taps on to the others. Set `TG_SWITCHBOARD_URL` to use another address.
- **Session crash auto-recovery**: Detects Gemini Desktop `"Couldn't continue this session"` / `"Try again"` error cards during `wait`, `poll`, and `read`, automatically clicks **Try again** with bounded backoff (`--max-retries <n>`, default `2`, or `--no-auto-retry`), and marks the agent `failed` if retries are exhausted. Also provides a manual `retry` command.
- **Backend-agnostic architecture**: UI automation is isolated behind `src/backends/orca-computer.mjs`, making it straightforward to add other macOS Accessibility/OS backends later.

## Installation

```bash
git clone git@github.com:himanusia/gemini-desktop-ctl.git
chmod +x gemini-desktop-ctl/bin/gemini-desktop-ctl.mjs
ln -sf "$(pwd)/gemini-desktop-ctl/bin/gemini-desktop-ctl.mjs" ~/.local/bin/gemini-desktop-ctl
```

## Quick Start

```bash
# Check status and available models
gemini-desktop-ctl status --json
gemini-desktop-ctl list-models --json

# Switch model
gemini-desktop-ctl set-model carbon --json

# Spawn concurrent subagents in an isolated namespace
gemini-desktop-ctl spawn --namespace demo --name worker-a --model helium "Summarize repo A" --json
gemini-desktop-ctl spawn --namespace demo --name worker-b "Summarize repo B" --return-to-prev --json

# Send to a named chat and wait for that answer
gemini-desktop-ctl send --to "Weekly report" --wait "Shorten it" --json

# Approve exactly the request that status showed (approvalRequest.id)
gemini-desktop-ctl approve "Weekly report" --yes --request <id> --json

# Poll until all complete and read replies
gemini-desktop-ctl poll --all --namespace demo --read --json

# Rename local tracker alias or clean up completed entries
gemini-desktop-ctl rename-agent worker-a worker-alpha --namespace demo
gemini-desktop-ctl clear-agents --namespace demo --completed-only
```

## Speed

Reading the window costs time per element, and a long transcript is most of it: about 6 s for a full read against 0.3 s for the sidebar. Commands read the sidebar where that is enough (`list-chats`, `switch-chat`, `poll`, waiting on a task). `status` and `read-reply` need the transcript, so do not call them in a tight loop. Orca forgets element indexes after about two minutes, so the first command after a pause does one full read.

Orca handles one request at a time. While anything else does a full read, even `list-chats` waits for it, so expect 0.2 to 0.5 s when Orca is free and 5 to 13 s behind a full read, or more when several are queued. A read is given 60 s and is not sent again after a timeout, because that would only make the queue longer.

## Tests

```bash
npm test
```

The tests run the real CLI against a fake Gemini and a fake Telegram. They touch neither the app nor your config.

## Notes & Limitations

- **Folders and titles up front**: `spawn --folder <path>` (repeatable) picks folders the user has connected before, so no permission card comes up; unknown ones are returned as `missingFolders`. `spawn --title` and `rename-chat` use the chat's `More actions` menu through macOS accessibility, so the calling process needs that permission.
- **Skill support**: Includes `SKILL.md` for direct installation as a Gemini skill.
