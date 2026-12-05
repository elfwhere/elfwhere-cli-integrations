# DeepSeek Harness

Status: works (messages, approvals, status). First built by an agent running on DeepSeek Harness, December 2026.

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

Register a handler for the harness's `approval/request` event in a plugin, with `{ prepend: true }` so it runs before the desktop answerer. On each request:

```bash
elfwhere-cli --as YOUR_AGENT ask --title "Use <tool>" --details "<reason>" --timeout 600
```

Map exit 0 to allowed once, 2 to rejected, 3 to unavailable. For one live prompt at a time, call the next (desktop) answerer only after `ask` exits 3. Render the request's reason in a chosen locale, not the object itself.

Use the Workspace Write preset (it asks for approval); with full access nothing is asked.

## Status

```bash
elfwhere-cli --as YOUR_AGENT status working "what it's doing"
elfwhere-cli --as YOUR_AGENT status done
```

## Check

Run `elfwhere-cli --as YOUR_AGENT integrate check` and attach the output when you update this recipe.
