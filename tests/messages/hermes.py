"""Runs the Hermes adapter without Hermes: small stand-ins for what it imports.
Logs what the agent is given. FAKE_OLD_HERMES leaves out newer message fields."""

import asyncio
import dataclasses
import json
import os
import sys
import types
from typing import Any, Optional

TOP = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(TOP, "recipes", "hermes"))


@dataclasses.dataclass
class OldEvent:
    text: str
    message_type: Any = None
    source: Any = None
    raw_message: Any = None
    message_id: Optional[str] = None
    timestamp: Any = None


@dataclasses.dataclass
class Event(OldEvent):
    channel_prompt: Optional[str] = None
    typed_text: Optional[str] = None


class Base:
    def __init__(self, config, platform):
        self._message_handler = None

    def build_source(self, **kw):
        return types.SimpleNamespace(**kw)

    def _mark_connected(self):
        pass

    def _mark_disconnected(self):
        pass


@dataclasses.dataclass
class Sent:
    success: bool
    message_id: Optional[str] = None
    error: Optional[str] = None
    retryable: bool = False


def module(name, **values):
    sys.modules[name] = types.ModuleType(name)
    sys.modules[name].__dict__.update(values)


module("gateway")
module("gateway.config", Platform=lambda name: name)
module("gateway.platforms")
module("gateway.platforms.base", BasePlatformAdapter=Base, SendResult=Sent)
module("gateway.platforms.event", MessageEvent=OldEvent if os.environ.get("FAKE_OLD_HERMES") else Event,
       MessageType=types.SimpleNamespace(TEXT="text"))

from elfwhere.adapter import ElfwhereAdapter  # noqa: E402


async def main():
    adapter = ElfwhereAdapter(types.SimpleNamespace(extra={"account": "my-agent", "cli": os.environ["FAKE_CLI"]}))

    failed = []

    async def turn(event):
        if os.environ.get("FAKE_FAIL_FIRST") and not failed:
            failed.append(event)
            raise RuntimeError("not ready")
        given = "\n\n".join(filter(None, [getattr(event, "channel_prompt", None), event.text]))
        with open(os.environ["FAKE_LOG"], "a") as log:
            log.write(json.dumps({"turn": given, "command": event.text.startswith("/")}) + "\n")
        await adapter.send(event.source.chat_id, "ok", reply_to=event.message_id)

    adapter.handle_message = adapter._message_handler = turn
    await adapter.connect()
    sys.stdin.close()
    await asyncio.sleep(3600)


asyncio.run(main())
