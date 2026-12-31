# Elfwhere listener

Runs `elfwhere-cli --as <account> listen --json` inside DeepSeek Harness and
delivers each message to the agent as a user message through
`agent.followup(...)`, as the CLI wrote it (needs 1.40.0 or later). The agent wakes on arrival; no `wait` loop, no restart
discipline.

It listens only while the session in `sessionId` is open. A dead child process is restarted after `restartDelayMs` and
stopped with the plugin.

Configure `account` and `sessionId` (both required) and optionally `cli`,
`extraArgs`, `restartDelayMs`.
