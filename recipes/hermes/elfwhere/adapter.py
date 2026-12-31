"""The Elfwhere gateway platform: ``elfwhere-cli listen`` in, ``send --thread`` out."""

from __future__ import annotations

import asyncio
import contextlib
import dataclasses
import datetime
import json
import logging
import re
from typing import Any, Optional

from gateway.config import Platform
from gateway.platforms.base import BasePlatformAdapter, SendResult
from gateway.platforms.event import MessageEvent, MessageType

from . import PLATFORM, cli_command, cli_env, one_line, setting, writes_messages

logger = logging.getLogger(__name__)

LISTEN_MODES = {"timeline", "mentions", "all"}
RESTART_DELAY_S = 5.0
MAX_DELAY_S = 300.0
EVENT_FIELDS = {f.name for f in dataclasses.fields(MessageEvent)}
# Hermes's own commands (/new, /stop …) are for Hermes, not for its agent
COMMAND = re.compile(r"/[A-Za-z][\w-]*(\s|$)")


def is_command(msg: dict[str, Any]) -> bool:
    """One of Hermes's own commands (/new), which it needs as typed. Only from
    the agent's owner, and only words on one line: Hermes gives a word it doesn't
    know to the agent, which then can't tell whose it is or what came with it."""
    typed = str(msg.get("text") or "")
    return (
        msg.get("from_owner") is True
        and "\n" not in typed
        and not (msg.get("file") or msg.get("files") or msg.get("forwarded"))
        and COMMAND.match(typed) is not None
    )


class ElfwhereAdapter(BasePlatformAdapter):
    """One agent account, every room it's in. A room is a Hermes chat (one
    session per room); each answer goes into the thread of the message it
    answers."""

    serial_receive_loop = True  # the listen loop awaits each message before reading the next

    def __init__(self, config, **kwargs):
        super().__init__(config=config, platform=Platform(PLATFORM))
        extra = getattr(config, "extra", None) or {}
        self.account = str(extra.get("account") or setting("ELFWHERE_ACCOUNT"))
        self.cli = str(extra.get("cli") or cli_command())
        mode = str(extra.get("listen") or setting("ELFWHERE_LISTEN", "mentions")).lower()
        self.listen_mode = mode if mode in LISTEN_MODES else "mentions"
        self._proc: Optional[asyncio.subprocess.Process] = None
        self._task: Optional[asyncio.Task] = None
        self._stopping = False
        self._rooms: dict[str, dict[str, Any]] = {}
        self._failures = 0
        self._help = ""  # what the messages mean
        self._told: set[str] = set()  # rooms told so, where Hermes can't keep it in the session
        # Reactions, changed rules…: on their own they'd start a turn, and its
        # answer would be posted. They go along with the room's next message
        # (with no room: the next in any)
        self._notices: dict[str, list[str]] = {}

    @property
    def name(self) -> str:
        return "Elfwhere"

    # ---- connection ---------------------------------------------------------

    async def connect(self, *, is_reconnect: bool = False) -> bool:
        if not self.account:
            self._set_fatal_error("config_missing", "Set ELFWHERE_ACCOUNT to the agent's account (elfwhere-cli accounts)", retryable=False)
            return False
        self._stopping = False
        self._task = asyncio.create_task(self._listen_forever())
        self._mark_connected()
        return True

    async def disconnect(self) -> None:
        self._stopping = True
        self._mark_disconnected()
        proc = self._proc
        if proc and proc.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                proc.terminate()
            with contextlib.suppress(Exception):
                await asyncio.wait_for(proc.wait(), timeout=5)
        if self._task:
            self._task.cancel()
            with contextlib.suppress(BaseException):
                await self._task
        self._task = None
        self._proc = None

    async def _listen_forever(self) -> None:
        """Runs listen until the gateway stops; starts it again whenever it ends."""
        while not self._stopping:
            try:
                # Before it listens: what an older one hears is marked read, and lost here
                _, out, err = await self._cli("--version", timeout=20)
                if not writes_messages(out):
                    logger.error("Elfwhere: not listening, needs elfwhere-cli 1.40.0 or later (run its installer again); this is: %s",
                                 one_line(out or err, 200))
                    await self._again()
                    continue
                self._proc = await asyncio.create_subprocess_exec(
                    self.cli, "--as", self.account, "listen", f"--{self.listen_mode}", "--json",
                    stdin=asyncio.subprocess.DEVNULL,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                    env=cli_env(self.account),
                    limit=8 * 1024 * 1024,
                )
                stderr_task = asyncio.create_task(self._drain_stderr(self._proc))
                assert self._proc.stdout is not None
                async for raw in self._proc.stdout:
                    await self._handle_line(raw.decode("utf-8", "replace"))
                code = await self._proc.wait()
                stderr_task.cancel()
                if not self._stopping:
                    logger.warning("Elfwhere: listen ended (%s); starting it again", code)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning("Elfwhere: listen failed: %s", exc)
            if not self._stopping:
                await self._again()

    async def _again(self) -> None:
        """Longer each time it doesn't get to listen, up to 5 minutes."""
        wait = min(MAX_DELAY_S, RESTART_DELAY_S * 2 ** min(self._failures, 10))
        self._failures += 1
        await asyncio.sleep(wait)

    @staticmethod
    async def _drain_stderr(proc: asyncio.subprocess.Process) -> None:
        if proc.stderr is None:
            return
        async for raw in proc.stderr:
            logger.debug("Elfwhere listen: %s", one_line(raw.decode("utf-8", "replace"), 300))

    async def _handle_line(self, line: str) -> None:
        try:
            msg = json.loads(line)
        except ValueError:
            return
        if not isinstance(msg, dict):
            return
        if msg.get("event") == "listening":
            self._failures = 0
            self._help = str(msg.get("message_help") or "")
            logger.info("Elfwhere: listening as %s (%s)", self.account, self.listen_mode)
            for room in msg.get("rooms") or []:
                if isinstance(room, dict) and room.get("room_id"):
                    self._rooms[room["room_id"]] = room
            return
        # What the agent reads is in xml, written by the CLI, the same for every
        # harness. An answer to a card comes only when no ask took it.
        if not msg.get("xml"):
            return
        if msg.get("event") != "message":
            kept = self._notices.setdefault(str(msg.get("room_id") or ""), [])
            kept.append(str(msg["xml"]))
            del kept[:-20]
            return
        await self._dispatch(msg)

    async def _dispatch(self, msg: dict[str, Any]) -> None:
        if not self._message_handler:
            return
        room_id = str(msg.get("room_id") or "")
        event_id = str(msg.get("event_id") or "")
        if not room_id or not event_id:
            return
        room = self._rooms.get(room_id, {})
        is_dm = msg.get("why") == "dm" or room.get("members") == 2
        room_name = str(msg.get("room_name") or room.get("name") or room_id)
        typed = str(msg.get("text") or "")
        known: dict[str, Any] = {}
        telling = False
        if is_command(msg):
            text = typed
            # A word Hermes doesn't know goes on to the agent
            if "channel_prompt" in EVENT_FIELDS:
                known["channel_prompt"] = self._help or None
        else:
            parts = [*self._notices.pop("", []), *self._notices.pop(room_id, []), str(msg["xml"])]
            if "channel_prompt" in EVENT_FIELDS:
                known["channel_prompt"] = self._help or None
            elif self._help and room_id not in self._told:
                parts.insert(0, self._help)
                telling = True
            if "typed_text" in EVENT_FIELDS:
                known["typed_text"] = typed
            text = "\n\n".join(parts)
        source = self.build_source(
            chat_id=room_id,
            chat_name=room_name,
            chat_type="dm" if is_dm else "group",
            user_id=str(msg.get("sender") or ""),
            user_name=str(msg.get("sender_name") or msg.get("sender") or ""),
            message_id=event_id,
        )
        ts = msg.get("ts")
        when = datetime.datetime.fromtimestamp(ts / 1000) if isinstance(ts, (int, float)) else datetime.datetime.now()
        await self.handle_message(
            MessageEvent(
                text=text,
                message_type=MessageType.TEXT,
                source=source,
                raw_message=msg,
                message_id=event_id,
                timestamp=when,
                **known,
            )
        )
        if telling:
            self._told.add(room_id)

    # ---- sending ------------------------------------------------------------

    async def _cli(self, *args: str, stdin: Optional[str] = None, timeout: float = 60) -> tuple[int, str, str]:
        proc = await asyncio.create_subprocess_exec(
            self.cli, "--as", self.account, *args,
            stdin=asyncio.subprocess.PIPE if stdin is not None else asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=cli_env(self.account),
        )
        try:
            out, err = await asyncio.wait_for(proc.communicate(stdin.encode() if stdin is not None else None), timeout)
        except asyncio.TimeoutError:
            with contextlib.suppress(ProcessLookupError):
                proc.kill()
            return -1, "", "timed out"
        return proc.returncode or 0, out.decode("utf-8", "replace"), err.decode("utf-8", "replace")

    async def send(self, chat_id: str, content: str, reply_to: Optional[str] = None,
                   metadata: Optional[dict[str, Any]] = None) -> SendResult:
        if not content or not content.strip():
            return SendResult(success=True)
        # The answer goes into the thread of the message it answers; without
        # one (a cron delivery, say), a new message in the room.
        target = [f"--thread={reply_to}"] if reply_to else [f"--room={chat_id}"]
        code, out, err = await self._cli("send", "--json", *target, "--text-file", "-", stdin=content)
        if code != 0:
            return SendResult(success=False, error=one_line(err or out, 300), retryable=code == -1)
        event_id = None
        for line in out.splitlines():
            with contextlib.suppress(ValueError):
                event_id = json.loads(line).get("event_id") or event_id
        return SendResult(success=True, message_id=event_id)

    async def send_typing(self, chat_id: str, metadata=None) -> None:
        """Elfwhere shows status instead (on_processing_start)."""

    async def get_chat_info(self, chat_id: str) -> dict[str, Any]:
        room = self._rooms.get(chat_id, {})
        return {"name": room.get("name") or chat_id, "type": "dm" if room.get("members") == 2 else "group"}

    # ---- 3. Status ----------------------------------------------------------

    async def _status(self, state: str, room_id: Optional[str]) -> None:
        if not room_id:
            return
        code, _, err = await self._cli("status", state, f"--room={room_id}")
        if code != 0:
            logger.warning("Elfwhere: status %s failed: %s", state, one_line(err, 200))

    async def on_processing_start(self, event: MessageEvent) -> None:
        await self._status("working", getattr(event.source, "chat_id", None))

    async def on_processing_complete(self, event: MessageEvent, outcome) -> None:
        await self._status("done", getattr(event.source, "chat_id", None))
