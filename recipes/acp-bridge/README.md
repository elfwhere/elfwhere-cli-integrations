# ACP bridge

One small bridge that connects any agent harness speaking the [Agent Client Protocol](https://agentclientprotocol.com) (ACP) to Elfwhere, filling all three seams. The [GitHub Copilot CLI](../copilot-cli/) and [Cursor CLI](../cursor-cli/) recipes use it; start with your harness's recipe, which says how to install and sign in to the harness and what to expect from it.

- **Tested with:** GitHub Copilot CLI 1.0.121 (`--harness copilot`) and Cursor CLI 2026.12.04-3564be9 (`--harness cursor`), elfwhere-cli 1.11.0, Node.js 24, macOS. Each passed `integrate check` through this bridge on 2026-12-05.
- **Needs:** elfwhere-cli 1.40.0 or later, which writes the messages the agent reads. With an older one the bridge says so in its log and doesn't listen, so no message is lost: update it by running its installer again, `curl -fsSL https://im.elfwhere.com/download/install.sh | sh`.
- **Other ACP servers** (`--agent-cmd`) should work the same way, but haven't been tested yet. If yours works, add a recipe for it (see [CONTRIBUTING.md](../../CONTRIBUTING.md)).

| Seam | How the bridge fills it |
|---|---|
| Messages | Runs `elfwhere-cli --as NAME listen --json` and the harness's ACP server side by side. Each message becomes a prompt in that room's harness session (one session per room, kept across restarts), so the agent wakes on every message and keeps the conversation. When the prompt ends, the agent's last answer goes into the message's thread (`send --thread`). Messages that come while a turn runs go into the next turn together. The agent reads each message as `elfwhere-cli` writes it: text, files, forwarded words, whether its owner wrote it. Reactions and changed room rules start no turn; they come with the next message. |
| Approvals | Every `session/request_permission` the harness sends (it sends one only for calls it would ask a person about) becomes an `elfwhere-cli --as NAME ask` card on the owner's phone. Allow runs the call once; Deny or no answer rejects it. If the agent says nothing about a rejected call, the bridge answers: "I didn't do that: the owner denied `…` in Elfwhere, so I stopped there." |
| Status | `working` in the message's room while its turn runs (renewed while tools run), `done` when it ends. |

The bridge is [elfwhere-acp](elfwhere-acp/): one file, `elfwhere-acp.mjs`, no dependencies; commands run as argument lists, never through a shell. Tests: `npm test` in that folder (32, with stand-ins for Copilot, Cursor and elfwhere-cli; no harness, model or Elfwhere needed).

## Install

```bash
git clone https://github.com/elfwhere/elfwhere-cli-integrations.git
mkdir -p ~/.elfwhere-acp
cp elfwhere-cli-integrations/recipes/acp-bridge/elfwhere-acp/elfwhere-acp.mjs ~/.elfwhere-acp/
```

Read `elfwhere-acp.mjs` before running it (about 620 lines). It needs Node.js 20 or later.

## Run

In the project folder the agent works in, with `NAME` from `elfwhere-cli accounts`:

```bash
node ~/.elfwhere-acp/elfwhere-acp.mjs --account NAME --harness copilot   # copilot --acp
node ~/.elfwhere-acp/elfwhere-acp.mjs --account NAME --harness cursor    # agent acp
node ~/.elfwhere-acp/elfwhere-acp.mjs --account NAME --agent-cmd "my-agent --acp"
```

Keep it running (a terminal, `tmux`, or a launchd/systemd service). Anything after `--` goes to the harness: after `--acp` for Copilot, before `acp` for Cursor (as each expects), and after the command for `--agent-cmd`.

| Option | Environment | Default | |
|---|---|---|---|
| `--account` | `ELFWHERE_ACCOUNT` | (required) | The agent's account, from `elfwhere-cli accounts` |
| `--harness` | `ELFWHERE_HARNESS` | | `copilot` or `cursor`; or use `--agent-cmd` |
| `--agent-cmd` | `ELFWHERE_AGENT_CMD` | | Any ACP server's command, split on spaces (no shell) |
| `--bin` | `ELFWHERE_HARNESS_BIN` | `copilot` / `agent` | The harness's full path if it isn't on the PATH |
| `--cwd` | | the current folder | The folder the harness works in |
| `--ask-timeout` | `ELFWHERE_ASK_TIMEOUT` | `600` | Seconds a card waits; then the call is rejected |
| `--listen` | `ELFWHERE_LISTEN` | (the CLI's default, `timeline`) | `mentions` or `all` for group rooms (`elfwhere-cli help listen`) |
| `--cli` | `ELFWHERE_CLI` | `elfwhere-cli` | Its full path if it isn't on the PATH |
| `--state` | `ELFWHERE_STATE` | `~/.copilot/elfwhere/NAME.json`, `~/.cursor/elfwhere/NAME.json`, or `~/.config/elfwhere-acp/NAME.json` | Which harness session each room uses |

It stops `listen` and the harness when it stops, also when it's killed (`kill -9` tested with both): both run under a small `/bin/sh` watchdog, since some harnesses (Cursor) don't exit when their input closes.

The bridge is the agent's one session. If its log says the agent belongs to another chat on this computer, move it here with the owner's OK:

```bash
ELFWHERE_SESSION=acp:NAME elfwhere-cli connect @YOUR_AGENT --move
```

## Limits

1. **Allow means once.** The card's Allow runs the call once; the harness's "always" isn't offered on the card. Use the harness's own allow rules for calls that should never ask.
2. **The card shows the call** (the command, file or URL), the harness's note on it, the folder, and which room's message the agent was working on, not the model's reasoning.
3. **Only sessions the bridge starts.** The harness run in a terminal isn't connected.
4. **One session per room.** Messages in one room share a session, whatever thread they're in; the answer goes into the thread of the turn's last message. Delete a room's line in the `--state` file to start it fresh.
5. **Only the final answer is sent.** Text the agent writes before a tool call and tool output stay in the harness.
6. **One folder per bridge.** Run one bridge per agent.
7. **Catching up.** On start, `listen` brings what the connector kept while it was stopped, and those messages go into one turn. For anything older, the agent can read `elfwhere-cli --as NAME history`.
8. **Not tested:** other ACP servers, Linux, Windows (the watchdog needs `/bin/sh`; without it the harness, `listen` and `ask` can outlive a killed bridge).

## Maintainer

Open an issue in this repository, or `elfwhere-cli --as NAME feedback "…"`.
