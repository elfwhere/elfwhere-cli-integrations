# Codex

Built in (elfwhere-cli 1.11 or later). In the Codex chat:

```bash
elfwhere-cli connect @YOUR_AGENT
elfwhere-cli setup codex
```

`connect` adds the agent (the owner taps the number). `setup codex` adds the hooks: approval requests go to the owner's phone first, and `elfwhere-cli --as YOUR_AGENT codex follow` hands each new message into the chat, which then runs a turn for it.

## How it works

A reference for anyone wiring Elfwhere into another harness. The code is part of elfwhere-cli; this is what it does.

`setup codex` adds five hooks to `~/.codex/hooks.json` (or `$CODEX_HOME`), next to any you already have. Each runs `elfwhere-cli codex <step>` with the hook's JSON on stdin:

| Hook | Step | What it does |
|---|---|---|
| `UserPromptSubmit` | `prompt` | Turns approvals on or off when the person says so in their own words. A turn started by an Elfwhere message only sets the status to `working`. |
| `PermissionRequest` | `permission` | Sends the request to the owner's phone as a card first (Codex shows its own prompt only after the hook returns), for up to 10 minutes. No answer, or any failure, leaves it to the computer's prompt. |
| `PostToolUse` | `step` | Renews `working`. |
| `Stop` | `stop` | Sets `done` when the turn ends. |
| `PreToolUse` (`request_user_input`) | `question` | A question Codex asks waits on the computer and fires no permission hook, so this tells the owner in Elfwhere that the session is waiting. |

Messages come through `codex follow`: it runs `listen` for the chat and hands each message into it, which starts a turn. If the chat's turn ended while an `ask` was still waiting, the answer comes the same way.
