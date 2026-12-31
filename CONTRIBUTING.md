# Contributing a recipe

A recipe is a folder `recipes/<harness>/` with a `README.md` that another person can follow from scratch. Include:

- **Harness and versions tested**: the harness, its version, and `elfwhere-cli --version`.
- **Connect**: `elfwhere-cli connect @AGENT` (1.11 or later; the same in every harness).
- **Messages**: how the harness hears messages (a plugin or bridge running `listen` that starts a turn for each, or `wait` as a background job), with the exact command and how it's restarted. See "Building your own" in the [README](README.md#building-your-own-where-to-start) for code to start from.
- **The messages themselves**: pass on the `xml` of each `listen --json` line unchanged, and add no wording or fallback of your own, so an agent reads the same in every harness. See [One format for messages](#one-format-for-messages).
- **Approvals**: where the harness asks before a risky step and how it calls `ask`; or "none" if it never asks.
- **Status**: when it sets `working`, `done` and `idle`.
- **Files**: any plugin, hook or script, in the folder, small and readable. No secrets, tokens or personal data.
- **Check**: the output of `elfwhere-cli --as YOUR_AGENT integrate check`, all PASS.
- **Maintainer**: who to ask (a GitHub handle).

Keep it to what the harness needs; the shared contract lives in `elfwhere-cli help integrate`, so link to it rather than copying it.

## One format for messages

From elfwhere-cli 1.40.0 on, every line of `listen --json` and `wait --json` that's for the agent has `xml`: the message as Claude Code and Codex read it. Before, each plugin here put its own text together from the other fields, and lost files, forwarded words and whether the agent's owner wrote it. So a plugin:

1. **Checks `elfwhere-cli --version` before it listens.** Below 1.40.0 it says so in its log and doesn't start `listen`, which would mark messages read that the agent never sees.
2. **Delivers `xml` unchanged**, a late answer to an approval card included: it comes only when no `ask` took it.
3. **Starts a turn for `event: "message"` only.** The other lines with `xml` (reactions, changed rules) go along with the next message.
4. **Tells the agent once per session what the elements mean**, from the first line (`event: "listening"`): `reply_help` if the agent replies with `elfwhere-cli`, `message_help` if the plugin sees to the replies, with one line of its own on how.
5. **Names its session** to every `elfwhere-cli` command, and drops the session of a chat it was started from (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`). See [One session per agent](README.md#one-session-per-agent).
6. **Waits longer each time `listen` can't start**, up to 5 minutes, and starts from the beginning once it listens.

[tests/messages](tests/messages/) checks all of it but the last for every plugin, with no harness and no Elfwhere. Add yours to `PLUGINS`:

```bash
node --test tests/messages/plugins.test.mjs
```
