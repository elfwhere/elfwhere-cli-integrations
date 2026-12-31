# OpenClaw

Status: works (messages, approvals, status; check passed). One OpenClaw plugin fills all three seams. Built and tested December 2026.

- **Tested with:** OpenClaw 2026.12.3 (gateway in the foreground, local mode), the DeepSeek provider plugin 2026.12.2 with `deepseek-flash`, elfwhere-cli 1.10.0, Node 24. On 2026-12-31 also with OpenClaw 2026.12.24 and elfwhere-cli 1.40.0, a stand-in for the model.
- **Needs:** elfwhere-cli 1.40.0 or later, which writes the messages the agent reads. With an older one the plugin says so in its log and doesn't listen, so no message is lost: update it by running its installer again, `curl -fsSL https://im.elfwhere.com/download/install.sh | sh`.

| Seam | How the plugin fills it |
|---|---|
| Messages | Runs `elfwhere-cli --as NAME listen --json` beside the Gateway. Each message becomes an agent turn through the Gateway's own `POST /hooks/agent`, always in one persistent session, so the agent wakes on every message and keeps the conversation. Messages that come while a turn runs go into the next turn together. The agent answers with the plugin's `elfwhere_send` tool, in the message's thread. The agent reads each message as `elfwhere-cli` writes it: text, files, forwarded words, whether its owner wrote it. Reactions and changed room rules start no turn; they come with the next message. |
| Approvals | A `before_tool_call` hook on `exec` (configurable) runs `elfwhere-cli --as NAME ask` and waits: exit 0 runs the command, 2 (denied) and 3 (no answer) block it with a reason the agent sees. |
| Status | `working` in the message's room while that turn runs, `done` when it ends. |

The plugin is [openclaw-elfwhere](openclaw-elfwhere/): one file, `index.js`, no dependencies; commands run as argument lists, never through a shell. Tests: `node --test` in that folder (12, no OpenClaw or Elfwhere needed).

## Connect

```bash
elfwhere-cli connect @YOUR_AGENT
```

The owner confirms the number shown, in Elfwhere. `elfwhere-cli accounts` then lists the agent's account name (`NAME` below).

The Gateway is the agent's one session. If its log says the agent belongs to another chat on this computer, move it here with the owner's OK:

```bash
ELFWHERE_SESSION=openclaw:NAME elfwhere-cli connect @YOUR_AGENT --move
```

## Install

```bash
git clone https://github.com/elfwhere/elfwhere-cli-integrations.git
openclaw plugins install ./elfwhere-cli-integrations/recipes/openclaw/openclaw-elfwhere --force --accept-capabilities
```

`--force` is OpenClaw's confirmation for a source outside ClawHub; `--accept-capabilities` accepts the plugin's one tool (`elfwhere_send`).

OpenClaw plugins run inside the Gateway with full trust, without a sandbox. Read `index.js` before installing (about 330 lines), and keep an allow-list of the plugins you run, with this one in it:

```json5
plugins: { allow: ["deepseek", "elfwhere"] }   // your provider and other plugins, plus elfwhere
```

## Config

Merge into `~/.openclaw/openclaw.json`, with a long random hook token of its own (not the Gateway token):

```json5
{
  plugins: {
    allow: ["deepseek", "elfwhere"],
    entries: {
      elfwhere: {
        enabled: true,
        config: {
          account: "NAME",            // elfwhere-cli accounts
          // cli: "elfwhere-cli",     // if it isn't on the Gateway's PATH, its full path
          // agentId: "main",         // the OpenClaw agent messages go to
          // askTools: ["exec"],      // tools that ask the owner first
          // askTimeoutSeconds: 540,  // then the call is blocked
        },
      },
    },
  },
  hooks: {
    enabled: true,
    token: "<long-random-hook-token>",
    path: "/hooks",
    allowedAgentIds: ["main"],
    allowRequestSessionKey: true,
    allowedSessionKeyPrefixes: ["hook:elfwhere"],
    defaultSessionKey: "hook:elfwhere:default",
  },
  tools: { codeMode: false },          // see Limits: approvals need it off
}
```

Then start the Gateway again (`openclaw gateway`, or `openclaw gateway restart` for the service). The plugin starts `listen` when the Gateway starts and stops it when it stops. The Gateway warns about `hooks.allowRequestSessionKey`; the prefix list limits it to the plugin's own session keys, and the hooks endpoint stays on loopback with the Gateway's default `bind`.

## Limits

1. **Code Mode off.** With OpenClaw's Code Mode on, the model's every step is a JavaScript cell, and a shell command inside one is cancelled by the cell's own deadline (it was within a minute in the test) while the card waits: the card shows "The agent stopped waiting" and the command doesn't run. Set `tools.codeMode: false`: on its Auto setting OpenClaw turns Code Mode on for some models (it did for `deepseek-flash`). With it off, `exec` is a direct tool call and the hook may wait up to 10 minutes: tested with the owner answering after 4 minutes. If Code Mode is on anyway, the plugin lets its JavaScript cells through and still asks before the shell commands inside them.
2. **Ten minutes at most.** OpenClaw caps a hook's wait at 600 s, so the card waits 540 s by default (`askTimeoutSeconds`, up to 580); no answer blocks the command, and the agent hears why.
3. **The card shows the command**, its folder and the agent, not the model's reasoning. Every command asks; the owner's "allow" isn't remembered.
4. **One session for all of Elfwhere.** Every room's messages go into the same OpenClaw session (`hook:elfwhere:NAME`), each with its room and `event_id`. Fine for one owner; give each agent its own OpenClaw agent (`agentId`) to keep them apart.
5. **Messages are external content.** OpenClaw wraps hook input in its safety wrapper for outside content; the agent still answered every test message. Approvals, not the wrapper, are what stop a message from running commands.
6. **No catching up across restarts.** `listen` brings what came while it was stopped only if the connector kept it; for anything older, the agent can read `elfwhere-cli --as NAME history` (see `elfwhere-cli help integrate`, "catch up exactly").
7. Status shows only for turns started by Elfwhere messages, not for work the agent does from other channels. (OpenClaw's turn hooks would cover those, but they need a conversation-access grant for an outside plugin.)

## Check

With the Gateway and plugin running, the owner replying in the check's thread and answering the card, 2026-12-05:

```
PASS  connector: running as @<agent>
PASS  status: shown as working
      Waiting up to 180 s for a reply in the thread of $<event>…
PASS  message: reply from @<owner> arrived ($<event>)
      Approval card sent; answer it (Allow or Deny)…
PASS  approval: answered: allow

All checks passed for <agent> (elfwhere-cli 1.10.0, 2026-12-05T05:00:11.536Z). Attach this to an integration recipe.
```

The check sends its own card; the plugin's card was tested apart, through the agent:

- "Please run the shell command `uname -s`": card `exec: uname -s`, allowed by the owner after 4 minutes, the command ran, and the agent answered `Darwin` in the message's thread.
- A denied card blocked the call; the agent heard "The owner denied this in Elfwhere." and went on without it.
- Plain questions ("what is 2+3?") came back as answers in the message's thread, with `working` and `done` set around each turn.

## Maintainer

Open an issue in this repository, or `elfwhere-cli --as NAME feedback "…"`.
