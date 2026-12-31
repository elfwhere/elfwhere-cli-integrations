// Every plugin gives its agent the same messages: what elfwhere-cli wrote
// (`xml` on each `listen --json` line), unchanged, with nothing left out.
//
//   node --test tests/messages/plugins.test.mjs
//
// Needs no harness and no Elfwhere: a stand-in CLI plays samples.jsonl, made
// by elfwhere-cli 1.40.0. A new plugin joins by adding itself to PLUGINS.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const here = import.meta.dirname;
const top = path.join(here, "..", "..", "recipes");
const CLI = path.join(here, "fake-cli.mjs");
const lines = fs.readFileSync(path.join(here, "samples.jsonl"), "utf8").trim().split("\n");
const samples = lines.map((l) => JSON.parse(l));
const first = samples[0];
const messages = samples.filter((s) => s.event === "message" && s.xml);
const notices = samples.filter((s) => s.event !== "message" && s.xml);

const host = (name) => [process.execPath, path.join(here, "host.mjs"), name];
const python = ["python3", "python"].find((p) => spawnSync(p, ["-c", "import sys; sys.exit(sys.version_info < (3, 9))"]).status === 0);
/** name → its command, the help its agent needs, who posts the answer */
const PLUGINS = {
  "DeepSeek Harness": { run: host("dsh"), help: first.reply_help },
  OpenCode: { run: host("opencode"), help: first.message_help, posts: true },
  OpenClaw: { run: host("openclaw"), help: first.message_help },
  "ACP bridge": {
    run: [process.execPath, path.join(top, "acp-bridge/elfwhere-acp/elfwhere-acp.mjs"), "--account", "my-agent", "--cli", CLI, "--agent-cmd", path.join(here, "fake-acp.mjs")],
    help: first.message_help,
    posts: true,
  },
  Hermes: { run: [python, path.join(here, "hermes.py")], help: first.message_help, posts: true, skip: !python },
  "Hermes, older": { run: [python, path.join(here, "hermes.py")], help: first.message_help, posts: true, skip: !python, env: { FAKE_OLD_HERMES: "1" } },
};

/** Runs a plugin on these lines until `enough` or `ms`; what was logged */
async function play(plugin, { said = lines, version = "1.40.0", enough = () => false, ms = 1500 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "elfwhere-messages-"));
  const file = path.join(dir, "log.jsonl");
  fs.writeFileSync(file, "");
  fs.writeFileSync(path.join(dir, "samples.jsonl"), said.join("\n") + "\n");
  const env = {
    ...process.env,
    HOME: dir,
    XDG_DATA_HOME: dir,
    FAKE_DIR: dir,
    FAKE_CLI: CLI,
    FAKE_LOG: file,
    FAKE_SAMPLES: path.join(dir, "samples.jsonl"),
    FAKE_VERSION: version,
    ELFWHERE_STATE: path.join(dir, "state.json"),
    // As when the harness was started from a Claude Code or Codex chat
    CLAUDE_CODE_SESSION_ID: "outer",
    CODEX_THREAD_ID: "outer",
    PYTHONDONTWRITEBYTECODE: "1",
    ...plugin.env,
  };
  for (const k of ["ELFWHERE_SESSION", "DSH_SESSION_ID"]) delete env[k];
  let err = "";
  const child = spawn(plugin.run[0], plugin.run.slice(1), { env, stdio: ["ignore", "ignore", "pipe"], detached: process.platform !== "win32" });
  child.stderr.on("data", (d) => (err += d));
  const read = () => fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const end = Date.now() + ms;
  while (Date.now() < end && !enough(read())) await new Promise((r) => setTimeout(r, 50));
  try {
    process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGKILL");
  } catch {}
  const log = read();
  return { turns: log.filter((e) => e.turn !== undefined).map((e) => e.turn), log, calls: log.filter((e) => e.args), err };
}

const count = (text, part) => text.split(part).length - 1;

for (const [name, plugin] of Object.entries(PLUGINS))
  describe(name, { concurrency: true, skip: plugin.skip || false }, () => {
    // Late answers to a card too: they come here only when no `ask` took them
    test("the agent reads each message as the CLI wrote it", async () => {
      const all = (log) => messages.every((m) => log.some((e) => e.turn?.includes(m.xml)));
      const { turns, err } = await play(plugin, { enough: all, ms: 15_000 });
      const read = turns.join("\n\n");
      for (const m of [...messages, ...notices]) assert.equal(count(read, m.xml), 1, `${m.xml}\n--- ${err}\n${read}`);
      // What the elements mean, once in each session or as its instructions
      assert.ok(turns[0].includes(plugin.help), read);
      // Its own words are left out: nothing told twice, in another form
      assert.doesNotMatch(read.replaceAll(plugin.help, "").replace(/<elfwhere-[\s\S]*?<\/elfwhere-[a-z]+>/g, ""), /Lin|Ada|\$with|notes\.pdf/);
    });

    test("a notice starts no turn; it comes with the next message", async () => {
      const only = samples.map((s, i) => (s.event === "message" ? null : lines[i])).filter(Boolean);
      const { turns, calls } = await play(plugin, { said: only });
      assert.ok(calls.some((c) => c.args[2] === "listen"), "it listens");
      assert.deepEqual(turns, []);
    });

    test("an older CLI isn't listened to, or its messages would be lost", async () => {
      const { turns, calls, err } = await play(plugin, { version: "1.39.0" });
      assert.ok(calls.some((c) => c.args.includes("--version")), "it asks the version");
      assert.ok(!calls.some((c) => c.args[2] === "listen"), "it doesn't listen");
      assert.deepEqual(turns, []);
      assert.match(err, /1\.40\.0/);
    });

    test("the CLI is told which session speaks", async () => {
      const sent = (log) => log.some((e) => e.args?.[2] === (plugin.posts ? "send" : "listen"));
      const { calls } = await play(plugin, { enough: sent, ms: 15_000 });
      const own = new Set(calls.map((c) => c.session));
      assert.equal(own.size, 1, [...own].join(", "));
      assert.ok(![...own].some((s) => !s || s === "outer"), [...own].join(", "));
    });
  });

test("Hermes: its own commands reach it as they were typed", { skip: PLUGINS.Hermes.skip }, async () => {
  const command = { ...messages[2], text: "/new", xml: messages[2].xml.replace("What do you make of this?", "/new") };
  const { turns } = await play(PLUGINS.Hermes, { said: [lines[0], JSON.stringify(command)], enough: (l) => l.some((e) => e.turn), ms: 15_000 });
  assert.deepEqual(turns, ["/new"]);
});
