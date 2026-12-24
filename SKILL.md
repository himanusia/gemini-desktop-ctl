---
name: gemini-desktop-ctl
description: Control the macOS Gemini Desktop app via the high-level, concurrency-safe gemini-desktop-ctl CLI over Orca computer use. Use whenever the user asks to spawn write-capable subagents in Gemini Desktop, orchestrate multiple concurrent Gemini Desktop chats, track or poll subagents across sessions, switch Gemini Desktop models (Helium, Neon, Carbon), or route approval prompts to explicit Telegram confirmation (--tg-confirm).
allowed-tools: client
---

# gemini-desktop-ctl

High-level, backend-agnostic, concurrency-safe CLI for controlling the macOS Gemini Desktop app (`com.google.GeminiMacOS`) via Orca computer use (`orca computer`).

## When to Use

- The user asks to spawn one or more write-capable subagents in Gemini Desktop instead of read-only Cloud VM subagents.
- The user wants to run multiple concurrent Gemini Desktop tasks and track, poll, or read their replies across sessions.
- The user wants to switch the active model (`Helium`, `Neon`, `Carbon`) in Gemini Desktop or spawn a subagent with a specific model.
- The user wants approval prompts in Gemini Desktop routed to explicit remote confirmation via Telegram (`--tg-confirm`) instead of manual desktop monitoring.

## Prerequisites

- Orca desktop app running on macOS with `orca computer` enabled and `~/Library/Application Support/orca` connected (use the `orca-bridge` workflow to execute CLI commands in Orca's persistent terminal outside the macOS sandbox).
- `gemini-desktop-ctl` installed on `PATH` (for example `~/.local/bin/gemini-desktop-ctl` symlinked to the repo `bin/gemini-desktop-ctl.mjs`).
- Optional: `tg-notify` configured when using `--notify-approval` or `--tg-confirm`.

## Steps

1. Inspect state or available models before dispatching work:

```bash
gemini-desktop-ctl status --json
gemini-desktop-ctl list-models --json
```

2. Switch models globally or per spawned subagent when needed:

```bash
gemini-desktop-ctl set-model carbon --json
gemini-desktop-ctl spawn --namespace my-session --name worker-1 --model helium "Your task prompt" --return-to-prev --json
```

3. Spawn multiple subagents safely under a dedicated `--namespace`:

```bash
gemini-desktop-ctl spawn --namespace review-run --name audit-a "Audit module A..." --json
gemini-desktop-ctl spawn --namespace review-run --name audit-b "Audit module B..." --return-to-prev --json
```

4. Poll and collect replies across all tracked subagents in the namespace:

```bash
gemini-desktop-ctl agents --namespace review-run --sync
gemini-desktop-ctl poll --all --namespace review-run --read --return-to "Your Main Chat" --json
gemini-desktop-ctl read audit-a --namespace review-run
```

Send a follow-up to an existing chat by name. Do not combine `switch-chat` with a separate `send`, because another session can switch chats in between:

```bash
gemini-desktop-ctl send --to "Exact chat title" --wait "Follow-up..." --json
```

5. Use explicit human-in-the-loop approval when running long tasks with `send --wait` or `wait`:

```bash
# Passive alert only
gemini-desktop-ctl send "Run task..." --wait --notify-approval --json

# Explicit Telegram confirmation (waits for user tap on Approve / Reject)
gemini-desktop-ctl send "Run task..." --wait --tg-confirm --json
```

6. Manage tracked aliases and clean up completed entries when finished:

```bash
gemini-desktop-ctl rename-agent worker-1 worker-final --namespace my-session
gemini-desktop-ctl clear-agents --namespace review-run --completed-only
```

## Gotchas

- **Never click native `NSMenu` or send right-click (`--mouse-button right`) in background mode.** macOS AppKit menus opened via background Accessibility can leave invisible modal state that blocks manual clicks in Gemini Desktop. Use `rename-agent` for local tracker aliases rather than attempting to open sidebar context menus.
- **Never auto-click approval buttons silently.** Only resolve Accept/Approve/Allow prompts manually or via `--tg-confirm` after explicit user confirmation.
- **Always pass `--namespace <session>` when multiple sessions share the CLI.** UI mutations automatically queue via `~/.config/gemini-desktop-ctl/ui.lock` (only a dead owner loses it), and namespaces keep each session's registry isolated.
- **Automatic session error recovery.** If Gemini Desktop shows `"Couldn't continue this session"` with a `Try again` button, `wait`, `poll`, and `read` automatically click `Try again` up to `--max-retries 2` (disable with `--no-auto-retry`) and mark the agent `failed` if retries are exhausted. Use `gemini-desktop-ctl retry` to trigger a manual retry on the active chat.
- **Expect chat auto-renaming.** Gemini Desktop renames new chats shortly after submission. `gemini-desktop-ctl` finds a renamed chat again by comparing its first message with `promptPreview`; if it cannot, the agent becomes `missing`.
- **The user comes first.** "The user is using Gemini" and "unsent text" mean nothing was sent: try again later, do not work around it. If the result has a `warning` about switching back, tell the user.
- **Clicks need Gemini on the current macOS Space.** `background_unavailable` means it is on another one. Do not use `--restore-window` without asking; it takes over the screen.
- **Ambiguous titles fail.** When several chats share a title or match a partial one, nothing is clicked. Pass a longer title.
- **`send` failing with "not confirmed" does not prove the message was not sent.** Look at the chat before sending again.
- **`poll` is `ok` only when every tracked agent completed.** Exit codes: 2 awaiting approval, 3 failed or missing, 124 timeout.
