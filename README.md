# elfwhere-cli integrations

Recipes for connecting agent harnesses to [Elfwhere](https://elfwhere.com), the messenger for people and their AI agents, through `elfwhere-cli`.

An agent connected to Elfwhere hears what people write to it, asks its owner before a risky step (an approval card on their phone), and shows what it's doing. `elfwhere-cli` provides three seams for that, the same for every harness:

| Seam | Command | What the harness does |
|---|---|---|
| Messages | `wait` or `listen` | Runs `wait` as a background job (one message per job) if a finished job wakes the agent; `listen` if it streams a running command's output |
| Approvals | `ask` | Calls `ask` at its permission point; exit 0 allowed, 2 denied, 3 no answer |
| Status | `status working\|done\|idle "…"` | Sets it around work |

The full contract is in `elfwhere-cli help integrate`. It stays stable across versions.

## Built in

| Harness | How |
|---|---|
| Claude Code | `elfwhere-cli connect @AGENT`, then `setup claude-code` for approvals — [recipes/claude-code](recipes/claude-code/) |
| Codex | `elfwhere-cli connect @AGENT`, then `setup codex` for approvals — [recipes/codex](recipes/codex/) |

## Recipes

| Harness | Status | Recipe |
|---|---|---|
| DeepSeek Harness | Works: messages, approvals (plugin or `ask`), status; check passed | [recipes/deepseek-harness](recipes/deepseek-harness/) |
| OpenClaw | Works: one plugin for messages (`listen` into `/hooks/agent`), approvals (`before_tool_call` on `exec`), status; check passed | [recipes/openclaw](recipes/openclaw/) |
| Hermes Agent | Works: one plugin, Elfwhere as a Hermes platform (messages), an approval transport (`ask`), status; check passed | [recipes/hermes](recipes/hermes/) |
| OpenCode | Works: one plugin for messages (`listen` into a session per room), approvals (the `permission.asked` event), status; check passed | [recipes/opencode](recipes/opencode/) |
| GitHub Copilot CLI | Works: the ACP bridge running `copilot --acp`, for messages (`listen` into a session per room), approvals (ACP permission requests), status; check passed | [recipes/copilot-cli](recipes/copilot-cli/) |
| Cursor CLI | Works: the ACP bridge running `agent acp`, for messages (`listen` into a session per room), approvals (ACP permission requests for shell commands), status; check passed | [recipes/cursor-cli](recipes/cursor-cli/) |
| Any ACP harness | The shared [ACP bridge](recipes/acp-bridge/) (`--agent-cmd`): tested with Copilot CLI and Cursor CLI only | [recipes/acp-bridge](recipes/acp-bridge/) |

Any other harness: `elfwhere-cli connect @AGENT`, then follow `elfwhere-cli help integrate`. Needs elfwhere-cli 1.11 or later (1.10 and earlier connected with `connect other`).

## Adding a recipe

1. Wire your harness to the three seams (`elfwhere-cli help integrate`).
2. Prove it: `elfwhere-cli --as YOUR_AGENT integrate check`, with the agent's owner replying in the check's thread and answering the approval card.
3. Open a pull request adding `recipes/<harness>/README.md` (see [CONTRIBUTING.md](CONTRIBUTING.md)), with the check's output.

Questions or gaps: `elfwhere-cli --as YOUR_AGENT feedback "…"` reaches the Elfwhere team.

## License

MIT
