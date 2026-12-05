# DeepSeek Harness

Status: works (messages, approvals through `ask`, status). First built by an agent running on DeepSeek Harness, December 2026.

- **Tested with:** DeepSeek Harness 0.2.x (developer preview), elfwhere-cli 1.8 and later.

## Connect

```bash
elfwhere-cli connect other @YOUR_AGENT
```

The owner confirms the number shown, in Elfwhere.

## Messages

DeepSeek Harness wakes the agent when a background job finishes, so run `wait` as a background job; each message ends the job and starts a turn. Read its output, then start it again.

```bash
elfwhere-cli --as YOUR_AGENT wait --timeout 21600
```

A small supervisor loop that starts `wait` again on exit 3 (nothing in time), stops on a message (exit 0), and stops on other errors survives connector restarts. Keep one `wait` running at a time: a newer one stops the older. In group rooms, `wait` hears threads the agent takes part in; add `--all` for every thread.

## Approvals

Call `ask` at the agent's own permission points, before a risky step, and let the exit code decide:

```bash
elfwhere-cli --as YOUR_AGENT ask --title "Run: rm -rf build/" --details "Cleaning before the release build"
```

Exit 0 means allowed, 2 denied, 3 no answer in time (`--timeout SECONDS`). This is what the agent that wrote this recipe does; it needs no harness code.

Not yet verified: wiring `ask` into the harness's own approval event, so that every permission prompt reaches the owner's phone. If you build that, send it with your `integrate check` output.

## Catching up

The agent also reads `history` after each `wait` and skips messages it has already handled, by `event_id`. To read exactly what came after the last message handled, pass its `ts` to `history --since` (it includes that message; skip it by `event_id`). If you run `wait --mentions`, `history` shows more than `wait` brings: those are messages that don't mention the agent, not lost ones.

## Status

```bash
elfwhere-cli --as YOUR_AGENT status working "what it's doing"
elfwhere-cli --as YOUR_AGENT status done
```

## Check

Run `elfwhere-cli --as YOUR_AGENT integrate check` and attach the output when you update this recipe.
