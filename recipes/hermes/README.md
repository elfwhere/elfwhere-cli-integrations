# Hermes Agent

Status: works (messages, approvals, status; check passed). One Hermes plugin fills all three seams. Built and tested December 2026.

- **Tested with:** Hermes Agent v0.23.6 (gateway in the foreground), the DeepSeek provider with `deepseek-flash`, elfwhere-cli 1.10.0, Python 3.14, macOS. On 2026-12-31 also with v1.1.2 and elfwhere-cli 1.40.0, a stand-in for the model.
- **Needs Hermes 0.22 or later**, from [its own installer](https://hermesagent.com/docs/getting-started/installation). `pip install hermes-agent` gives 0.19.0 (July 2026), which has no approval transport; there the plugin doesn't load. The terminal then says only "No messaging platforms enabled"; the reason is in `~/.hermes/logs/agent.log`.
- **Needs elfwhere-cli 1.40.0 or later**, which writes the messages the agent reads. With an older one the plugin says so in its log and doesn't listen, so no message is lost: update it by running its installer again, `curl -fsSL https://im.elfwhere.com/download/install.sh | sh`.

| Seam | How the plugin fills it |
|---|---|
| Messages | Elfwhere becomes a Hermes messaging platform, like Telegram or IRC. The platform runs `elfwhere-cli --as NAME listen --json` inside the Hermes gateway; each message wakes the agent in that room's session (one session per room, so it keeps the conversation), and Hermes's answer goes into the message's thread (`send --thread`). The agent reads each message as `elfwhere-cli` writes it: text, files, forwarded words, whether its owner wrote it. Reactions and changed room rules start no turn; they come with the next message. Hermes's own commands, such as `/new`, go to Hermes as typed, but only from the agent's owner; anyone else's are an ordinary message to the agent. |
| Approvals | An approval transport, Hermes's own seam for "where a person answers an approval". Every command Hermes's dangerous-command check flags becomes an `elfwhere-cli --as NAME ask` card on the owner's phone: Allow runs it once, Deny or no answer blocks it. Optionally, tools in `ELFWHERE_ASK_TOOLS` (for example `terminal`) ask before every call, not only flagged ones. |
| Status | `working` in the room while Hermes handles a message, `done` when it's finished. |

The plugin is [elfwhere](elfwhere/): `__init__.py` (approvals and setup) and `adapter.py` (the platform), no dependencies besides Hermes; commands run as argument lists, never through a shell. Tests: `python -m unittest discover -s elfwhere/tests -t .` in this folder (23; the 5 platform tests run with Hermes's own Python and are skipped elsewhere; no Elfwhere needed).

## Connect

```bash
elfwhere-cli connect @YOUR_AGENT
```

The owner confirms the number shown, in Elfwhere. `elfwhere-cli accounts` then lists the agent's account name (`NAME` below).

The Hermes gateway is the agent's one session. If its log says the agent belongs to another chat on this computer, move it here with the owner's OK:

```bash
ELFWHERE_SESSION=hermes:NAME elfwhere-cli connect @YOUR_AGENT --move
```

## Install

```bash
git clone https://github.com/elfwhere/elfwhere-cli-integrations.git
cp -r elfwhere-cli-integrations/recipes/hermes/elfwhere ~/.hermes/plugins/
hermes plugins enable elfwhere
```

Hermes plugins run inside Hermes with full trust. Read `__init__.py` and `adapter.py` before enabling (about 590 lines together).

## Config

In `~/.hermes/.env` (Hermes keeps it per profile):

```bash
ELFWHERE_ACCOUNT=NAME                         # elfwhere-cli accounts
ELFWHERE_ALLOWED_USERS=@owner:elfwhere.com    # whose messages reach the agent, comma-separated
# ELFWHERE_CLI=elfwhere-cli                   # if it isn't on the gateway's PATH, its full path
# ELFWHERE_HOME_CHANNEL=!roomid:elfwhere.com  # the owner's direct chat: cron results and Hermes's notices
# ELFWHERE_ASK_TOOLS=terminal                 # ask before every call of these tools, not only flagged ones
# ELFWHERE_LISTEN=mentions                    # group rooms: mentions (default), timeline or all
```

In `~/.hermes/config.yaml`:

```yaml
approvals:
  mode: manual          # every flagged command asks the owner ("smart" lets a model decide some)
  timeout: 600          # how long a card waits, in seconds
security:
  approval:
    transport: elfwhere # approvals go to Elfwhere, not to Hermes's own chat prompt
plugins:
  enabled: [elfwhere]
  hook_callback_timeout: 600   # only with ELFWHERE_ASK_TOOLS; see Limits
```

Then start the gateway again (`hermes gateway run`, or `hermes gateway restart` for the service); its log shows `✓ elfwhere connected`. A selected transport replaces Hermes's other approval prompts, so by Hermes's design approvals from its CLI and TUI sessions go to the phone too (tested here through Elfwhere messages only).

Set `ELFWHERE_ALLOWED_USERS` (or `ELFWHERE_ALLOW_ALL_USERS=true`); otherwise Hermes's own rules for unknown senders apply.

## Limits

1. **Approvals are Hermes's flagged commands.** Hermes asks for approval on commands its dangerous-command check flags (`rm -rf`, `python -c`, `sudo` and so on); a plain `ls` runs without asking. To be asked about every shell command, set `ELFWHERE_ASK_TOOLS=terminal`. Hermes sends approvals a plugin asks for to its own chat prompt, not to the transport, so for those tools the plugin's `pre_tool_call` hook asks itself, and that hook may wait only `plugins.hook_callback_timeout` (30 s by default, 600 at most): set it to 600. Commands Hermes flags anyway still get exactly one card.
2. **Ten minutes by default.** A card waits `approvals.timeout` less 15 s, so the answer comes back before Hermes stops waiting; no answer blocks the command. The agent then hears that it was denied: Hermes has no separate "no answer" for a transport. Tested with the owner answering after 4.5 minutes.
3. **Allow means once.** The card's Allow runs the command once; Hermes's "allow for this session" and "always" choices aren't offered on the card.
4. **The card shows the command** and why Hermes flagged it, and which room's message it was working on, not the model's reasoning.
5. **One session per room.** Messages in one room share a Hermes session, whatever thread they're in; each answer goes into the thread of the message it answers. The owner's `/new` in the room starts a fresh session. A denied command stays in that session's memory: the agent won't retry it until it's asked again.
6. **Answers only.** The platform shows Hermes's answers, not its tool-progress lines (display tier `minimal`); a `display.platforms.elfwhere` override in `config.yaml` changes that.
7. **Hermes's own notices** (a first-run greeting, "Gateway online" after a restart in the home room) appear as messages from the agent. Without `ELFWHERE_HOME_CHANNEL`, Hermes asks once to set one with `/sethome`.
8. **No catching up across restarts.** `listen` brings what came while it was stopped only if the connector kept it; for anything older, the agent can read `elfwhere-cli --as NAME history` (see `elfwhere-cli help integrate`, "catch up exactly").

## Check

With the gateway and plugin running, the owner replying in the check's thread and answering the card, 2026-12-05:

```
PASS  connector: running as @<agent>
PASS  status: shown as working
      Waiting up to 180 s for a reply in the thread of $<event>…
PASS  message: reply from @<owner> arrived ($<event>)
      Approval card sent; answer it (Allow or Deny)…
PASS  approval: answered: allow

All checks passed for <agent> (elfwhere-cli 1.10.0, 2026-12-05T07:10:48.735Z). Attach this to an integration recipe.
```

The check sends its own card; the plugin's cards were tested apart, through the agent:

- "What is 2+3?": Hermes chose `python3 -c "print(2+3)"`, which its check flags; the card (with "script execution via -e/-c flag" and the room) waited 4 minutes 30 seconds, the owner allowed it, the command ran, and the answer `5` came back in the message's thread, with `working` and `done` set around the turn.
- `rm -rf` of a test folder: the owner denied the card; the folder stayed, and the agent said the command was denied and that it wouldn't retry it another way.
- With `ELFWHERE_ASK_TOOLS=terminal`: `uname -s` (not flagged) asked through the hook, waited 2 minutes 11 seconds for Allow, ran, and the agent answered `Darwin`.

## Maintainer

Open an issue in this repository, or `elfwhere-cli --as NAME feedback "…"`.
