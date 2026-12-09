# Elfwhere approvals

Sends DeepSeek Harness tool approval requests to Elfwhere, and waits for the owner's answer on their phone instead of at the computer.

## What it does

The harness asks composed `approval/request` answerers before a sensitive tool action. This plugin claims each request and runs:

```sh
elfwhere-cli --as ACCOUNT ask --title "Approve <tool>?" --details "<reason>" --timeout 300
```

The CLI sends an approval card to the owner's direct chat and waits. The plugin maps the exit code to the harness's closed outcome vocabulary:

| Exit | Outcome | Meaning |
| --- | --- | --- |
| 0 | `allowed-once` | This one action may run |
| 2 | `rejected` | Denied |
| 3 or other | `unavailable` | No answer, or the CLI failed: fail closed |
| aborted request | `cancelled` | The harness withdrew the question |

The tool call waits while the card is open, so the turn stays open. Nothing is cached: every action asks again.

The answerer is registered with `prepend`. In `phone-first` mode (the default here) the phone is asked first; if nobody answers within `timeoutSeconds`, the request is handed to the desktop approval UI, which then shows its own prompt. That is the Codex pattern: exactly one live prompt, and nothing is left to time out. `phone` mode never shows the desktop prompt. `both` mode races the two cards and is experimental: DSH cannot withdraw the losing desktop card, so it can linger (see Limitations).

## Requirements

- Elfwhere CLI 1.11 or newer, with an account on this computer (`elfwhere-cli connect @NAME`) and the connector running. The CLI's own `setup` step is for Claude Code and Codex hooks; this bundle replaces it for DeepSeek Harness.
- A permission preset whose approval policy is `ask`. **Workspace Write** (the built-in preset) is the natural one. The policy does not create questions; it only routes the questions the harness already asks. **Full access** uses `never`, and full access rarely needs to ask anyway, so there is nothing to relay in that mode.

## Install

**Plugins** → **Add plugin** → choose this directory (a local directory install), or install the directory with `plugin_manager` `install_bundle`. Either way the change applies to every session in this profile.

## Turn it on

After installing, use the composer permission control or type `/permission` and pick **Workspace Write**. General settings only changes the default for new sessions, not the current one.

Workspace Write confines writes to the workspace and asks before the things that need asking (writing outside it, running commands that reach out). Those are the moments this plugin relays. Full access is not a test target: it rarely asks, so the answerer is never invoked.

## Config

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Set `false` to keep the bundle installed but inert |
| `account` | (required) | Elfwhere account to ask as, e.g. `your-agent` |
| `cli` | `elfwhere-cli` | Binary name on `PATH`, or an absolute path |
| `timeoutSeconds` | `300` | How long the card waits before `unavailable` |
| `titlePrefix` | `Use` | Card title prefix; the tool name follows |
| `locale` | (empty) | Preferred key for a localized reason: set `zh` or `en` |
| `mode` | `phone` | `phone` asks only Elfwhere; `phone-first` asks the phone, then falls back to the desktop prompt; `both` races both cards (experimental) |
| `sessionId` | (required) | The DSH session this chat runs in; run `echo $DSH_SESSION_ID` in the agent's shell. Only that session's approvals are relayed. |

## Limitations

- The harness approval request carries the **tool name and reason, not the arguments**. The card cannot show the exact command. Do not approve blind; treat the card as "my agent wants to do something it could not justify in the reason".
- It is scoped by `sessionId`: only that DSH session's approvals go to Elfwhere. Every other session in the profile keeps its own desktop prompt. `sessionId` is required because a profile-wide answerer without it would claim every session's approvals and send them as this agent.
- One-shot only. There is no "always allow".
- If the CLI cannot run or the phone does not answer in time, the action **fails closed**; it is not forwarded to the screen UI.
- In `phone` mode the desktop does not show these requests: the screen is not a fallback, and a failed phone path fails closed.
- In `phone-first` mode the desktop prompt appears only after the phone window expires, so at the desk you may wait up to `timeoutSeconds` before the screen asks.
- In `both` mode the two cards race and the losing card can linger: DSH does not signal a pending desktop approval when another answerer settles the request, so the desktop card waits for its own click or an abort. The team's own policy is one live prompt at a time for this reason; use `phone-first` unless you can tolerate the stale card.

## Security

Installed Host code runs in-process and outside the workspace sandbox, and an approval answerer can see every approval request. Read this file before installing; remove the bundle to uninstall. The card itself is only as trustworthy as the Elfwhere account and connector it goes through.

## Verify

With the owner present, the CLI proves the whole path (connector, status, a reply from the owner, and one approval card):

```sh
elfwhere-cli --as NAME integrate check --timeout 300
```

The check opens its own thread in the owner's direct chat and leaves the running `wait` alone. It exits 0 only when every step passes. Keep its output with any recipe you write.

## Test

```sh
node --test
```
