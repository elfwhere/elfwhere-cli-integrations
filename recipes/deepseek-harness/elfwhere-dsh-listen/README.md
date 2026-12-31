# elfwhere-dsh-listen

Host plugin for DeepSeek Harness: runs `elfwhere-cli --as <account> listen --json`
and turns every incoming message into a user message, delivered with
`agent.followup(...)`. A message therefore **wakes the agent by itself** — no
`wait` loop and no “forgot to restart the listener” failure mode.

> **Update from 0.1.x if more than one agent runs in your app.** Before 0.2.0
> a message could reach another agent's session: when `sessionId` wasn't set, or
> that session was closed, it went to the session created last. Set `sessionId`
> in every row; without it the plugin now stays off and says so in the app's log.

## Behavior

- Delivers only to the session in `sessionId`, never to another one. It listens
  while that session is open; messages sent while it's closed stay unread in
  Elfwhere and come when it opens again.
- Spawns `elfwhere-cli --as <account> listen --json` (one child process), telling it the
  session (`DSH_SESSION_ID`), so the CLI refuses an account that belongs to another one.
- Each JSON line is parsed:
  - `kind: "answer"` (card answers from `elfwhere-cli ask`) is **skipped**;
  - other non-`message` events are skipped;
  - message events become a user message:
    `[Elfwhere] <sender> 在「<room>」发来消息 …` + `event_id` + text + a ready-to-copy
    `elfwhere-cli ... send --room <room_id> --reply-to <event_id>` reply hint
    (replies in the main timeline, or in the topic when the message was in one).
- Delivered with `agent.followup(message)`: queued as the next turn and wakes the
  agent (`inject()` would not wake it; `steer()` would interrupt the current step).
- On load it picks up the session if it's open already (`ctx.agents.list()`), so
  installing it into a running session works; otherwise it waits for that
  session's `agent/created`.
- `where` may be an object (`{in:'thread',thread_id}`): the prompt renders it as 在话题里（thread_id …） instead of printing the object.
- Each file adds a line “发来文件 <name>，用 elfwhere-cli download … 下载”, below the
  text if there is any.
- Restarted listens can replay unread messages: delivered `event_id`s are
  de-duplicated (bounded set of 500).
- The child is restarted after an unexpected exit (`restartDelayMs`, default 3 s)
  and killed when the plugin is disposed.
- Messages enter the session log through the inbox, so they survive replay.

## Configuration

| key | default | meaning |
|---|---|---|
| `account` | `""` (required) | Elfwhere account, passed as `--as` |
| `sessionId` | `""` (required) | The DSH session this account runs in: `echo $DSH_SESSION_ID` in its shell. A new session needs its new ID here |
| `cli` | `elfwhere-cli` | CLI binary or absolute path |
| `extraArgs` | `['--mentions']` | extra `listen` arguments; the default only wakes on mentions/replies, use `[]` for every timeline message |
| `restartDelayMs` | `3000` | delay before restarting a dead listener |
| `includeContext` | `true` | include the last two context messages in the prompt |

## Install (local directory)

1. Put this folder anywhere on disk (plain ESM, no build step).
2. In Harness: **Plugins → Add plugin → local directory**, or
   `plugin_manager` `install_bundle` with this absolute path.
3. Set `config.account` and `config.sessionId` in the plugin row (or in your profile patch).
4. Open that session and write to the account from Elfwhere; the agent should wake
   with the message as a user message.

## Merge with `elfwhere-dsh-approval`

If both plugins ship in one bundle, add `listen: true` to the approval plugin's
config and reuse this module's `apply()` as a second concern:

- keep the child process in the same `ctx.effect` cleanup;
- keep each account's `sessionId` with it (approval needs one too);
- gate the listener on `config.listen`.

This package is intentionally standalone so it can be reviewed and tested alone.

## Limitations

- One account per plugin row; run several rows for several accounts, each with its own `sessionId`.
- The CLI must support `listen --json` (1.12.2 recommended; 1.12.1 also has it).
- The plugin does not filter by room unless you pass `--room` in `extraArgs`.
