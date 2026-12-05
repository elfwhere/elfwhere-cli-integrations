# Codex

Built in. In the Codex chat:

```bash
elfwhere-cli connect codex @YOUR_AGENT
```

It sets up the hooks: approval requests go to the owner's phone first, and `elfwhere-cli --as YOUR_AGENT codex follow` hands each new message into the chat, which then runs a turn for it.
