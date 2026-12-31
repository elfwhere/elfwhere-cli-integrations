import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Answer, bridge, HARNESSES, refusal, card, oneLine, options, outcome, parseLine, promptText, PREAMBLE, restartDelay, writesMessages } from "../elfwhere-acp.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(here, "..", "elfwhere-acp.mjs");
const OPTS = [
  { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
  { optionId: "reject_once", kind: "reject_once", name: "Deny" },
];

// ---- pure helpers -----------------------------------------------------------

test("oneLine squashes whitespace and clips", () => {
  assert.equal(oneLine(" a\n b  c ", 10), "a b c");
  assert.equal(oneLine("abcdef", 4), "abc…");
  assert.equal(oneLine(undefined, 4), "");
});

test("card: a shell command", () => {
  const c = card(
    { toolCall: { kind: "execute", title: "uname -s", rawInput: { command: "uname -s", description: "Show the OS" } } },
    { cwd: "/w", origin: "Ops" }
  );
  assert.equal(c.title, "Run: uname -s");
  assert.equal(c.details, "Show the OS\n\nIn /w\n\nWorking on a message in Ops");
});

test("card: a long or multi-line command is shown in full in the details", () => {
  const cmd = "echo one\necho two";
  const c = card({ toolCall: { kind: "execute", rawInput: { command: cmd } } });
  assert.equal(c.title, "Run: echo one echo two");
  assert.ok(c.details.startsWith(cmd));
  const long = "x".repeat(400);
  const d = card({ toolCall: { kind: "execute", rawInput: { command: long } } });
  assert.ok(d.title.length <= 185);
  assert.ok(d.details.startsWith(long));
});

test("card: Cursor's request has only the title and an allowlist note", () => {
  const call = {
    toolCallId: "c1",
    title: "`uname -s > uname.txt && cat uname.txt`",
    kind: "execute",
    content: [{ type: "content", content: { type: "text", text: "Not in allowlist: cat, uname" } }],
  };
  const c = card({ toolCall: call }, { cwd: "/w", origin: "Ops" });
  assert.equal(c.title, "Run: uname -s > uname.txt && cat uname.txt");
  assert.equal(c.details, "Not in allowlist: cat, uname\n\nIn /w\n\nWorking on a message in Ops");
  // The input seen earlier in a tool_call_update wins over the title
  const d = card({ toolCall: { ...call, rawInput: {} } }, { seen: { command: "uname -s > u.txt" } });
  assert.equal(d.title, "Run: uname -s > u.txt");
  assert.equal(card({ toolCall: { kind: "edit", title: "Edit `/w/a.txt`" } }).title, "Edit: /w/a.txt");
});

test("card: an edit, a fetch, an unknown kind", () => {
  assert.equal(card({ toolCall: { kind: "edit", title: "Edit a.txt", rawInput: { path: "/w/a.txt" } } }).title, "Edit: /w/a.txt");
  assert.equal(card({ toolCall: { kind: "fetch", rawInput: { url: "https://x.test" } } }).title, "Fetch: https://x.test");
  assert.equal(card({ toolCall: { kind: "other", title: "github-mcp-server/create_issue" } }).title, "Use a tool: github-mcp-server/create_issue");
  assert.equal(card({}).title, "Use a tool: a tool");
});

test("outcome: allowed, denied, no answer, failure", () => {
  assert.deepEqual(outcome(0, OPTS), { outcome: { outcome: "selected", optionId: "allow_once" } });
  assert.deepEqual(outcome(2, OPTS), { outcome: { outcome: "selected", optionId: "reject_once" } });
  assert.deepEqual(outcome(3, OPTS), { outcome: { outcome: "selected", optionId: "reject_once" } });
  assert.deepEqual(outcome(-1, OPTS), { outcome: { outcome: "selected", optionId: "reject_once" } });
});

test("outcome: never picks an always option for a once answer when once exists; cancels with no reject option", () => {
  const all = [{ optionId: "a", kind: "allow_always" }, ...OPTS, { optionId: "r", kind: "reject_always" }];
  assert.equal(outcome(0, all).outcome.optionId, "allow_once");
  assert.equal(outcome(2, all).outcome.optionId, "reject_once");
  assert.deepEqual(outcome(2, [{ optionId: "a", kind: "allow_once" }]), { outcome: { outcome: "cancelled" } });
  assert.deepEqual(outcome(0, []), { outcome: { outcome: "cancelled" } });
});

test("refusal says what wasn't done and why", () => {
  assert.equal(refusal({ title: "Run: rm -rf x", code: 2 }), "I didn't do that: the owner denied `rm -rf x` in Elfwhere, so I stopped there.");
  assert.match(refusal({ title: "Edit: /a: b", code: 3 }), /nobody answered the approval for `\/a: b` in time/);
  assert.match(refusal({ title: "Run: x", code: -1 }), /couldn't ask the owner about `x`/);
});

test("parseLine keeps what the CLI wrote for the agent, skips the rest", () => {
  const m = { event: "message", room_id: "!r", event_id: "$e", text: "hi", xml: "<elfwhere-message/>" };
  const reaction = { event: "reaction", room_id: "!r", xml: "<elfwhere-reaction/>" };
  assert.deepEqual(parseLine(JSON.stringify(m)), m);
  assert.deepEqual(parseLine(JSON.stringify(reaction)), reaction);
  // A late answer to a card: no `ask` took it
  assert.ok(parseLine(JSON.stringify({ ...m, kind: "answer" })));
  assert.equal(parseLine(JSON.stringify({ event: "listening", rooms: [] })), null);
  assert.equal(parseLine("not json"), null);
  assert.equal(parseLine("null"), null);
});

test("promptText: what's the bridge's own, then what came, unchanged", () => {
  assert.equal(promptText(["<a>1</a>", "<b/>"]), `${PREAMBLE}\n\n<a>1</a>\n\n<b/>`);
});

test("only a CLI that writes the messages is listened to (1.40.0 on)", () => {
  for (const ok of ["elfwhere-cli 1.40.0", "elfwhere-cli-dev 1.40.2 (build 130dd4db)", "1.100.0", "2.0.0"]) assert.equal(writesMessages(ok), true, ok);
  for (const old of ["elfwhere-cli 1.39.0 (build 140dd4db)", "1.4.0", "0.41.0", "command not found", ""]) assert.equal(writesMessages(old), false, old);
});

test("a listener that can't start is tried less and less often, up to 5 minutes", () => {
  assert.deepEqual([0, 1, 2, 6, 60].map(restartDelay), [5_000, 10_000, 20_000, 300_000, 300_000]);
});

test("Answer keeps the text after the last tool call", () => {
  const a = new Answer();
  const chunk = (text) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  a.update(chunk("I'll "));
  a.update(chunk("run it."));
  a.update({ sessionUpdate: "tool_call" });
  a.update({ sessionUpdate: "tool_call_update" });
  a.update(chunk("Done: "));
  a.update(chunk("Darwin"));
  a.update({ sessionUpdate: "usage_update" });
  assert.equal(a.final(), "Done: Darwin");
  const b = new Answer();
  b.update(chunk("only"));
  b.update({ sessionUpdate: "tool_call" });
  assert.equal(b.final(), "only"); // nothing after the tool: keep what there was
});

test("options: argv wins over env; harness options after --", () => {
  const o = options(["--account", "a1", "--harness", "cursor", "--ask-timeout=5", "--cwd", "/tmp", "--", "--model", "m"], {
    ELFWHERE_ACCOUNT: "env",
    ELFWHERE_CLI: "/x/cli",
    CURSOR_CONFIG_DIR: "/h",
  });
  assert.equal(o.account, "a1");
  assert.equal(o.cli, "/x/cli");
  assert.equal(o.askTimeout, 10); // at least 10 s
  assert.equal(o.cwd, path.resolve("/tmp"));
  assert.deepEqual(o.agentArgs, ["--model", "m"]);
  assert.deepEqual(o.command, ["agent", "--model", "m", "acp"]);
  assert.equal(o.name, "Cursor");
  assert.equal(o.state, path.join("/h", "elfwhere", "a1.json"));
  assert.throws(() => options(["--nope"], {}), /unknown option/);
  assert.throws(() => options(["--account", "a", "--harness", "nope"], {}), /unknown harness/);
  assert.throws(() => options(["--account", "a"], {}), /--harness .* or --agent-cmd/);
});

test("options: Copilot's options go after --acp; its state in COPILOT_HOME", () => {
  const o = options(["--account", "a1", "--harness=copilot", "--bin", "/opt/copilot", "--", "--allow-tool=shell(touch)"], { COPILOT_HOME: "/c" });
  assert.deepEqual(o.command, ["/opt/copilot", "--acp", "--allow-tool=shell(touch)"]);
  assert.deepEqual(o.meta, HARNESSES.copilot.meta);
  assert.equal(o.state, path.join("/c", "elfwhere", "a1.json"));
});

test("options: any ACP server with --agent-cmd", () => {
  const o = options(["--account", "a1", "--agent-cmd", "gemini  --experimental-acp", "--", "-m", "x"], {});
  assert.deepEqual(o.command, ["gemini", "--experimental-acp", "-m", "x"]);
  assert.equal(o.name, "gemini");
  assert.equal(o.meta, undefined);
  assert.match(o.state, /\.config\/elfwhere-acp\/a1\.json$/);
});

// ---- the bridge, end to end with stand-ins ----------------------------------

const FAKES = {
  cursor: ["--harness", "cursor", "--bin", path.join(here, "..", "test-support", "fake-cursor.mjs")],
  copilot: ["--harness", "copilot", "--bin", path.join(here, "..", "test-support", "fake-copilot.mjs")],
  // Any ACP server, named by its command
  custom: ["--agent-cmd", `${path.join(here, "..", "test-support", "fake-copilot.mjs")} --acp`],
};

function runBridge({ messages, askCode = 0, sessions = "", state, extra = [], harness = "cursor" }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "elfwhere-acp-"));
  const log = path.join(dir, "log.jsonl");
  const msgs = path.join(dir, "messages.jsonl");
  fs.writeFileSync(msgs, messages.map((m) => JSON.stringify(m)).join("\n") + "\n");
  if (state) fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
  const child = spawn(
    process.execPath,
    [BRIDGE, "--account", "agent1", "--cli", path.join(here, "..", "test-support", "fake-cli.mjs"), ...FAKES[harness], "--cwd", dir, "--state", path.join(dir, "state.json"), ...extra],
    {
      env: { ...process.env, FAKE_LOG: log, FAKE_MESSAGES: msgs, FAKE_ASK_CODE: String(askCode), FAKE_SESSIONS: sessions },
      stdio: ["ignore", "ignore", "pipe"],
    }
  );
  // Both stand-ins log as "cursor" or "copilot"; read either as .cursor
  const entries = () =>
    fs.existsSync(log)
      ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => {
          const e = JSON.parse(l);
          return e.copilot ? { ...e, cursor: e.copilot } : e;
        })
      : [];
  const until = async (pred, ms = 8000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (pred(entries())) return entries();
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("timed out; log:\n" + JSON.stringify(entries(), null, 1));
  };
  const stop = (signal = "SIGTERM") =>
    new Promise((res) => {
      if (child.exitCode !== null || child.signalCode !== null) return res();
      // "exit", not "close": a process the bridge left behind keeps its pipes open
      child.on("exit", res);
      child.kill(signal);
    });
  return { dir, entries, until, stop };
}

const cliCalls = (log, cmd) => log.filter((e) => e.args?.[2] === cmd);
const msg = (id, text, room = "!room") => ({ event: "message", room_id: room, room_name: "Ops", event_id: id, sender_name: "Ann", text, xml: `<elfwhere-message event_id="${id}"><text>${text}</text></elfwhere-message>` });

test("a message is answered in its thread, with working and done around it", async () => {
  const b = runBridge({ messages: [msg("$m1", "What is 2+3?")] });
  try {
    const log = await b.until((l) => cliCalls(l, "status").some((e) => e.args[3] === "done"));
    const send = cliCalls(log, "send")[0];
    assert.deepEqual(send.args.slice(2), ["send", "--json", "--thread=$m1", "--text-file", "-"]);
    assert.equal(send.input, "5");
    assert.deepEqual(cliCalls(log, "status").map((e) => e.args[3]), ["working", "done"]);
    assert.equal(cliCalls(log, "status")[0].args[4], "--room=!room");
    assert.equal(cliCalls(log, "ask").length, 0);
    assert.equal(cliCalls(log, "listen")[0].args.slice(2).join(" "), "listen --json");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(b.dir, "state.json"), "utf8")), { "!room": "s1" });
  } finally {
    await b.stop();
  }
});

test("a call that needs approval sends a card; Allow runs it", async () => {
  const b = runBridge({ messages: [msg("$m2", "touch f please")], askCode: 0 });
  try {
    const log = await b.until((l) => cliCalls(l, "send").length > 0);
    const ask = cliCalls(log, "ask")[0].args.slice(2);
    assert.equal(ask[0], "ask");
    assert.equal(ask[1], "--title=Run: touch f");
    assert.match(ask[2], /^--details=Not in allowlist: touch\n\nIn .+\n\nWorking on a message in Ops$/);
    assert.equal(ask[3], "--timeout=600");
    assert.equal(cliCalls(log, "send")[0].input, "Ran it.");
  } finally {
    await b.stop();
  }
});

test("Deny (exit 2) and no answer (exit 3) reject the call; the agent's own words are sent", async () => {
  for (const code of [2, 3]) {
    const b = runBridge({ messages: [msg("$m3", "touch f please")], askCode: code });
    try {
      const log = await b.until((l) => cliCalls(l, "send").length > 0);
      assert.equal(cliCalls(log, "send")[0].input, "The command was rejected, so f wasn't created.");
    } finally {
      await b.stop();
    }
  }
});

test("a rejected call the agent says nothing about gets the bridge's note", async () => {
  const b = runBridge({ messages: [msg("$m6", "touch f please, silent")], askCode: 2 });
  try {
    const log = await b.until((l) => cliCalls(l, "send").length > 0);
    assert.equal(cliCalls(log, "send")[0].input, refusal({ title: "Run: touch f", code: 2 }));
  } finally {
    await b.stop();
  }
});

test("Cursor: options go before acp", async () => {
  const b = runBridge({ messages: [msg("$m7", "What is 2+3?")], extra: ["--", "--model", "m1"] });
  try {
    const log = await b.until((l) => cliCalls(l, "send").length > 0);
    assert.deepEqual(log.find((e) => e.cursor?.argv).cursor.argv, ["--model", "m1", "acp"]);
  } finally {
    await b.stop();
  }
});

test("a saved session is loaded again; its replayed history isn't sent", async () => {
  const b = runBridge({ messages: [msg("$m4", "What is 2+3?")], sessions: "old1", state: { "!room": "old1" } });
  try {
    const log = await b.until((l) => cliCalls(l, "send").length > 0);
    const methods = log.filter((e) => e.cursor?.method).map((e) => e.cursor.method);
    assert.deepEqual(methods, ["initialize", "session/load", "session/prompt"]);
    assert.equal(log.find((e) => e.cursor?.method === "session/prompt").cursor.params.sessionId, "old1");
    assert.equal(cliCalls(log, "send")[0].input, "5");
  } finally {
    await b.stop();
  }
});

test("a saved session that's gone is replaced by a new one", async () => {
  const b = runBridge({ messages: [msg("$m5", "What is 2+3?")], state: { "!room": "gone" } });
  try {
    const log = await b.until((l) => cliCalls(l, "send").length > 0);
    const methods = log.filter((e) => e.cursor?.method).map((e) => e.cursor.method);
    assert.deepEqual(methods, ["initialize", "session/load", "session/new", "session/prompt"]);
    await b.until(() => JSON.parse(fs.readFileSync(path.join(b.dir, "state.json"), "utf8"))["!room"] !== "gone");
  } finally {
    await b.stop();
  }
});

test("rooms get their own sessions; notices aren't prompts", async () => {
  const b = runBridge({
    messages: [
      { event: "listening", rooms: [{ room_id: "!a", name: "A" }] },
      { event: "reaction", room_id: "!a", xml: "<elfwhere-reaction/>" },
      msg("$a1", "What is 2+3?", "!a"),
      msg("$b1", "What is 2+3?", "!b"),
    ],
  });
  try {
    const log = await b.until((l) => cliCalls(l, "send").length === 2);
    const prompts = log.filter((e) => e.cursor?.method === "session/prompt");
    assert.equal(prompts.length, 2);
    assert.notEqual(prompts[0].cursor.params.sessionId, prompts[1].cursor.params.sessionId);
    assert.deepEqual(cliCalls(log, "send").map((e) => e.args[4]).sort(), ["--thread=$a1", "--thread=$b1"]);
  } finally {
    await b.stop();
  }
});

test("messages that come during a turn go into the next turn together", async () => {
  const b = runBridge({
    messages: [msg("$q1", "touch f please"), msg("$q2", "What is 2+3?"), msg("$q3", "and again 2+3")],
  });
  try {
    const log = await b.until((l) => cliCalls(l, "send").length === 2);
    const prompts = log.filter((e) => e.cursor?.method === "session/prompt").map((e) => e.cursor.params.prompt[0].text);
    assert.equal(prompts.length, 2);
    assert.match(prompts[1], /\$q2[\s\S]*\$q3/);
    assert.equal(cliCalls(log, "send")[1].args[4], "--thread=$q3");
  } finally {
    await b.stop();
  }
});

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("kill -9 of the bridge leaves no harness running (Cursor's ignores closed input)", { skip: process.platform === "win32" }, async () => {
  const b = runBridge({ messages: [msg("$k1", "What is 2+3?")] });
  const log = await b.until((l) => cliCalls(l, "send").length > 0);
  const pid = log.find((e) => e.cursor?.pid).cursor.pid;
  assert.ok(alive(pid));
  await b.stop("SIGKILL");
  const end = Date.now() + 5000;
  while (alive(pid) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
  const left = alive(pid);
  if (left) process.kill(pid, "SIGKILL");
  assert.equal(left, false, "agent acp outlived the bridge");
});

// ---- Copilot (copilot --acp) and any ACP server -----------------------------

test("Copilot: options after --acp, its _meta at initialize, a plain answer", async () => {
  const b = runBridge({ messages: [msg("$c1", "What is 2+3?")], harness: "copilot", extra: ["--", "--allow-tool=x"] });
  try {
    const log = await b.until((l) => cliCalls(l, "send").length > 0);
    assert.deepEqual(log.find((e) => e.cursor?.argv).cursor.argv, ["--acp", "--allow-tool=x"]);
    const init = log.find((e) => e.cursor?.method === "initialize").cursor.params;
    assert.deepEqual(init.clientCapabilities._meta, { "github.com/copilot": { interactive: false } });
    assert.equal(cliCalls(log, "send")[0].input, "5");
  } finally {
    await b.stop();
  }
});

test("Copilot: Allow runs the call; the card has its description", async () => {
  const b = runBridge({ messages: [msg("$c2", "touch f please")], harness: "copilot", askCode: 0 });
  try {
    const log = await b.until((l) => cliCalls(l, "send").length > 0);
    const ask = cliCalls(log, "ask")[0].args.slice(2);
    assert.equal(ask[1], "--title=Run: touch f");
    assert.match(ask[2], /^--details=Make f\n\nIn .+\n\nWorking on a message in Ops$/);
    assert.equal(cliCalls(log, "send")[0].input, "Ran it.");
  } finally {
    await b.stop();
  }
});

test("Copilot: a rejected call ends its turn; the bridge says why", async () => {
  for (const code of [2, 3]) {
    const b = runBridge({ messages: [msg("$c3", "touch f please")], harness: "copilot", askCode: code });
    try {
      const log = await b.until((l) => cliCalls(l, "send").length > 0);
      assert.equal(cliCalls(log, "send")[0].input, refusal({ title: "Run: touch f", code }));
    } finally {
      await b.stop();
    }
  }
});

test("--agent-cmd runs any ACP server, with no harness _meta", async () => {
  const b = runBridge({ messages: [msg("$g1", "What is 2+3?")], harness: "custom" });
  try {
    const log = await b.until((l) => cliCalls(l, "send").length > 0);
    assert.deepEqual(log.find((e) => e.cursor?.argv).cursor.argv, ["--acp"]);
    assert.equal(log.find((e) => e.cursor?.method === "initialize").cursor.params.clientCapabilities._meta, undefined);
    assert.equal(cliCalls(log, "send")[0].input, "5");
  } finally {
    await b.stop();
  }
});

test("stopped while it waits to try again, it ends at once", { timeout: 3000 }, async () => {
  const said = [];
  const o = options(["--account", "a1", "--agent-cmd", "true", "--cli", "true"], {});
  const b = bridge(o, { log: (...a) => said.push(a.join(" ")) });
  const ended = b.start();
  while (!said.some((s) => s.startsWith("not listening"))) await new Promise((r) => setTimeout(r, 20));
  b.stop();
  await ended;
});

test("without a harness it says so and exits 64", async () => {
  const child = spawn(process.execPath, [BRIDGE, "--account", "a1"], { env: { ...process.env, ELFWHERE_HARNESS: "", ELFWHERE_AGENT_CMD: "" }, stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  assert.equal(await new Promise((r) => child.on("close", r)), 64);
  assert.match(err, /--harness/);
});

test("without an account it says so and exits 64", async () => {
  const child = spawn(process.execPath, [BRIDGE], { env: { ...process.env, ELFWHERE_ACCOUNT: "" }, stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  const code = await new Promise((r) => child.on("close", r));
  assert.equal(code, 64);
  assert.match(err, /--account/);
});
