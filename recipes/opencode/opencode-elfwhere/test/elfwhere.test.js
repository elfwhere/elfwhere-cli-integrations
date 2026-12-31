// node --test (Node 20+). No OpenCode or Elfwhere needed: a fake
// elfwhere-cli records its calls, and a fake client stands in for OpenCode.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import plugin, { card, decision, parseLine, lastAnswer, oneLine, restartDelay, writesMessages, WATCHDOG } from "../elfwhere.js";

test("oneLine squeezes and cuts", () => {
  assert.equal(oneLine("a\n  b", 10), "a b");
  assert.equal(oneLine("abcdef", 4), "abc…");
});

test("card shows the command, its folder and the room", () => {
  const c = card(
    { permission: "bash", patterns: ["uname -s"], metadata: { command: "uname -s", description: "Show the OS" } },
    { directory: "/work", origin: "Owner chat" }
  );
  assert.equal(c.title, "bash: uname -s");
  assert.match(c.details, /Show the OS/);
  assert.match(c.details, /In \/work/);
  assert.match(c.details, /Owner chat/);
});

test("card puts a long command in the details", () => {
  const long = "echo " + "x".repeat(300);
  const c = card({ permission: "bash", patterns: [long], metadata: { command: long } });
  assert.ok(c.title.length <= 186);
  assert.ok(c.details.includes(long));
});

test("card falls back to the file or the patterns", () => {
  assert.equal(card({ permission: "edit", patterns: ["a.txt"], metadata: { filepath: "/w/a.txt" } }).title, "edit: /w/a.txt");
  assert.equal(card({ permission: "external_directory", patterns: ["/tmp/*"], metadata: {} }).title, "external_directory: /tmp/*");
});

test("decision maps ask's exit codes", () => {
  assert.deepEqual(decision(0), { reply: "once" });
  assert.equal(decision(2).reply, "reject");
  assert.match(decision(2).message, /denied/);
  assert.match(decision(3).message, /didn't answer/);
  assert.match(decision(1, "boom").message, /boom/);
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

test("only a CLI that writes the messages is listened to (1.40.0 on)", () => {
  for (const ok of ["elfwhere-cli 1.40.0", "elfwhere-cli-dev 1.40.2 (build 130dd4db)", "1.100.0", "2.0.0"]) assert.equal(writesMessages(ok), true, ok);
  for (const old of ["elfwhere-cli 1.39.0 (build 140dd4db)", "1.4.0", "0.41.0", "command not found", ""]) assert.equal(writesMessages(old), false, old);
});

test("a listener that can't start is tried less and less often, up to 5 minutes", () => {
  assert.deepEqual([0, 1, 2, 6, 60].map(restartDelay), [5_000, 10_000, 20_000, 300_000, 300_000]);
});

test("lastAnswer takes the last assistant text after the last user message", () => {
  const msgs = [
    { info: { role: "user" }, parts: [{ type: "text", text: "q1" }] },
    { info: { role: "assistant" }, parts: [{ type: "text", text: "old" }] },
    { info: { role: "user" }, parts: [{ type: "text", text: "q2" }] },
    { info: { role: "assistant" }, parts: [{ type: "text", text: "Running it" }, { type: "tool" }] },
    { info: { role: "assistant" }, parts: [{ type: "text", text: "Darwin" }, { type: "text", text: "x", synthetic: true }] },
  ];
  assert.equal(lastAnswer(msgs), "Darwin");
  assert.equal(lastAnswer(msgs.slice(0, 3)), "");
  assert.match(
    lastAnswer([{ info: { role: "user" } }, { info: { role: "assistant", error: { name: "APIError", data: { message: "quota" } } }, parts: [] }]),
    /couldn't finish that \(quota\)/
  );
});

// ---- the watchdog ----------------------------------------------------------------

const unix = process.platform !== "win32";

test("the watchdog passes the command's output and exit code through", { skip: !unix }, () => {
  const r = spawnSync("/bin/sh", ["-c", WATCHDOG, "w", String(process.pid), "/bin/sh", "-c", "echo 'a b'; exit 3"], { encoding: "utf8" });
  assert.equal(r.stdout, "a b\n");
  assert.equal(r.status, 3);
});

test("the watchdog ends the command when OpenCode's process is gone", { skip: !unix }, async () => {
  const parent = spawn("/bin/sleep", ["1"]);
  const w = spawn("/bin/sh", ["-c", WATCHDOG, "w", String(parent.pid), "/bin/sleep", "30"]);
  const started = Date.now();
  await new Promise((r) => w.on("close", r));
  assert.ok(Date.now() - started < 8000, "the command was ended");
});

test("killing the watchdog ends the command", { skip: !unix }, async () => {
  const w = spawn("/bin/sh", ["-c", WATCHDOG, "w", String(process.pid), "/bin/sleep", "30"]);
  await new Promise((r) => setTimeout(r, 300));
  const kids = () => spawnSync("pgrep", ["-P", String(w.pid)], { encoding: "utf8" }).stdout.trim();
  const sleeper = kids();
  assert.ok(sleeper, "the command runs");
  w.kill("SIGTERM");
  await new Promise((r) => w.on("close", r));
  assert.notEqual(spawnSync("kill", ["-0", sleeper]).status, 0, "the command is gone");
});

// ---- the plugin, end to end with fakes ----------------------------------------

function fakeCli(dir, { askCode = 0, askSleep = 0 } = {}) {
  const logFile = path.join(dir, "calls.log");
  const script = path.join(dir, "elfwhere-cli");
  const msg = JSON.stringify({ event: "message", room_id: "!room", room_name: "Owner chat", event_id: "$ev1", sender_name: "Owner", text: "what is 2+3?", why: "dm", xml: "<elfwhere-message><text>what is 2+3?</text></elfwhere-message>" });
  fs.writeFileSync(
    script,
    `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
let stdin = "";
if (args.includes("-")) stdin = fs.readFileSync(0, "utf8");
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, stdin }) + "\\n");
const cmd = args[2];
if (cmd === "--version") {
  console.log("elfwhere-cli 1.40.0");
} else if (cmd === "listen") {
  console.log(JSON.stringify({ event: "listening", rooms: [{ room_id: "!room", name: "Owner chat" }] }));
  console.log(${JSON.stringify(msg)});
  setInterval(() => {}, 1000);
} else if (cmd === "ask") {
  setTimeout(() => process.exit(${askCode}), ${askSleep});
} else if (cmd === "send") {
  console.log(JSON.stringify({ event_id: "$sent" }));
}
`
  );
  fs.chmodSync(script, 0o755);
  const calls = () =>
    fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { script, calls };
}

function fakeClient() {
  const seen = { prompts: [], replies: [], created: 0 };
  const client = {
    app: { log: async () => {} },
    session: {
      get: async () => ({ error: { name: "NotFound" } }),
      create: async () => ({ data: { id: `ses_${++seen.created}` } }),
      promptAsync: async (o) => (seen.prompts.push(o), { data: undefined }),
      messages: async () => ({
        data: [
          { info: { role: "user" }, parts: [{ type: "text", text: "q" }] },
          { info: { role: "assistant" }, parts: [{ type: "text", text: "5" }] },
        ],
      }),
    },
    _client: { post: async (o) => (seen.replies.push(o), { data: true, response: { ok: true } }) },
    postSessionIdPermissionsPermissionId: async (o) => (seen.replies.push(o), { data: true }),
  };
  return { client, seen };
}

const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timed out");
};

function setup(t, cliOpts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "elfwhere-oc-"));
  process.env.XDG_DATA_HOME = dir;
  globalThis.__elfwhereListeners?.clear();
  const cli = fakeCli(dir, cliOpts);
  const fc = fakeClient();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, cli, ...fc };
}

test("without an account it does nothing", async () => {
  delete process.env.ELFWHERE_ACCOUNT;
  const hooks = await plugin.server({ client: fakeClient().client, directory: "/w" }, {});
  assert.deepEqual(hooks, {});
});

test("a message becomes a prompt; idle sends the answer into its thread", async (t) => {
  const { dir, cli, client, seen } = setup(t);
  const hooks = await plugin.server({ client, directory: "/w" }, { account: "agent", cli: cli.script });
  t.after(() => hooks.dispose());
  await until(() => seen.prompts.length === 1);
  assert.equal(seen.prompts[0].path.id, "ses_1");
  assert.equal(seen.prompts[0].body.parts[0].text, "<elfwhere-message><text>what is 2+3?</text></elfwhere-message>");
  assert.ok(cli.calls().some((c) => c.args.includes("status") && c.args.includes("working")));
  // both idle events come; the answer goes once
  await Promise.all([
    hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_1" } } }),
    hooks.event({ event: { type: "session.status", properties: { sessionID: "ses_1", status: { type: "idle" } } } }),
  ]);
  await until(() => cli.calls().some((c) => c.args.includes("done")));
  const sends = cli.calls().filter((c) => c.args[2] === "send");
  assert.equal(sends.length, 1);
  assert.ok(sends[0].args.includes("--thread=$ev1"));
  assert.equal(sends[0].stdin, "5");
  // the room's session is kept for next time
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "opencode", "elfwhere", "agent.json"), "utf8")), { "!room": "ses_1" });
});

test("disposed while it waits to try again, nothing keeps the process", { skip: !unix, timeout: 5000 }, async (t) => {
  const code = `
    const { default: plugin } = await import(${JSON.stringify(new URL("../elfwhere.js", import.meta.url).href)});
    let said;
    const waits = new Promise((r) => (said = r));
    const client = { app: { log: async (o) => o.body.message.startsWith("not listening") && said() } };
    const hooks = await plugin.server({ client, directory: "/w" }, { account: "a1", cli: "true" });
    await waits;
    await hooks.dispose();`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: "ignore" });
  t.after(() => child.kill());
  assert.equal(await new Promise((r) => child.on("close", r)), 0);
});

test("a second project in the same process doesn't listen again", async (t) => {
  const { cli, client, seen } = setup(t);
  const a = await plugin.server({ client, directory: "/a" }, { account: "agent", cli: cli.script });
  const b = await plugin.server({ client, directory: "/b" }, { account: "agent", cli: cli.script });
  t.after(() => (a.dispose(), b.dispose()));
  await until(() => seen.prompts.length === 1);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(cli.calls().filter((c) => c.args[2] === "listen").length, 1);
});

for (const [code, expect] of [
  [0, { reply: "once" }],
  [2, { reply: "reject", message: "The owner denied this in Elfwhere." }],
  [3, { reply: "reject", message: "The owner didn't answer in Elfwhere in time." }],
]) {
  test(`a permission asks the owner; ask exit ${code} answers ${expect.reply}`, async (t) => {
    const { cli, client, seen } = setup(t, { askCode: code });
    const hooks = await plugin.server({ client, directory: "/w" }, { account: "agent", cli: cli.script, messages: false, askTimeoutSeconds: 60 });
    t.after(() => hooks.dispose());
    await hooks.event({
      event: { type: "permission.asked", properties: { id: "per_1", sessionID: "ses_9", permission: "bash", patterns: ["uname -s"], metadata: { command: "uname -s" } } },
    });
    await until(() => seen.replies.length === 1);
    const ask = cli.calls().find((c) => c.args[2] === "ask");
    assert.ok(ask.args.includes("--title=bash: uname -s"));
    assert.ok(ask.args.includes("--timeout=60"));
    assert.equal(seen.replies[0].url, "/permission/{requestID}/reply");
    assert.deepEqual(seen.replies[0].path, { requestID: "per_1" });
    assert.deepEqual(seen.replies[0].body, expect);
    assert.equal(cli.calls().filter((c) => c.args[2] === "listen").length, 0);
  });
}

test("a permission answered elsewhere stops the card and isn't answered twice", async (t) => {
  const { cli, client, seen } = setup(t, { askSleep: 10_000 });
  const hooks = await plugin.server({ client, directory: "/w" }, { account: "agent", cli: cli.script, messages: false });
  t.after(() => hooks.dispose());
  const asked = { id: "per_2", sessionID: "ses_9", permission: "edit", patterns: ["a.txt"], metadata: {} };
  await hooks.event({ event: { type: "permission.asked", properties: asked } });
  await until(() => cli.calls().some((c) => c.args[2] === "ask"));
  await hooks.event({ event: { type: "permission.replied", properties: { sessionID: "ses_9", requestID: "per_2", reply: "once" } } });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(seen.replies.length, 0);
});

test("the old reply route is the fallback", async (t) => {
  const { cli, client, seen } = setup(t, { askCode: 0 });
  client._client.post = async () => ({ error: { name: "NotFound" }, response: { ok: false } });
  const hooks = await plugin.server({ client, directory: "/w" }, { account: "agent", cli: cli.script, messages: false });
  t.after(() => hooks.dispose());
  await hooks.event({ event: { type: "permission.asked", properties: { id: "per_3", sessionID: "ses_9", permission: "bash", patterns: ["ls"], metadata: { command: "ls" } } } });
  await until(() => seen.replies.length === 1);
  assert.deepEqual(seen.replies[0].path, { id: "ses_9", permissionID: "per_3" });
  assert.deepEqual(seen.replies[0].body, { response: "once" });
});
