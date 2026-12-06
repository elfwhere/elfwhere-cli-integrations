# Elfwhere listener

Runs `elfwhere-cli --as <account> listen --json` inside DeepSeek Harness and
delivers each message to the agent as a user message through
`agent.followup(...)`. The agent wakes on arrival; no `wait` loop, no restart
discipline.

Card answers (`kind: "answer"`) are skipped because `elfwhere-cli ask` handles
them. Messages that arrive before a session exists are buffered and flushed at
`agent/created`. A dead child process is restarted after `restartDelayMs` and
stopped with the plugin.

Configure `account` (required) and optionally `cli`, `extraArgs`,
`restartDelayMs`, `includeContext`, `sessionId`.
