"""Tests for the Elfwhere plugin. Run from the plugin's parent folder:

    python -m unittest discover -s elfwhere/tests -t .

The approval and helper tests need neither Hermes nor Elfwhere: a fake
elfwhere-cli stands in. The adapter tests run when Hermes is importable (run
them with Hermes's own Python) and are skipped otherwise.
"""

from __future__ import annotations

import asyncio
import json
import os
import stat
import sys
import tempfile
import textwrap
import unittest
import unittest.mock
from dataclasses import dataclass

import elfwhere


def fake_cli(folder: str, exit_code: int = 0, out: str = "") -> str:
    """A stand-in elfwhere-cli: records its arguments and stdin, prints OUT, exits EXIT_CODE."""
    path = os.path.join(folder, "fake-elfwhere-cli")
    log = os.path.join(folder, "calls.jsonl")
    with open(path, "w") as f:
        f.write(textwrap.dedent(f"""\
            #!{sys.executable}
            import json, sys
            data = "" if sys.stdin.isatty() else sys.stdin.read()
            with open({log!r}, "a") as f:
                f.write(json.dumps({{"args": sys.argv[1:], "stdin": data}}) + "\\n")
            sys.stdout.write({out!r})
            sys.exit({exit_code})
            """))
    os.chmod(path, os.stat(path).st_mode | stat.S_IEXEC)
    return path


def calls(folder: str) -> list[dict]:
    try:
        with open(os.path.join(folder, "calls.jsonl")) as f:
            return [json.loads(line) for line in f]
    except FileNotFoundError:
        return []


@dataclass(frozen=True)
class Request:
    """Shaped like Hermes's ApprovalRequest."""

    request_id: str = "r1"
    command: str = "rm -rf build/"
    description: str = "recursive delete"
    timeout_seconds: float = 600

    def respond(self, choice):
        return ("decision", self.request_id, choice)


class Env:
    def __init__(self, **values):
        self.values = values

    def __enter__(self):
        self.saved = {k: os.environ.get(k) for k in self.values}
        for k, v in self.values.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def __exit__(self, *exc):
        for k, v in self.saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


class ApprovalTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = self.tmp.name

    def tearDown(self):
        self.tmp.cleanup()

    def present(self, exit_code, request=Request()):
        with Env(ELFWHERE_ACCOUNT="my-agent", ELFWHERE_CLI=fake_cli(self.dir, exit_code)):
            return elfwhere.present(request)

    def test_allowed_runs_once(self):
        self.assertEqual(self.present(0), ("decision", "r1", "once"))

    def test_denied_and_no_answer_deny(self):
        self.assertEqual(self.present(2)[2], "deny")
        self.assertEqual(self.present(3)[2], "deny")

    def test_a_failing_cli_denies(self):
        self.assertEqual(self.present(1)[2], "deny")

    def test_asks_with_the_command_and_a_shorter_timeout(self):
        self.present(0, Request(timeout_seconds=300))
        args = calls(self.dir)[0]["args"]
        self.assertEqual(args[:3], ["--as", "my-agent", "ask"])
        self.assertIn("--title=rm -rf build/", args)
        self.assertIn(f"--timeout={300 - elfwhere.DEADLINE_MARGIN_S}", args)
        details = next(a for a in args if a.startswith("--details="))
        self.assertIn("recursive delete", details)

    def test_a_command_starting_with_a_dash_stays_one_value(self):
        self.present(0, Request(command="--help"))
        self.assertIn("--title=--help", calls(self.dir)[0]["args"])

    def test_long_commands_go_in_full_into_the_details(self):
        command = "echo " + "x" * 400
        self.present(0, Request(command=command))
        args = calls(self.dir)[0]["args"]
        title = next(a for a in args if a.startswith("--title="))
        self.assertLessEqual(len(title), len("--title=") + 180)
        self.assertIn(command, next(a for a in args if a.startswith("--details=")))

    def test_the_card_says_where_the_message_came_from(self):
        with elfwhere._origins_lock:
            elfwhere._origins["r1"] = {"room": "Dev room", "from": "Ana", "_at": "0"}
        self.present(0)
        details = next(a for a in calls(self.dir)[0]["args"] if a.startswith("--details="))
        self.assertIn("from Ana in Dev room", details)
        self.assertNotIn("r1", elfwhere._origins)

    def test_without_an_account_it_raises_so_hermes_denies(self):
        with Env(ELFWHERE_ACCOUNT=None):
            with self.assertRaises(RuntimeError):
                elfwhere.present(Request())


class AskToolsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = self.tmp.name
        self.saved = (elfwhere._hook_budget, elfwhere._hermes_flags)
        elfwhere._hook_budget = lambda: 600.0
        elfwhere._hermes_flags = lambda command: command.startswith("rm ")

    def tearDown(self):
        elfwhere._hook_budget, elfwhere._hermes_flags = self.saved
        self.tmp.cleanup()

    def call(self, exit_code, tool="terminal", args=None):
        with Env(ELFWHERE_ASK_TOOLS="terminal, write_file", ELFWHERE_ACCOUNT="my-agent",
                 ELFWHERE_CLI=fake_cli(self.dir, exit_code)):
            return elfwhere._pre_tool_call(tool_name=tool, args=args or {"command": "uname -s"})

    def test_allowed_lets_the_call_run(self):
        self.assertIsNone(self.call(0))
        args = calls(self.dir)[0]["args"]
        self.assertIn("--title=uname -s", args)
        self.assertIn(f"--timeout={600 - elfwhere.DEADLINE_MARGIN_S}", args)

    def test_denied_or_no_answer_blocks_with_a_reason(self):
        self.assertEqual(self.call(2), {"action": "block", "message": unittest.mock.ANY})
        self.assertIn("denied", self.call(2)["message"])
        self.assertIn("didn't answer", self.call(3)["message"])

    def test_commands_hermes_flags_are_left_to_the_transport(self):
        self.assertIsNone(self.call(2, args={"command": "rm -rf build"}))
        self.assertEqual(calls(self.dir), [])

    def test_other_tools_show_their_arguments(self):
        self.call(0, tool="write_file", args={"path": "a.txt"})
        args = calls(self.dir)[0]["args"]
        self.assertIn("--title=use write_file", args)
        self.assertTrue(any('"path": "a.txt"' in a for a in args))

    def test_unlisted_tools_are_left_alone(self):
        self.assertIsNone(self.call(2, tool="read_file"))
        self.assertEqual(calls(self.dir), [])

    def test_a_short_hook_budget_falls_back_to_hermes_own_prompt(self):
        elfwhere._hook_budget = lambda: 30.0
        self.assertEqual(self.call(0)["action"], "approve")
        self.assertEqual(calls(self.dir), [])


class SetupTests(unittest.TestCase):
    def test_only_a_cli_that_writes_the_messages_is_listened_to(self):
        for ok in ("elfwhere-cli 1.40.0", "elfwhere-cli-dev 1.40.2 (build 130dd4db)", "1.100.0", "2.0.0"):
            self.assertTrue(elfwhere.writes_messages(ok), ok)
        for old in ("elfwhere-cli 1.39.0 (build 140dd4db)", "1.4.0", "0.41.0", "command not found", ""):
            self.assertFalse(elfwhere.writes_messages(old), old)

    def test_the_cli_is_told_hermes_is_the_session_not_an_outer_chat(self):
        with Env(CLAUDE_CODE_SESSION_ID="outer", ELFWHERE_SESSION=None):
            env = elfwhere.cli_env("my-agent")
        self.assertNotIn("CLAUDE_CODE_SESSION_ID", env)
        self.assertEqual(env["ELFWHERE_SESSION"], "hermes:my-agent")

    def test_a_hermes_that_is_too_old_says_so_and_gets_nothing(self):
        old = unittest.mock.Mock(spec=["register_platform", "register_hook"])
        with self.assertRaisesRegex(RuntimeError, "Hermes 0.22 or later"):
            elfwhere.register(old)
        old.register_platform.assert_not_called()
        new = unittest.mock.Mock()
        elfwhere.register(new)
        new.register_platform.assert_called_once()
        new.register_approval_transport.assert_called_once()

    def test_enabled_by_the_account(self):
        with Env(ELFWHERE_ACCOUNT=None):
            self.assertIsNone(elfwhere.env_enablement())
        with Env(ELFWHERE_ACCOUNT="my-agent"):
            self.assertEqual(elfwhere.env_enablement()["account"], "my-agent")


try:
    from elfwhere.adapter import ElfwhereAdapter
    from gateway.config import PlatformConfig
    from gateway.platform_registry import PlatformEntry, platform_registry

    # What the plugin's register() does in Hermes: makes "elfwhere" a platform name
    platform_registry.register(PlatformEntry(name="elfwhere", label="Elfwhere",
                                             adapter_factory=ElfwhereAdapter, check_fn=lambda: True))
except Exception:  # Hermes isn't importable here
    ElfwhereAdapter = None


@unittest.skipIf(ElfwhereAdapter is None, "needs Hermes (run with Hermes's Python)")
class AdapterTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = self.tmp.name

    def tearDown(self):
        self.tmp.cleanup()

    def adapter(self, exit_code=0, out=""):
        config = PlatformConfig(enabled=True, extra={"account": "my-agent", "cli": fake_cli(self.dir, exit_code, out)})
        adapter = ElfwhereAdapter(config)
        self.events = []

        async def handle(event):
            self.events.append(event)

        adapter.handle_message = handle
        adapter._message_handler = handle
        return adapter

    def test_messages_become_gateway_messages(self):
        adapter = self.adapter()
        line = json.dumps({"event": "message", "event_id": "$e1", "room_id": "!r", "sender": "@ana:s",
                           "sender_name": "Ana", "room_name": "Ana", "why": "dm", "ts": 1796454008167, "text": "hi", "xml": "<elfwhere-message/>"})
        asyncio.run(adapter._handle_line(line))
        [event] = self.events
        self.assertEqual((event.text, event.message_id), ("<elfwhere-message/>", "$e1"))
        self.assertEqual((event.source.chat_id, event.source.chat_type, event.source.user_id), ("!r", "dm", "@ana:s"))

    def test_notices_wait_for_the_rooms_next_message(self):
        adapter = self.adapter()
        for msg in ({"event": "reaction", "room_id": "!r", "xml": "<elfwhere-reaction/>"},
                    {"event": "listening", "rooms": []}, "not json"):
            asyncio.run(adapter._handle_line(msg if isinstance(msg, str) else json.dumps(msg)))
        self.assertEqual(self.events, [])
        asyncio.run(adapter._handle_line(json.dumps(
            {"event": "message", "event_id": "$e1", "room_id": "!r", "text": "hi", "xml": "<elfwhere-message/>"})))
        self.assertEqual(self.events[0].text, "<elfwhere-reaction/>\n\n<elfwhere-message/>")

    def test_answers_go_into_the_messages_thread(self):
        adapter = self.adapter(out='{"ok":true,"event_id":"$sent"}\n')
        result = asyncio.run(adapter.send("!r", "5", reply_to="$e1"))
        self.assertTrue(result.success)
        self.assertEqual(result.message_id, "$sent")
        call = calls(self.dir)[0]
        self.assertEqual(call["args"], ["--as", "my-agent", "send", "--json", "--thread=$e1", "--text-file", "-"])
        self.assertEqual(call["stdin"], "5")

    def test_without_a_message_to_answer_it_posts_in_the_room(self):
        adapter = self.adapter()
        asyncio.run(adapter.send("!r", "cron result"))
        self.assertIn("--room=!r", calls(self.dir)[0]["args"])

    def test_a_failed_send_reports_it(self):
        adapter = self.adapter(exit_code=1)
        self.assertFalse(asyncio.run(adapter.send("!r", "x", reply_to="$e1")).success)


if __name__ == "__main__":
    unittest.main()
