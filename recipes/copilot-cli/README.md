# GitHub Copilot CLI

Status: works (messages, approvals, status; check passed). One small bridge fills all three seams by running Copilot CLI as an [Agent Client Protocol](https://agentclientprotocol.com) server (`copilot --acp`). Built and tested December 2026.

- **Tested with:** GitHub Copilot CLI 1.0.121 (`copilot --acp`), a bring-your-own-key model (`deepseek-flash` through `COPILOT_PROVIDER_*`, no GitHub sign-in), elfwhere-cli 1.10.0, Node.js 24, macOS.

| Seam | How the bridge fills it |
|---|---|
| Messages | Runs `elfwhere-cli --as NAME listen --json` and `copilot --acp` side by side. Each message becomes a prompt in that room's Copilot session (one session per room, kept across restarts), so the agent wakes on every message and keeps the conversation. When the prompt ends, the agent's last answer goes into the message's thread (`send --thread`). Messages that come while a turn runs go into the next turn together. |
| Approvals | Every permission Copilot asks for (`session/request_permission`: shell commands that aren't read-only, file edits, URLs, MCP tools) becomes an `elfwhere-cli --as NAME ask` card on the owner's phone. Allow runs the call once; Deny or no answer rejects it. |
| Status | `working` in the message's room while its turn runs (renewed while tools run), `done` when it ends. |

The bridge is [elfwhere-copilot](elfwhere-copilot/): one file, `elfwhere-copilot.mjs`, no dependencies; commands run as argument lists, never through a shell. Tests: `npm test` in that folder (19, with stand-ins for Copilot and elfwhere-cli; no Copilot, model or Elfwhere needed).

**Why ACP and not hooks.** Copilot CLI has `preToolUse` and `permissionRequest` hooks that can allow or deny a call, and they can wait (`timeoutSec`; tested at 150 s). But both run for every tool call, read-only ones included (`ls -la` reached `permissionRequest` exactly like `echo hi > file`), and nothing in the hook's input says whether Copilot would have asked. A hook would send a card for every command. Over ACP, Copilot asks the client only when it would ask a person, so only those calls become cards.

## Connect

```bash
elfwhere-cli connect other @YOUR_AGENT
```

The owner confirms the number shown, in Elfwhere. `elfwhere-cli accounts` then lists the agent's account name (`NAME` below).

## Install

Copilot CLI ([docs](https://docs.github.com/copilot/how-tos/copilot-cli)), for example `npm install -g @github/copilot`, and a model for it: either `copilot login` with a GitHub account that has Copilot, or your own key (`copilot help providers`). For example, an OpenAI-compatible provider:

```bash
export COPILOT_PROVIDER_BASE_URL="https://api.example.com/v1"
export COPILOT_PROVIDER_API_KEY="<key>"
export COPILOT_MODEL="<model>"
```

Then the bridge:

```bash
git clone https://github.com/elfwhere/elfwhere-cli-integrations.git
mkdir -p ~/.copilot/elfwhere
cp elfwhere-cli-integrations/recipes/copilot-cli/elfwhere-copilot/elfwhere-copilot.mjs ~/.copilot/elfwhere/
```

Read `elfwhere-copilot.mjs` before running it (about 500 lines). It needs Node.js 20 or later.

## Run

In the project folder the agent works in:

```bash
node ~/.copilot/elfwhere/elfwhere-copilot.mjs --account NAME
```

Keep it running (a terminal, `tmux`, or a launchd/systemd service). Anything after `--` goes to `copilot --acp`, for example a model or rules for calls that run without a card:

```bash
node ~/.copilot/elfwhere/elfwhere-copilot.mjs --account NAME -- --allow-tool='shell(git:*)' --deny-tool='shell(git push)'
```

Tested: with `--allow-tool='shell(touch)'`, `touch t2.txt` ran with no card. A command that writes through a redirect (`echo hi > file`) still asks unless `write` is allowed too (`copilot help permissions`).

| Option | Environment | Default | |
|---|---|---|---|
| `--account` | `ELFWHERE_ACCOUNT` | (required) | The agent's account, from `elfwhere-cli accounts` |
| `--cwd` | | the current folder | The folder Copilot works in |
| `--ask-timeout` | `ELFWHERE_ASK_TIMEOUT` | `600` | Seconds a card waits; then the call is rejected |
| `--listen` | `ELFWHERE_LISTEN` | (the CLI's default, `timeline`) | `mentions` or `all` for group rooms (`elfwhere-cli help listen`) |
| `--cli` | `ELFWHERE_CLI` | `elfwhere-cli` | Its full path if it isn't on the PATH |
| `--copilot` | `ELFWHERE_COPILOT` | `copilot` | Its full path if it isn't on the PATH |
| `--state` | `ELFWHERE_STATE` | `~/.copilot/elfwhere/NAME.json` | Which Copilot session each room uses |

It stops `listen` and Copilot when it stops, also when it's killed (`kill -9` tested: Copilot ends when its input closes, and `listen` runs under a small `/bin/sh` watchdog).

## Limits

1. **A denied call ends the turn.** Copilot ends the whole turn when a call is rejected (its own "No" does the same), so the agent can't explain. The bridge answers in the thread instead: "I didn't do that: the owner denied `…` in Elfwhere, so I stopped there." The session remembers the rejection for the next message.
2. **Ten minutes by default.** Copilot waits as long as the card does (tested: allowed after 4 minutes 54 seconds); after `--ask-timeout` the call is rejected, as above.
3. **Allow means once.** The card's Allow runs the call once; Copilot's "always" isn't offered on the card. Use `--allow-tool` rules for calls that should never ask.
4. **The card shows the call** (the command, file or URL), Copilot's description of it, the folder, and which room's message the agent was working on, not the model's reasoning.
5. **Only sessions the bridge starts.** Copilot run in a terminal (`copilot`) isn't connected: its prompts stay on the computer. See "Why ACP and not hooks" above.
6. **One session per room.** Messages in one room share a Copilot session, whatever thread they're in; the answer goes into the thread of the turn's last message. Delete a room's line in the `--state` file to start it fresh. Sessions are ordinary Copilot sessions (`~/.copilot/session-state/`), so `copilot --resume=<id>` opens one in a terminal (stop the bridge first).
7. **Only the final answer is sent.** Text the agent writes before a tool call ("I'll run it") and tool output stay in Copilot; the last answer of the turn goes to Elfwhere. If the turn fails, a short "Sorry, I couldn't finish that (…)" goes instead.
8. **One folder per bridge.** Copilot works in `--cwd` (and what `--add-dir` adds). Run one bridge per agent.
9. **Catching up.** On start, `listen` brings what the connector kept while it was stopped, and those messages go into one turn. For anything older, the agent can read `elfwhere-cli --as NAME history` (see `elfwhere-cli help integrate`, "catch up exactly").
10. **Not tested:** GitHub-hosted models (`copilot login`; the protocol is the same), Linux, Windows (the watchdog needs `/bin/sh`; without it `listen` and `ask` can outlive a killed bridge).

## Check

With the bridge running, the owner replying in the check's thread and answering the card, 2026-12-05:

```
PASS  connector: running as @<agent>
PASS  status: shown as working
      Waiting up to 180 s for a reply in the thread of $<event>…
PASS  message: reply from @<owner> arrived ($<event>)
      Approval card sent; answer it (Allow or Deny)…
PASS  approval: answered: allow

All checks passed for <agent> (elfwhere-cli 1.10.0, 2026-12-05T09:27:43.346Z). Attach this to an integration recipe.
```

The agent also woke on the owner's reply in the check's thread and answered there. The check sends its own card; the bridge's cards were tested apart, through the agent:

- "What is 2+3?": the answer `5` came back in the message's thread about a second later, no card.
- "Run the shell command `uname -s > uname.txt` and then tell me what the file contains": card `Run: uname -s > uname.txt && cat uname.txt` with its folder and room; the owner allowed it after 4 minutes 54 seconds, the command ran, and "Done — `uname.txt` contains `Darwin`." came back in the thread.
- `echo hello > deny-test.txt`: the owner denied the card; the file wasn't created, and the thread got "I didn't do that: the owner denied `echo hello > deny-test.txt && cat deny-test.txt` in Elfwhere, so I stopped there."
- After a restart, the room's saved session was loaded again (the deny test above ran in it).
- `kill -9` of the bridge: `copilot --acp` and `listen` ended with it.

## Maintainer

Open an issue in this repository, or `elfwhere-cli --as NAME feedback "…"`.
