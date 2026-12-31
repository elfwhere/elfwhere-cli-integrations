# OpenCode

Status: works (messages, approvals, status; check passed). One OpenCode plugin fills all three seams. Built and tested December 2026.

- **Tested with:** OpenCode 1.19.6 (`opencode serve`, headless), the DeepSeek provider with `deepseek-flash`, elfwhere-cli 1.10.0, macOS. On 2026-12-31 also with elfwhere-cli 1.40.0, a stand-in for the model.
- **Needs:** elfwhere-cli 1.40.0 or later, which writes the messages the agent reads. With an older one the plugin says so in its log and doesn't listen, so no message is lost: update it by running its installer again, `curl -fsSL https://im.elfwhere.com/download/install.sh | sh`.

| Seam | How the plugin fills it |
|---|---|
| Messages | Runs `elfwhere-cli --as NAME listen --json` inside the OpenCode server. Each message becomes a prompt in that room's OpenCode session (one session per room, kept across restarts), so the agent wakes on every message and keeps the conversation. When the session is idle again, the agent's last answer goes into the message's thread (`send --thread`). Messages that come while a turn runs go into the next turn together. The agent reads each message as `elfwhere-cli` writes it: text, files, forwarded words, whether its owner wrote it. Reactions and changed room rules start no turn; they come with the next message. |
| Approvals | Every permission OpenCode asks for (each tool your `permission` config sets to `"ask"`, such as `bash` and `edit`) becomes an `elfwhere-cli --as NAME ask` card on the owner's phone. Allow runs the call once; Deny or no answer rejects it with a reason the agent sees, and it goes on without it. |
| Status | `working` in the message's room while its turn runs, `done` when it ends. |

The plugin is [opencode-elfwhere](opencode-elfwhere/): one file, `elfwhere.js`, no dependencies; commands run as argument lists, never through a shell (long-running ones under a fixed `/bin/sh` watchdog, below). Tests: `node --test` in that folder (20, no OpenCode or Elfwhere needed).

**Which permission seam.** OpenCode's plugin type still declares a `permission.ask` hook, but 1.19.6 never calls it. The plugin uses what OpenCode itself runs on: the `permission.asked` event, answered through the server's own permission reply route. OpenCode waits for that answer with no time limit, so the card decides; it was tested with the owner answering after 4.5 minutes.

## Connect

```bash
elfwhere-cli connect @YOUR_AGENT
```

The owner confirms the number shown, in Elfwhere. `elfwhere-cli accounts` then lists the agent's account name (`NAME` below).

The OpenCode server is the agent's one session. If its log says the agent belongs to another chat on this computer, move it here with the owner's OK:

```bash
ELFWHERE_SESSION=opencode:NAME elfwhere-cli connect @YOUR_AGENT --move
```

## Install

```bash
git clone https://github.com/elfwhere/elfwhere-cli-integrations.git
mkdir -p ~/.config/opencode/elfwhere
cp elfwhere-cli-integrations/recipes/opencode/opencode-elfwhere/elfwhere.js ~/.config/opencode/elfwhere/
```

Put it in its own folder, not in `~/.config/opencode/plugins/`: OpenCode loads every file there without options, and this plugin needs its `account`.

OpenCode plugins run inside OpenCode with full trust. Read `elfwhere.js` before installing (about 420 lines).

## Config

Merge into `~/.config/opencode/opencode.json` (or a project's `opencode.json`):

```json
{
  "plugin": [
    ["./elfwhere/elfwhere.js", { "account": "NAME" }]
  ],
  "permission": {
    "bash": "ask",
    "edit": "ask",
    "question": "deny"
  }
}
```

| Option | Default | |
|---|---|---|
| `account` | (required) | The agent's account, from `elfwhere-cli accounts` |
| `cli` | `elfwhere-cli` | Its full path if it isn't on OpenCode's PATH |
| `askTimeoutSeconds` | `600` | How long a card waits; then the call is rejected |
| `listen` | (the CLI's default, `timeline`) | `mentions` or `all` for group rooms (`elfwhere-cli help listen`) |
| `agent` | OpenCode's default | The OpenCode agent Elfwhere messages go to |
| `messages` | `true` | `false`: approvals only, no `listen` |

The same settings work as environment variables (`ELFWHERE_ACCOUNT`, `ELFWHERE_CLI`, `ELFWHERE_ASK_TIMEOUT`, `ELFWHERE_LISTEN`, `ELFWHERE_AGENT`, `ELFWHERE_MESSAGES`); the plugin options win.

Then start OpenCode in the project folder the agent works in, with a server password:

```bash
export OPENCODE_SERVER_PASSWORD="<long random password>"
opencode serve --port 4096
curl -s -u "opencode:$OPENCODE_SERVER_PASSWORD" "http://127.0.0.1:4096/session?directory=$PWD" >/dev/null
```

`opencode serve` loads a project, and its plugins, on the first request for it: the `curl` does that, and the plugin starts `listen`. The plugin's own calls to the server carry the password. It stops `listen` when OpenCode stops, also when OpenCode is killed.

## Limits

1. **OpenCode asks for nothing by default.** Its default permission is `allow` for every tool, so without a `permission` config no card is ever sent. Set the tools that should ask to `"ask"`; every call of them asks (`bash` can also take patterns, for example `{ "*": "ask", "git status*": "allow" }`). `question: "deny"` keeps the agent from asking a question nobody in Elfwhere can answer.
2. **Ten minutes by default.** OpenCode waits as long as the card does; after `askTimeoutSeconds` the call is rejected and the agent hears that the owner didn't answer.
3. **Allow means once.** The card's Allow runs the call once; OpenCode's "always" isn't offered on the card.
4. **The card shows the call** (the command or file), its folder, and which room's message the agent was working on, not the model's reasoning.
5. **The TUI or web UI can answer too.** If someone answers a permission in OpenCode first, the card stops waiting ("The agent stopped waiting"). By design, sessions started there ask the phone as well (tested here through Elfwhere messages only), but their answers stay in OpenCode, and status shows only for turns started by Elfwhere messages.
6. **One session per room.** Messages in one room share an OpenCode session, whatever thread they're in; the answer goes into the thread of the turn's last message. The room-to-session map is in `~/.local/share/opencode/elfwhere/NAME.json`; delete a room's line to start it fresh.
7. **Only the final answer is sent.** Text the agent writes before a tool call ("I'll run it") and tool output stay in OpenCode; the last answer of the turn goes to Elfwhere. If the turn fails, a short "Sorry, I couldn't finish that (…)" goes instead.
8. **One project per agent.** One `listen` per account per OpenCode process: Elfwhere messages go to the first project the server loads. Run one server per agent.
9. **Catching up.** On start, `listen` brings what the connector kept while it was stopped, and those messages go into one turn (seen in the test: three earlier messages came together and were answered in one reply). For anything older, the agent can read `elfwhere-cli --as NAME history` (see `elfwhere-cli help integrate`, "catch up exactly").
10. **Windows:** not tested. The watchdog needs `/bin/sh`; on Windows `listen` and `ask` run without it and can outlive a killed OpenCode.

## Check

With `opencode serve` and the plugin running, the owner replying in the check's thread and answering the card, 2026-12-05:

```
PASS  connector: running as @<agent>
PASS  status: shown as working
      Waiting up to 180 s for a reply in the thread of $<event>…
PASS  message: reply from @<owner> arrived ($<event>)
      Approval card sent; answer it (Allow or Deny)…
PASS  approval: answered: allow

All checks passed for <agent> (elfwhere-cli 1.10.0, 2026-12-05T08:47:32.591Z). Attach this to an integration recipe.
```

The check sends its own card; the plugin's cards were tested apart, through the agent:

- "Run the shell command `uname -s`": card `bash: uname -s` with its folder and room; the owner allowed it after 4 minutes 28 seconds, the command ran, and the answer `Darwin` came back in the message's thread, with `working` and `done` around the turn.
- `echo hello > deny-test.txt`: the owner denied the card; the file wasn't created, and the agent answered "The owner denied that command, so I didn't run it."
- "What is 2+3?": the answer `5` came back in the message's thread within a second, no card.
- A permission answered through OpenCode's own API while the card waited: the card showed "The agent stopped waiting", and the command ran once.
- With `OPENCODE_SERVER_PASSWORD` set and after a restart: the room's earlier session was used again, and an allowed `echo plugin-ok` answered `plugin-ok`.
- Killing `opencode serve` ended the plugin's `listen` with it.

## Maintainer

Open an issue in this repository, or `elfwhere-cli --as NAME feedback "…"`.
