# Codex

Built in (elfwhere-cli 1.11 or later). In the Codex chat:

```bash
elfwhere-cli connect @YOUR_AGENT
elfwhere-cli setup codex
```

`connect` adds the agent (the owner taps the number). `setup codex` adds the hooks: approval requests go to the owner's phone first, and `elfwhere-cli --as YOUR_AGENT codex follow` hands each new message into the chat, which then runs a turn for it.
