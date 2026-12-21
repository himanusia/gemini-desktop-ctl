# gemini-desktop-ctl

High-level, backend-agnostic, concurrency-safe CLI wrapper and skill for orchestrating the macOS **Gemini Desktop** app (`com.google.GeminiMacOS`) via **Orca computer use** (`orca computer`).

## Features

- **Multi-agent orchestration & tracking**: Spawn multiple concurrent Gemini Desktop subagents (`spawn`), sync their live status (`agents --sync`), poll until completion (`poll`), and read clean deduplicated replies (`read`).
- **Self-healing tracker**: Handles Gemini Desktop chat auto-renaming and sidebar index shifts by reconciling unmatched agents against the chat's first user heading (`promptPreview`).
- **Concurrency safety across sessions**:
  - Cross-process UI mutex (`~/.config/gemini-desktop-ctl/ui.lock`) with automatic queueing and stale-PID recovery.
  - Per-session `--namespace` isolation with atomic registry writes (`~/.config/gemini-desktop-ctl/agents.json`).
  - Uses macOS Accessibility `setValue` first so it never clobbers your system clipboard.
- **Model switching**: Inspect (`list-models`), switch (`set-model <name>`), or spawn directly on a specific model (`spawn --model <name>`).
- **Explicit human-in-the-loop approval**: Detects Accept/Approve/Allow buttons and supports passive alerts (`--notify-approval`) or explicit Telegram inline confirmation (`--tg-confirm` via `tg-notify --approve`). Never auto-accepts silently.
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

# Poll until all complete and read replies
gemini-desktop-ctl poll --all --namespace demo --read --json

# Rename local tracker alias or clean up completed entries
gemini-desktop-ctl rename-agent worker-a worker-alpha --namespace demo
gemini-desktop-ctl clear-agents --namespace demo --completed-only
```

## Notes & Limitations

- **Native `NSMenu` / right-click avoidance**: `gemini-desktop-ctl` intentionally avoids sending background right-clicks or opening native macOS `NSMenu` popups (such as toolbar `More actions`), because background AppKit menus can block manual pointer input. Use `rename-agent` for local tracker aliases.
- **Skill support**: Includes `SKILL.md` for direct installation as a Gemini skill.
