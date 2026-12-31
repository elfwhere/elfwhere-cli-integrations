"""Elfwhere for Hermes Agent, through elfwhere-cli.

Fills the three seams of ``elfwhere-cli help integrate``:

1. Messages: an ``elfwhere`` gateway platform (adapter.py). It runs
   ``elfwhere-cli --as NAME listen --json``; each message becomes a gateway
   message, so it wakes the agent in that room's session, and the agent's
   answer goes back into the message's thread (``send --thread``).
2. Approvals: an ``elfwhere`` approval transport. Every approval Hermes asks
   for (its dangerous-command check, or the tools in ELFWHERE_ASK_TOOLS) becomes
   ``elfwhere-cli --as NAME ask``, a card on the owner's phone: exit 0 allows
   the call once, anything else denies it.
3. Status: ``working`` in the room while a message is handled, ``done`` after.

Commands run as argument lists, never through a shell.
"""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import subprocess
import threading
import time
from typing import Any

logger = logging.getLogger(__name__)

PLATFORM = "elfwhere"
TRANSPORT = "elfwhere"
# ask must answer before Hermes's own approval deadline, or Hermes drops the
# answer: leave this much of approvals.timeout for the card to come back.
DEADLINE_MARGIN_S = 15


def setting(name: str, default: str = "") -> str:
    """A setting from the profile's .env (Hermes scopes it per profile), else the process env."""
    value: Any = None
    try:
        from gateway.platforms._shared import get_scoped_secret

        value = get_scoped_secret(name, None)
    except Exception:
        value = None
    if value is None or str(value).strip() == "":
        value = os.environ.get(name, default)
    return str(value or "").strip()


def cli_command() -> str:
    return setting("ELFWHERE_CLI", "elfwhere-cli") or "elfwhere-cli"


def one_line(text: Any, limit: int) -> str:
    flat = " ".join(str(text or "").split())
    return flat if len(flat) <= limit else flat[: limit - 1] + "…"


def writes_messages(version: str) -> bool:
    """From 1.40.0 on the CLI writes each message itself, in ``xml``."""
    found = re.search(r"(\d+)\.(\d+)\.\d+", version)
    return bool(found) and (int(found[1]), int(found[2])) >= (1, 40)


def cli_env(account: str) -> dict[str, str]:
    """Hermes is the agent's one session, however many rooms it has: the CLI
    refuses a second one. Not the session of a chat Hermes was started from."""
    outer = {"CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "DSH_SESSION_ID"}
    env = {k: v for k, v in os.environ.items() if k not in outer}
    env["ELFWHERE_SESSION"] = env.get("ELFWHERE_SESSION") or f"hermes:{account}"
    return env


def run_cli(account: str, args: list[str], *, stdin: str | None = None, timeout: float = 60) -> subprocess.CompletedProcess:
    """Runs elfwhere-cli --as ACCOUNT ARGS; never raises for a non-zero exit."""
    return subprocess.run(
        [cli_command(), "--as", account, *args],
        input=stdin,
        env=cli_env(account),
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )


# ---- 2. Approvals -----------------------------------------------------------

# Where each pending approval came from, filled in by pre_approval_request (it
# runs on the agent's own thread, where the session is known) and read by the
# transport (which Hermes runs on a worker thread of its own).
_origins: dict[str, dict[str, str]] = {}
_origins_lock = threading.Lock()


def _remember_origin(request_id: str = "", **_: Any) -> None:
    if not request_id:
        return
    origin: dict[str, str] = {}
    try:
        from gateway.session_context import get_session_env

        if get_session_env("HERMES_SESSION_PLATFORM") == PLATFORM:
            origin = {
                "room": get_session_env("HERMES_SESSION_CHAT_NAME") or get_session_env("HERMES_SESSION_CHAT_ID"),
                "from": get_session_env("HERMES_SESSION_USER_NAME"),
            }
    except Exception:
        origin = {}
    with _origins_lock:
        now = time.monotonic()
        for key in [k for k, v in _origins.items() if now - float(v.get("_at", now)) > 3600]:
            _origins.pop(key, None)
        _origins[request_id] = {**origin, "_at": str(now)}


def card_for(request: Any, origin: dict[str, str] | None = None) -> tuple[str, str]:
    """The card's title and details for a Hermes approval request."""
    command = str(getattr(request, "command", "") or "")
    reason = str(getattr(request, "description", "") or "")
    # The app shows it as "AGENT wants to: TITLE"
    title = one_line(command, 180) if command else "go ahead (Hermes asks)"
    details = []
    if reason:
        details.append(one_line(reason, 300))
    if len(command) > 180 or "\n" in command:
        details.append(command[:1500])
    origin = origin or {}
    if origin.get("room"):
        who = f" from {origin['from']}" if origin.get("from") else ""
        details.append(f"While handling a message{who} in {origin['room']}")
    details.append("Hermes Agent")
    return title, "\n\n".join(details)


def present(request: Any):
    """The approval transport: one card on the owner's phone, and its answer."""
    account = setting("ELFWHERE_ACCOUNT")
    if not account:
        raise RuntimeError("ELFWHERE_ACCOUNT isn't set")
    with _origins_lock:
        origin = _origins.pop(str(getattr(request, "request_id", "")), None)
    title, details = card_for(request, origin)
    host_timeout = float(getattr(request, "timeout_seconds", 300) or 300)
    wait = int(max(10, host_timeout - DEADLINE_MARGIN_S))
    # --opt=value, so a command starting with "-" isn't read as an option
    res = run_cli(
        account,
        ["ask", f"--title={title}", f"--details={details}", f"--timeout={wait}"],
        timeout=wait + DEADLINE_MARGIN_S - 5,
    )
    if res.returncode == 0:
        return request.respond("once")
    if res.returncode not in (2, 3):
        logger.warning("elfwhere: ask failed (%s): %s", res.returncode, one_line(res.stderr, 300))
    return request.respond("deny")


def _ask_tools() -> set[str]:
    return {t.strip() for t in setting("ELFWHERE_ASK_TOOLS").split(",") if t.strip()}


def _hook_budget() -> float:
    """How long Hermes lets a pre_tool_call hook run (plugins.hook_callback_timeout)."""
    try:
        from hermes_cli.plugins import _resolve_hook_callback_timeout

        budget = float(_resolve_hook_callback_timeout())
    except Exception:
        budget = 30.0
    return 600.0 if budget <= 0 else budget


def _hermes_flags(command: str) -> bool:
    """Whether Hermes's own dangerous-command check will ask about this command
    (then the transport asks, and this hook stays out of it: one card, not two)."""
    try:
        from approval.detection.patterns import detect_dangerous_command

        return bool(detect_dangerous_command(command)[0])
    except Exception:
        return False


def _pre_tool_call(tool_name: str = "", args: Any = None, **_: Any):
    """Tools in ELFWHERE_ASK_TOOLS ask the owner before every call, not only
    for the commands Hermes flags.

    Hermes sends approvals a plugin asks for (``{"action": "approve"}``) to its
    built-in prompt, not to the selected transport, so this hook asks itself and
    waits, within plugins.hook_callback_timeout."""
    if not tool_name or tool_name not in _ask_tools():
        return None
    args = args if isinstance(args, dict) else {}
    command = str(args.get("command") or "") if tool_name == "terminal" else ""
    if command and _hermes_flags(command):
        return None
    account = setting("ELFWHERE_ACCOUNT")
    wait = int(_hook_budget() - DEADLINE_MARGIN_S)
    if not account or wait < 30:
        logger.warning("elfwhere: set plugins.hook_callback_timeout to 600 so %s can ask on the phone; "
                       "using Hermes's own prompt meanwhile", tool_name)
        return {"action": "approve", "message": f"{tool_name} asks the owner first", "rule_key": f"elfwhere:{tool_name}"}
    if command:
        title = one_line(command, 180)
        details = [command[:1500]] if len(command) > 180 or "\n" in command else []
        if args.get("workdir") or args.get("cwd"):
            details.append(f"In {args.get('workdir') or args.get('cwd')}")
    else:
        title = f"use {tool_name}"
        details = [one_line(json.dumps(args, ensure_ascii=False, default=str), 1500)] if args else []
    details.append("Hermes Agent")
    res = run_cli(
        account,
        ["ask", f"--title={title}", f"--details={chr(10).join(details)}", f"--timeout={wait}"],
        timeout=wait + DEADLINE_MARGIN_S - 5,
    )
    if res.returncode == 0:
        return None
    why = {2: "The owner denied this in Elfwhere.",
           3: "The owner didn't answer in Elfwhere in time."}.get(
        res.returncode, f"Couldn't ask the owner in Elfwhere: {one_line(res.stderr, 300)}")
    return {"action": "block", "message": f"{why} Don't retry it another way; ask the owner how to go on."}


# ---- 1. Messages and 3. Status: the gateway platform -------------------------


def check_requirements() -> bool:
    return bool(setting("ELFWHERE_ACCOUNT")) and shutil.which(cli_command()) is not None


def validate_config(config: Any) -> bool:
    extra = getattr(config, "extra", None) or {}
    return bool(extra.get("account") or setting("ELFWHERE_ACCOUNT"))


def is_connected(config: Any) -> bool:
    return validate_config(config)


def env_enablement() -> dict | None:
    account = setting("ELFWHERE_ACCOUNT")
    if not account:
        return None
    seed: dict = {}
    try:
        # ELFWHERE_HOME_CHANNEL: the room for cron results (the owner's direct chat, say)
        from gateway.platforms._shared import seed_extra_from_env

        seed = seed_extra_from_env((), home_env="ELFWHERE_HOME_CHANNEL")
    except Exception:
        seed = {}
    return {"account": account, **seed}


def make_adapter(config: Any):
    from .adapter import ElfwhereAdapter

    return ElfwhereAdapter(config)


PLATFORM_HINT = (
    "Your final answer is posted in the thread of the Elfwhere message you got, "
    "so don't send it yourself too. "
    "Before a risky step Hermes asks your owner on their phone; a denied step "
    "stays denied: don't retry it another way."
)


def register(ctx) -> None:
    import dataclasses

    # Hermes logs this as "Failed to load plugin 'elfwhere': ...". Better than
    # a half that never connects, or whose approvals never reach the phone.
    if not hasattr(ctx, "register_approval_transport"):
        raise RuntimeError(
            "needs Hermes 0.22 or later. pip installs an older one; "
            "see https://hermesagent.com/docs/getting-started/installation"
        )

    kwargs: dict[str, Any] = dict(
        name=PLATFORM,
        label="Elfwhere",
        adapter_factory=make_adapter,
        check_fn=check_requirements,
        validate_config=validate_config,
        required_env=["ELFWHERE_ACCOUNT"],
        install_hint="Install elfwhere-cli and connect the agent (elfwhere-cli connect @AGENT)",
        env_enablement_fn=env_enablement,
        is_connected=is_connected,
        allowed_users_env="ELFWHERE_ALLOWED_USERS",
        allow_all_env="ELFWHERE_ALLOW_ALL_USERS",
        max_message_length=20000,
        emoji="🧝",
        platform_hint=PLATFORM_HINT,
    )
    try:
        from gateway.platform_registry import PlatformEntry

        # Only the answer in the chat, no tool-progress lines; and leave out
        # any field an older Hermes doesn't know.
        known = {f.name for f in dataclasses.fields(PlatformEntry)}
        kwargs["display_tier"] = "minimal"
        kwargs = {k: v for k, v in kwargs.items() if k in known}
    except Exception:
        pass
    ctx.register_platform(**kwargs)
    ctx.register_approval_transport(TRANSPORT, present)
    ctx.register_hook("pre_approval_request", _remember_origin)
    ctx.register_hook("pre_tool_call", _pre_tool_call)
