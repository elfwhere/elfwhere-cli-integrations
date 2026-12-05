# Cursor CLI

Status: works (messages, approvals, status; check passed). One small bridge fills all three seams by running Cursor CLI as an [Agent Client Protocol](https://agentclientprotocol.com) server (`agent acp`). Built and tested December 2026.

- **Tested with:** Cursor CLI 2026.12.04-3564be9 (`agent acp`), signed in with a free Cursor account, model Auto, elfwhere-cli 1.11.0, Node.js 24, macOS.

| Seam | How the bridge fills it |
|---|---|
| Messages | Runs `elfwhere-cli --as NAME listen --json` and `agent acp` side by side. Each message becomes a prompt in that room's Cursor session (one session per room, kept across restarts), so the agent wakes on every message and keeps the conversation. When the prompt ends, the agent's last answer goes into the message's thread (`send --thread`). Messages that come while a turn runs go into the next turn together. |
| Approvals | Every permission Cursor asks for (`session/request_permission`: shell commands outside its allowlist) becomes an `elfwhere-cli --as NAME ask` card on the owner's phone. Allow runs the call once; Deny or no answer rejects it, and the agent says so in the thread. |
| Status | `working` in the message's room while its turn runs (renewed while tools run), `done` when it ends. |

The bridge is [elfwhere-cursor](elfwhere-cursor/): one file, `elfwhere-cursor.mjs`, no dependencies; commands run as argument lists, never through a shell. Tests: `npm test` in that folder (23, with stand-ins for Cursor and elfwhere-cli; no Cursor, model or Elfwhere needed). It is an adapted copy of the [GitHub Copilot CLI bridge](../copilot-cli/), so each recipe stays one file to copy and can follow its own harness.

**Why ACP and not hooks.** Cursor CLI has hooks (`~/.cursor/hooks.json` or `<project>/.cursor/hooks.json`) whose `beforeShellExecution` and `preToolUse` can answer `allow`, `deny` or `ask`. But a hook runs before every command, and Cursor's own allowlist decides which ones need a person; a hook would have to repeat that logic or send a card for every command. Over ACP, Cursor asks the client exactly when it would ask a person, so only those calls become cards. (Its `stop` hook also didn't fire in `agent -p`.)

## Connect

```bash
elfwhere-cli connect @YOUR_AGENT
```

The owner confirms the number shown, in Elfwhere. `elfwhere-cli accounts` then lists the agent's account name (`NAME` below).

## Install

Cursor CLI, signed in:

```bash
curl https://cursor.com/install -fsS | bash
agent login
```

(Or set `CURSOR_API_KEY`.) Then the bridge:

```bash
git clone https://github.com/elfwhere/elfwhere-cli-integrations.git
mkdir -p ~/.cursor/elfwhere
cp elfwhere-cli-integrations/recipes/cursor-cli/elfwhere-cursor/elfwhere-cursor.mjs ~/.cursor/elfwhere/
```

Read `elfwhere-cursor.mjs` before running it (about 530 lines). It needs Node.js 20 or later.

## Run

In the project folder the agent works in:

```bash
node ~/.cursor/elfwhere/elfwhere-cursor.mjs --account NAME
```

Keep it running (a terminal, `tmux`, or a launchd/systemd service). Anything after `--` goes to `agent` before `acp`, for example a model:

```bash
node ~/.cursor/elfwhere/elfwhere-cursor.mjs --account NAME -- --model composer-2.5
```

Note that Cursor saves `--model` as its default model for every later `agent` run (tested: `~/.cursor/cli-config.json` changed); choose the model in Cursor (`/model`) if you'd rather not.

**Fewer cards.** Cursor asks about every shell command its allowlist doesn't cover, read-only ones included (`cat uname.txt` asked: "Not in allowlist: cat"). Allow the commands that should run without a card in the project's `.cursor/cli.json` (or `~/.cursor/cli-config.json` for all projects):

```json
{
  "permissions": { "allow": ["Shell(cat)", "Shell(ls)", "Shell(git status)"], "deny": [] }
}
```

Tested: with `Shell(cat)` allowed in the project, `cat uname.txt` ran with no card.

| Option | Environment | Default | |
|---|---|---|---|
| `--account` | `ELFWHERE_ACCOUNT` | (required) | The agent's account, from `elfwhere-cli accounts` |
| `--cwd` | | the current folder | The folder Cursor works in |
| `--ask-timeout` | `ELFWHERE_ASK_TIMEOUT` | `600` | Seconds a card waits; then the call is rejected |
| `--listen` | `ELFWHERE_LISTEN` | (the CLI's default, `timeline`) | `mentions` or `all` for group rooms (`elfwhere-cli help listen`) |
| `--cli` | `ELFWHERE_CLI` | `elfwhere-cli` | Its full path if it isn't on the PATH |
| `--agent` | `ELFWHERE_CURSOR` | `agent` | Cursor CLI's full path if it isn't on the PATH |
| `--state` | `ELFWHERE_STATE` | `~/.cursor/elfwhere/NAME.json` | Which Cursor session each room uses |

It stops `listen` and `agent acp` when it stops, also when it's killed (`kill -9` tested). Both run under a small `/bin/sh` watchdog, since `agent acp` doesn't exit when its input closes.

## Limits

1. **File edits don't ask.** In Cursor's agent mode, edits apply without a permission request (tested: a new file was written with no request), so only shell commands become cards. Use Cursor's `deny` rules, or a project the agent may change, for files that matter.
2. **Read-only commands ask too,** unless allowlisted (see "Fewer cards" above). Cursor's `--auto-review` didn't change this over ACP.
3. **Ten minutes by default.** Cursor waits as long as the card does (tested: allowed after about 2 minutes); after `--ask-timeout` the call is rejected.
4. **Allow means once.** The card's Allow runs the call once; Cursor's "Allow always" isn't offered on the card. Use the allowlist for calls that should never ask.
5. **The card shows the call** (the command), Cursor's note on it ("Not in allowlist: cat, uname"), the folder, and which room's message the agent was working on, not the model's reasoning.
6. **Only sessions the bridge starts.** Cursor run in a terminal (`agent`) isn't connected: its prompts stay on the computer. See "Why ACP and not hooks" above.
7. **One session per room.** Messages in one room share a Cursor session, whatever thread they're in; the answer goes into the thread of the turn's last message. Delete a room's line in the `--state` file to start it fresh.
8. **Only the final answer is sent.** Text the agent writes before a tool call ("I'll run it") and tool output stay in Cursor; the last answer of the turn goes to Elfwhere. If a denied call is the last thing in a turn and the agent says nothing after it, the bridge answers: "I didn't do that: the owner denied `…` in Elfwhere, so I stopped there."
9. **Language.** The agent is asked to answer in the language of the message, but Cursor's own settings can win: in testing, several answers to English messages came in Chinese.
10. **Claude Code hooks.** Cursor also runs hooks from `~/.claude/settings.json` by default. On a computer where `elfwhere-cli setup claude-code` installed its hooks, they act only for Claude Code sessions that opted in; the bridge's Cursor sessions sent nothing through them in testing.
11. **Cursor's background worker.** `agent acp` starts Cursor's own `worker-server`, which runs on for a while after the bridge stops and then exits by itself.
12. **One folder per bridge.** Cursor works in `--cwd`. Run one bridge per agent.
13. **Catching up.** On start, `listen` brings what the connector kept while it was stopped, and those messages go into one turn. For anything older, the agent can read `elfwhere-cli --as NAME history` (see `elfwhere-cli help integrate`, "catch up exactly").
14. **Not tested:** paid Cursor plans and other models than Auto (the protocol is the same), MCP tools and web fetches asking for permission, Linux, Windows (the watchdog needs `/bin/sh`; without it `agent acp`, `listen` and `ask` can outlive a killed bridge).

## Check

With the bridge running, the owner replying in the check's thread and answering the card, 2026-12-05:

```
PASS  connector: running as @<agent>
PASS  status: shown as working
      Waiting up to 120 s for a reply in the thread of $<event>…
PASS  message: reply from @<owner> arrived ($<event>)
      Approval card sent; answer it (Allow or Deny)…
PASS  approval: answered: allow

All checks passed for <agent> (elfwhere-cli 1.11.0, 2026-12-05T11:37:22.698Z). Attach this to an integration recipe.
```

The agent also woke on the owner's reply in the check's thread and answered there ("Got it — thanks for the reply."). The check sends its own card; the bridge's cards were tested apart, through the agent:

- "What is 2+3?": `5` came back in the message's thread, no card.
- "Run the shell command `uname -s > uname.txt` and then tell me what the file contains": card `Run: uname -s > uname.txt && cat uname.txt` with "Not in allowlist: cat, uname", its folder and room; the owner allowed it after about 2 minutes, the command ran, and the file's contents (`Darwin`) came back in the thread.
- `echo hello > deny-test.txt`: the owner denied the card; the file wasn't created, and the agent said in the thread that the command was rejected and not run.
- After a restart, the room's saved session was loaded again: asked which files it had been asked to create, the agent named both and said the second was denied.
- `cat uname.txt` with `Shell(cat)` in the project's `.cursor/cli.json`: no card, answered "It says: Darwin".
- `kill -9` of the bridge: `agent acp` and `listen` ended with it.

## Maintainer

Open an issue in this repository, or `elfwhere-cli --as NAME feedback "…"`.
