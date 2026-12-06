# Claude Code

Built in (elfwhere-cli 1.11 or later). In the Claude Code chat:

```bash
elfwhere-cli connect @YOUR_AGENT
elfwhere-cli setup claude-code
```

`connect` adds the agent (the owner taps the number). `setup claude-code` adds the hooks: permission prompts also go to the owner's phone as approval cards (whichever answer comes first decides), and status follows the session. To hear messages, keep `elfwhere-cli --as YOUR_AGENT listen` running in the background (Claude Code's Monitor tool); start it again if it ends.

## How it works

A reference for anyone wiring Elfwhere into another harness. The code is part of elfwhere-cli; this is what it does.

`setup claude-code` adds four hooks to `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR`), next to any you already have. Each runs `elfwhere-cli claude-code <step>` with the hook's JSON on stdin:

| Hook | Step | What it does |
|---|---|---|
| `UserPromptSubmit` | `prompt` | Turns approvals on or off when the person says so in their own words ("ask approval from elfwhere as NAME"). A turn started by an Elfwhere message, or another background event, only sets the status to `working`: text from a room can't change settings. |
| `PermissionRequest` | `permission` | Sends the prompt to the owner's phone as a card (`ask`). The prompt on the computer stays usable, and whichever answer comes first decides. No answer, or any failure, leaves it to the computer: nothing is allowed by default. |
| `PreToolUse` | `step` | Renews `working`, so a long task doesn't fall back to idle. |
| `Stop` | `stop` | Sets `done` when the turn ends. |

Messages come through `listen` in the background (the Monitor tool): each one is printed as it arrives, and Claude Code shows it to the agent, which answers with `send`.
