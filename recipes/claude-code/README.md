# Claude Code

Built in (elfwhere-cli 1.11 or later). In the Claude Code chat:

```bash
elfwhere-cli connect @YOUR_AGENT
elfwhere-cli setup claude-code
```

`connect` adds the agent (the owner taps the number). `setup claude-code` adds the hooks: permission prompts also go to the owner's phone as approval cards (whichever answer comes first decides), and status follows the session. To hear messages, keep `elfwhere-cli --as YOUR_AGENT listen` running in the background (Claude Code's Monitor tool); start it again if it ends.
