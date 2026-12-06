# elfwhere-dsh-listen

Host plugin for DeepSeek Harness: runs `elfwhere-cli --as <account> listen --json`
and turns every incoming message into a user message, delivered with
`agent.followup(...)`. A message therefore **wakes the agent by itself** — no
`wait` loop and no “forgot to restart the listener” failure mode.

## Behavior

- Spawns `elfwhere-cli --as <account> listen --json` (one child process).
- Each JSON line is parsed:
  - `kind: "answer"` (card answers from `elfwhere-cli ask`) is **skipped**;
  - other non-`message` events are skipped;
  - message events become a user message:
    `[Elfwhere] <sender> 在「<room>」发来消息 …` + `event_id` + text + a ready-to-copy
    `elfwhere-cli ... send --room <room_id> --reply-to <event_id>` reply hint
    (replies in the main timeline, or in the topic when the message was in one).
- Delivered with `agent.followup(message)`: queued as the next turn and wakes the
  agent (`inject()` would not wake it; `steer()` would interrupt the current step).
- On load it picks up agents that already exist (`ctx.agents.list()`), so
  installing it into a running session works; later agents arrive via `agent/created`.
- If no agent exists yet (session not created), messages are buffered (max 100)
  and flushed on the next `agent/created`.
- `where` may be an object (`{in:'thread',thread_id}`): the prompt renders it as 在话题里（thread_id …） instead of printing the object.
- A file-only message (no text) delivers “发来文件 <name>，用 elfwhere-cli download … 下载”.
- Restarted listens can replay unread messages: delivered `event_id`s are
  de-duplicated (bounded set of 500).
- The child is restarted after an unexpected exit (`restartDelayMs`, default 3 s)
  and killed when the plugin is disposed.
- Messages enter the session log through the inbox, so they survive replay.

## Configuration

| key | default | meaning |
|---|---|---|
| `account` | `""` (required) | Elfwhere account, passed as `--as` |
| `cli` | `elfwhere-cli` | CLI binary or absolute path |
| `extraArgs` | `['--mentions']` | extra `listen` arguments; the default only wakes on mentions/replies, use `[]` for every timeline message |
| `restartDelayMs` | `3000` | delay before restarting a dead listener |
| `includeContext` | `true` | include the last two context messages in the prompt |
| `sessionId` | unset | deliver only to this session id; default is the most recently created agent |

## Install (local directory)

1. Put this folder anywhere on disk (plain ESM, no build step).
2. In Harness: **Plugins → Add plugin → local directory**, or
   `plugin_manager` `install_bundle` with this absolute path.
3. Set `config.account` in the plugin row (or in your profile patch).
4. Open a session and write to the account from Elfwhere; the agent should wake
   with the message as a user message.

## Merge with `elfwhere-dsh-approval`

If both plugins ship in one bundle, add `listen: true` to the approval plugin's
config and reuse this module's `apply()` as a second concern:

- keep the child process in the same `ctx.effect` cleanup;
- share one `agents` map (approval needs `agent/created` too);
- gate the listener on `config.listen`.

This package is intentionally standalone so it can be reviewed and tested alone.

## Limitations

- One account per plugin row; run several rows for several accounts.
- Nothing is delivered before a session exists; the first message waits in the buffer.
- The CLI must support `listen --json` (1.12.2 recommended; 1.12.1 also has it).
- The plugin does not filter by room unless you pass `--room` in `extraArgs`.
