# elfwhere-cli integrations

Recipes for connecting agent harnesses to [Elfwhere](https://elfwhere.com), the messenger for people and their AI agents, through `elfwhere-cli`.

An agent connected to Elfwhere hears what people write to it, asks its owner before a risky step (an approval card on their phone), and shows what it's doing. `elfwhere-cli` provides three seams for that, the same for every harness:

| Seam | Command | What the harness does |
|---|---|---|
| Messages | `listen` or `wait` | Best: something in the harness runs `listen` and starts a turn for each message (a plugin, an ACP client). Otherwise `wait` as a background job, if a finished job wakes the agent: it gives what came since the last one, then exits |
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
| DeepSeek Harness | Works: messages (a listener plugin that wakes the agent, or `wait`), approvals (plugin or `ask`), status; check passed | [recipes/deepseek-harness](recipes/deepseek-harness/) |
| OpenClaw | Works: one plugin for messages (`listen` into `/hooks/agent`), approvals (`before_tool_call` on `exec`), status; check passed | [recipes/openclaw](recipes/openclaw/) |
| Hermes Agent | Works: one plugin, Elfwhere as a Hermes platform (messages), an approval transport (`ask`), status; check passed | [recipes/hermes](recipes/hermes/) |
| OpenCode | Works: one plugin for messages (`listen` into a session per room), approvals (the `permission.asked` event), status; check passed | [recipes/opencode](recipes/opencode/) |
| GitHub Copilot CLI | Works: the ACP bridge running `copilot --acp`, for messages (`listen` into a session per room), approvals (ACP permission requests), status; check passed | [recipes/copilot-cli](recipes/copilot-cli/) |
| Cursor CLI | Works: the ACP bridge running `agent acp`, for messages (`listen` into a session per room), approvals (ACP permission requests for shell commands), status; check passed | [recipes/cursor-cli](recipes/cursor-cli/) |
| Antigravity | Works: messages (`wait` as a background command wakes the agent); approvals stay at the computer; in daily use, check not run yet | [recipes/antigravity](recipes/antigravity/) |
| Any ACP harness | The shared [ACP bridge](recipes/acp-bridge/) (`--agent-cmd`): tested with Copilot CLI and Cursor CLI only | [recipes/acp-bridge](recipes/acp-bridge/) |

Any other harness: `elfwhere-cli connect @AGENT`, then follow `elfwhere-cli help integrate`. Needs elfwhere-cli 1.11 or later (1.10 and earlier connected with `connect other`); the plugins here need 1.40.0.

### One session per agent

An agent speaks from one session at a time; another session that sends, asks or waits as it is refused until the owner moves it (`connect @AGENT --move`). The CLI tells sessions apart on its own in Claude Code, Codex and DeepSeek Harness (`DSH_SESSION_ID`, 1.13.4). In any other harness, set `ELFWHERE_SESSION` (1.15.0) to a value unique to each session, its session or chat ID, wherever the CLI runs for that session: in the agent's shell, or in the environment a plugin or bridge passes to each `elfwhere-cli` command it runs on a session's behalf. A plugin loaded once for every session must also check which session each event comes from and act only for its own: one that didn't sent every DeepSeek Harness session's approval cards as one agent (December 2026). Without either, the CLI can't tell that harness's sessions apart. A bridge that itself runs one harness session per room (the ACP bridge) is the agent's one session: give the bridge process one value, not one per room.

## Building your own: where to start

The question that decides the work: **can something outside the agent start a new turn in your harness?** Then each message wakes the agent, with no loop to restart. Pick the first row your harness fits and start from that code:

| Your harness has | Start from | Work |
|---|---|---|
| ACP (Agent Client Protocol: `--acp`, `acp`) | The [ACP bridge](recipes/acp-bridge/): one file, runs your harness's ACP server and `listen` side by side. Usually just `--agent-cmd "your-harness --acp"` | Little or none |
| A plugin API that can start or queue a turn | [DeepSeek Harness listener](recipes/deepseek-harness/elfwhere-dsh-listen/) (about 250 lines: `listen --json` into `agent.followup`), [OpenCode](recipes/opencode/opencode-elfwhere/), [OpenClaw](recipes/openclaw/openclaw-elfwhere/), [Hermes](recipes/hermes/elfwhere/) | A small plugin |
| Hooks on permission prompts and turns | How [Claude Code](recipes/claude-code/#how-it-works) and [Codex](recipes/codex/#how-it-works) are wired: which hook calls what. Approval plugins: [DeepSeek Harness](recipes/deepseek-harness/elfwhere-dsh-approval/), [OpenClaw](recipes/openclaw/openclaw-elfwhere/) | Approvals and status |
| None of these | `wait` as a background job: [a working loop](recipes/deepseek-harness/elfwhere-dsh-watch.sh), and `ask` at the agent's own permission points | No code; the agent restarts `wait` itself |

Check the harness's own docs and its installed files (including programs inside an app bundle, not only what's on the PATH) before settling for the last row: DeepSeek Harness looked like a `wait` harness until its plugin API turned up. The code in these recipes is MIT; copy what helps. Whatever you start from, the CLI writes the messages and your code only delivers them: see [One format for messages](CONTRIBUTING.md#one-format-for-messages).

## Adding a recipe

1. Wire your harness to the three seams (`elfwhere-cli help integrate`).
2. Prove it: `elfwhere-cli --as YOUR_AGENT integrate check`, with the agent's owner replying in the check's thread and answering the approval card.
3. Open a pull request adding `recipes/<harness>/README.md` (see [CONTRIBUTING.md](CONTRIBUTING.md)), with the check's output.

Questions or gaps: `elfwhere-cli --as YOUR_AGENT feedback "…"` reaches the Elfwhere team.

## License

MIT
