// Tests for the Elfwhere plugin, without OpenClaw or Elfwhere: a fake
// elfwhere-cli records its arguments and answers as told, and a stub of the
// plugin API collects what the plugin registers.
//
//   node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

// The plugin imports openclaw/plugin-sdk/plugin-entry; give it a stand-in
// beside a copy of index.js, so the test needs no OpenClaw install.
const work = fs.mkdtempSync(path.join(os.tmpdir(), "elfwhere-plugin-test-"));
const sdk = path.join(work, "node_modules/openclaw/plugin-sdk");
fs.mkdirSync(sdk, { recursive: true });
fs.writeFileSync(
  path.join(work, "node_modules/openclaw/package.json"),
  JSON.stringify({
    name: "openclaw",
    type: "module",
    exports: { "./plugin-sdk/plugin-entry": "./plugin-sdk/plugin-entry.js" },
  })
);
fs.writeFileSync(
  path.join(sdk, "plugin-entry.js"),
  "export const definePluginEntry = (e) => e;\n"
);
fs.copyFileSync(path.join(here, "..", "index.js"), path.join(work, "index.js"));
const plugin = (await import(pathToFileURL(path.join(work, "index.js")).href))
  .default;

// A fake elfwhere-cli: logs each call as a JSON line, reads stdin when given,
// and exits with FAKE_ASK_EXIT for ask. listen prints FAKE_LISTEN lines.
const fake = path.join(work, "fake-cli");
const log = path.join(work, "calls.log");
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
let stdin = null;
if (args.includes("--text-file")) stdin = fs.readFileSync(0, "utf8");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, stdin }) + "\\n");
const cmd = args[2];
if (cmd === "--version") { console.log("elfwhere-cli 1.40.0"); process.exit(0); }
if (cmd === "ask") process.exit(Number(process.env.FAKE_ASK_EXIT ?? 0));
if (cmd === "send") { console.log("Sent: $sent1"); process.exit(0); }
if (cmd === "listen") {
  for (const l of (process.env.FAKE_LISTEN ?? "").split("\\n").filter(Boolean)) console.log(l);
  setInterval(() => {}, 1000);
  process.on("SIGTERM", () => process.exit(0));
  return;
}
process.exit(0);
`,
  { mode: 0o755 }
);
/** The value of --name=value in a call's arguments */
const opt = (args, name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const calls = () =>
  fs.existsSync(log)
    ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];

function load(config = {}, extra = {}) {
  fs.rmSync(log, { force: true });
  const hooks = {};
  const tools = {};
  const warnings = [];
  const api = {
    pluginConfig: { account: "my-agent", cli: fake, ...config },
    config: extra.config ?? {},
    logger: { warn: (m) => warnings.push(m), info() {}, debug() {} },
    on: (name, handler, opts) => (hooks[name] = { handler, opts }),
    registerTool: (t) => (tools[t.name] = t),
  };
  plugin.register(api);
  return { hooks, tools, warnings };
}

test("without an account it registers nothing and says why", () => {
  const { hooks, tools, warnings } = load({ account: "" });
  assert.deepEqual(Object.keys(hooks), []);
  assert.deepEqual(Object.keys(tools), []);
  assert.match(warnings[0], /account/);
});

test("the approval hook matches exec and may wait 10 minutes", () => {
  const { hooks } = load();
  const h = hooks.before_tool_call;
  assert.deepEqual(h.opts.matcher, ["exec"]);
  assert.equal(h.opts.timeoutMs, 600_000);
});

test("askTools changes which tools ask", () => {
  const { hooks } = load({ askTools: ["exec", "apply_patch"] });
  assert.deepEqual(hooks.before_tool_call.opts.matcher, ["exec", "apply_patch"]);
});

for (const [exit, blocked, reason] of [
  ["0", false, null],
  ["2", true, /denied/],
  ["3", true, /didn't answer/],
  ["1", true, /Couldn't ask/],
]) {
  test(`ask exit ${exit} ${blocked ? "blocks" : "allows"} the call`, async () => {
    process.env.FAKE_ASK_EXIT = exit;
    const { hooks } = load();
    const result = await hooks.before_tool_call.handler(
      { toolName: "exec", params: { command: "rm -rf build/", workdir: "/w" } },
      { agentId: "main" }
    );
    if (!blocked) assert.equal(result, undefined);
    else {
      assert.equal(result.block, true);
      assert.match(result.blockReason, reason);
    }
    const ask = calls().find((c) => c.args[2] === "ask");
    assert.deepEqual(ask.args.slice(0, 3), ["--as", "my-agent", "ask"]);
    assert.equal(opt(ask.args, "title"), "exec: rm -rf build/");
    assert.match(opt(ask.args, "details"), /In \/w/);
    assert.equal(opt(ask.args, "timeout"), "540");
  });
}

test("a command is passed as one argument, never through a shell", async () => {
  process.env.FAKE_ASK_EXIT = "0";
  const { hooks } = load();
  const command = `echo "$(whoami)"; rm -rf ~ && echo '\`x\`'`;
  await hooks.before_tool_call.handler({ toolName: "exec", params: { command } }, {});
  const ask = calls().find((c) => c.args[2] === "ask");
  assert.equal(opt(ask.args, "title"), `exec: ${command}`);
});

test("Code Mode's outer JavaScript cell doesn't ask; its shell commands do", async () => {
  process.env.FAKE_ASK_EXIT = "2";
  const { hooks } = load();
  const outer = await hooks.before_tool_call.handler(
    { toolName: "exec", toolKind: "code_mode_exec", params: { code: "text(1)" } },
    {}
  );
  assert.equal(outer, undefined);
  assert.equal(calls().length, 0);
  const inner = await hooks.before_tool_call.handler(
    { toolName: "exec", params: { command: "date -u" } },
    {}
  );
  assert.equal(inner.block, true);
});

test("elfwhere_send answers in the thread, with the text on stdin", async () => {
  const { tools } = load();
  const text = 'Done: $HOME "quoted" @someone';
  const res = await tools.elfwhere_send.execute("id", { text, thread: "$ev1" });
  assert.equal(res.details.ok, true);
  const send = calls().find((c) => c.args[2] === "send");
  assert.deepEqual(send.args, ["--as", "my-agent", "send", "--text-file", "-", "--thread=$ev1"]);
  assert.equal(send.stdin, text);
});

test("each Elfwhere message becomes a turn through /hooks/agent, with status around it", async () => {
  const posts = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      posts.push({ headers: req.headers, body: JSON.parse(body) });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true, runId: "r1", completion: { status: "ok" } }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  process.env.FAKE_LISTEN = [
    JSON.stringify({ event: "listening", rooms: [], message_help: "WHAT THEY MEAN" }),
    JSON.stringify({
      event: "message",
      event_id: "$m1",
      room_id: "!dm",
      room_name: "Owner",
      sender: "@owner:server",
      sender_name: "Owner",
      delivery_reason: "direct message",
      text: "What is 2+3?",
      xml: '<elfwhere-message event_id="$m1"><text>What is 2+3?</text></elfwhere-message>',
    }),
  ].join("\n");
  const { hooks } = load(
    {},
    { config: { gateway: { port }, hooks: { token: "tok", path: "/hooks" } } }
  );
  hooks.gateway_start.handler({}, {});
  try {
    for (let i = 0; i < 100 && !calls().some((c) => c.args.join(" ").includes("status done")); i++)
      await new Promise((r) => setTimeout(r, 50));
  } finally {
    hooks.gateway_stop.handler({}, {});
    server.close();
  }
  assert.equal(posts.length, 1);
  const { headers, body } = posts[0];
  assert.equal(headers.authorization, "Bearer tok");
  assert.equal(body.agentId, "main");
  assert.equal(body.sessionKey, "hook:elfwhere:my-agent");
  assert.equal(body.sessionMode, "persistent");
  assert.equal(body.deliver, false);
  assert.ok(body.message.startsWith("WHAT THEY MEAN\n\n"));
  assert.ok(body.message.endsWith('\n\n<elfwhere-message event_id="$m1"><text>What is 2+3?</text></elfwhere-message>'));
  assert.match(body.message, /elfwhere_send/);
  const statuses = calls()
    .filter((c) => c.args[2] === "status")
    .map((c) => c.args.slice(3).join(" "));
  assert.deepEqual(statuses, ["working --room !dm", "done --room !dm"]);
});

test("listen: false leaves messages alone", () => {
  const { hooks } = load({ listen: false });
  assert.equal(hooks.gateway_start, undefined);
});
