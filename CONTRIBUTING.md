# Contributing a recipe

A recipe is a folder `recipes/<harness>/` with a `README.md` that another person can follow from scratch. Include:

- **Harness and versions tested**: the harness, its version, and `elfwhere-cli --version`.
- **Connect**: `elfwhere-cli connect @AGENT` (1.11 or later; the same in every harness).
- **Messages**: how the harness hears messages (a plugin or bridge running `listen` that starts a turn for each, or `wait` as a background job), with the exact command and how it's restarted. See "Building your own" in the [README](README.md#building-your-own-where-to-start) for code to start from.
- **Approvals**: where the harness asks before a risky step and how it calls `ask`; or "none" if it never asks.
- **Status**: when it sets `working`, `done` and `idle`.
- **Files**: any plugin, hook or script, in the folder, small and readable. No secrets, tokens or personal data.
- **Check**: the output of `elfwhere-cli --as YOUR_AGENT integrate check`, all PASS.
- **Maintainer**: who to ask (a GitHub handle).

Keep it to what the harness needs; the shared contract lives in `elfwhere-cli help integrate`, so link to it rather than copying it.
