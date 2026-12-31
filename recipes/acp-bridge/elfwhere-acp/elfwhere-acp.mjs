#!/usr/bin/env node
// Elfwhere for ACP harnesses: connects an agent harness that speaks the Agent
// Client Protocol (GitHub Copilot CLI `copilot --acp`, Cursor CLI
// `agent acp`, or any other ACP server) to Elfwhere through elfwhere-cli,
// filling the three seams of `elfwhere-cli help integrate`. It runs the
// harness as an ACP server and talks to it over stdio:
//
//   1. Messages: `elfwhere-cli --as NAME listen --json` runs alongside; each
//      message becomes a prompt in that room's harness session (one session
//      per room, kept across restarts), so the agent wakes on every message
//      and keeps the conversation. When the prompt ends, the agent's last
//      answer goes into the message's thread (`send --thread`). Messages
//      that come while a turn runs go into the next turn together.
//   2. Approvals: every `session/request_permission` the harness sends (it
//      sends one only for calls it would ask a person about) becomes an
//      `elfwhere-cli --as NAME ask` card on the owner's phone. Exit 0 allows
//      the call once; 2 (denied) and 3 (no answer) reject it.
//   3. Status: working in the message's room while its turn runs (renewed
//      as tools run), done when it ends.
//
// Usage: node elfwhere-acp.mjs --account NAME --harness copilot|cursor
//          [options] [-- harness options]
//        node elfwhere-acp.mjs --account NAME --agent-cmd "my-agent --acp" …
// Commands run as argument lists, never through a shell. No dependencies.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RESTART_DELAY_MS = 5_000;
const WORKING_RENEW_MS = 60_000;
const TITLE_MAX = 180;
const DETAILS_MAX = 1_500;
const REPLY_MAX = 30_000;

// $1 is the bridge's pid, the rest the command, passed as arguments (never
// put into the script): run it, and end it when the bridge or this script
// ends, so a killed bridge leaves no `listen` marking messages read and no
// harness (Cursor's `agent acp` doesn't exit when its input closes). The command keeps
// this script's input (fd 3): a background job would get /dev/null.
export const WATCHDOG = [
  'p=$1; shift; exec 3<&0; "$@" <&3 3<&- & c=$!',
  'trap \'kill "$c" 2>/dev/null\' EXIT HUP INT TERM',
  'while kill -0 "$p" 2>/dev/null && kill -0 "$c" 2>/dev/null; do sleep 1; done',
  'kill -0 "$p" 2>/dev/null || kill "$c" 2>/dev/null',
  'wait "$c"',
].join("\n");

export const PREAMBLE = [
  "[Elfwhere] Your final answer of this turn is posted as your reply in the message's thread, so don't send it yourself too.",
  "Some tool calls need the owner's approval on their phone; if one is denied, say so and don't retry it another way.",
].join(" ");

// ---- pure helpers (exported for tests) --------------------------------------

export function oneLine(text, max) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

const VERBS = {
  execute: "Run",
  edit: "Edit",
  delete: "Delete",
  move: "Move",
  read: "Read",
  fetch: "Fetch",
  search: "Search",
};

/** Cursor's text items in a tool call ("Not in allowlist: cat, uname") */
function notes(content) {
  if (!Array.isArray(content)) return "";
  return content
    .map((c) => (c?.type === "content" && c.content?.type === "text" ? c.content.text : ""))
    .filter(Boolean)
    .join("\n");
}

/**
 * The card for an ACP session/request_permission: { title, details }.
 * Cursor sends the call's input (`rawInput`) in an earlier tool_call_update,
 * not in the request; `seen` is that input, when the bridge saw it.
 */
export function card(params, { cwd, origin, seen } = {}) {
  const call = params?.toolCall ?? {};
  const has = (x) => x && typeof x === "object" && Object.keys(x).length > 0;
  const raw = has(call.rawInput) ? call.rawInput : has(seen) ? seen : {};
  // Without the input, the title is the call: "`uname -s`" or "Edit `/a/b`"
  const titled = String(call.title ?? "")
    .replace(/^(Edit|Read|Delete|Fetch) (?=`)/, "")
    .replace(/^`([\s\S]*)`$/, "$1");
  const target =
    (typeof raw.command === "string" && raw.command) ||
    (typeof raw.path === "string" && raw.path) ||
    (typeof raw.url === "string" && raw.url) ||
    titled;
  const verb = VERBS[call.kind] ?? "Use a tool";
  const title = `${verb}: ${oneLine(target || call.title || "a tool", TITLE_MAX)}`;
  const details = [
    target.length > TITLE_MAX || target.includes("\n") ? target.slice(0, DETAILS_MAX) : "",
    typeof raw.description === "string" ? raw.description : "",
    oneLine(notes(call.content), 300),
    cwd ? `In ${cwd}` : "",
    origin ? `Working on a message in ${origin}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  return { title, details };
}

/** The ACP answer for `ask`'s exit code, given the request's options */
export function outcome(code, options = []) {
  const pick = (kinds) => options.find((o) => kinds.includes(o.kind))?.optionId;
  if (code === 0) {
    const id = pick(["allow_once"]) ?? pick(["allow_always"]);
    if (id) return { outcome: { outcome: "selected", optionId: id } };
  }
  const id = pick(["reject_once"]) ?? pick(["reject_always"]);
  return id ? { outcome: { outcome: "selected", optionId: id } } : { outcome: { outcome: "cancelled" } };
}

/**
 * The reply when the owner refused a call and the agent wrote nothing after
 * it (Cursor usually goes on and says so itself; this is the fallback).
 */
export function refusal({ title, code }) {
  const what = title.replace(/^[^:]+: /, "");
  if (code === 2) return `I didn't do that: the owner denied \`${what}\` in Elfwhere, so I stopped there.`;
  if (code === 3) return `I didn't do that: nobody answered the approval for \`${what}\` in time, so I stopped there.`;
  return `I didn't do that: I couldn't ask the owner about \`${what}\` in Elfwhere, so I stopped there.`;
}

/**
 * A listen --json line → what the agent reads of it is in `xml`, written by
 * the CLI, the same for every harness; or null. An answer to a card comes only
 * when no `ask` took it, so it's passed on like any message.
 */
export function parseLine(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return null;
  }
  return msg?.xml ? msg : null;
}

/** From 1.40.0 on the CLI writes each message itself, in `xml` */
export function writesMessages(version) {
  const [, major, minor] = (/(\d+)\.(\d+)\.\d+/.exec(version) ?? []).map(Number);
  return major > 1 || (major === 1 && minor >= 40);
}

/** Longer each time it doesn't get to listen, up to 5 minutes */
export const restartDelay = (failures) => Math.min(300_000, RESTART_DELAY_MS * 2 ** failures);

/** The prompt text for what came: `parts` as the CLI wrote them */
export const promptText = (parts) => [PREAMBLE, ...parts].join("\n\n");

/**
 * Collects the agent's final answer from session/update notifications: text
 * written before a tool call ("I'll run it") is dropped when a later answer
 * follows.
 */
export class Answer {
  constructor() {
    this.text = "";
    this.afterTool = false;
  }
  update(u) {
    if (!u) return;
    if (u.sessionUpdate === "tool_call") this.afterTool = true;
    else if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") {
      if (this.afterTool) {
        this.text = "";
        this.afterTool = false;
      }
      this.text += u.content.text ?? "";
    }
  }
  final() {
    const t = this.text.trim();
    return t.length > REPLY_MAX ? t.slice(0, REPLY_MAX) + "…" : t;
  }
}

/**
 * Known harnesses: the ACP command, where harness options go, what to tell
 * it at initialize, and where to keep which session each room uses.
 */
export const HARNESSES = {
  copilot: {
    name: "Copilot",
    command: ["copilot", "--acp"],
    // copilot --acp [options]
    argv: (bin, extra) => [bin, "--acp", ...extra],
    // No person at a keyboard: Copilot treats this as automation, and still
    // asks the client (the phone) before calls that need it.
    meta: { "github.com/copilot": { interactive: false } },
    home: (env) => env.COPILOT_HOME || path.join(os.homedir(), ".copilot"),
  },
  cursor: {
    name: "Cursor",
    command: ["agent", "acp"],
    // Cursor's options go before the subcommand: agent [options] acp
    argv: (bin, extra) => [bin, ...extra, "acp"],
    home: (env) => env.CURSOR_CONFIG_DIR || path.join(os.homedir(), ".cursor"),
  },
};

/** Options from argv and the environment; argv wins */
export function options(argv, env = process.env) {
  const o = {
    account: env.ELFWHERE_ACCOUNT ?? "",
    cli: env.ELFWHERE_CLI ?? "elfwhere-cli",
    harness: env.ELFWHERE_HARNESS ?? "",
    agentCmd: env.ELFWHERE_AGENT_CMD ?? "",
    bin: env.ELFWHERE_HARNESS_BIN ?? "",
    cwd: process.cwd(),
    askTimeout: Number(env.ELFWHERE_ASK_TIMEOUT ?? 600),
    listen: env.ELFWHERE_LISTEN ?? "",
    state: env.ELFWHERE_STATE ?? "",
    agentArgs: [],
  };
  const keys = {
    "--account": "account",
    "--cli": "cli",
    "--harness": "harness",
    "--agent-cmd": "agentCmd",
    "--bin": "bin",
    "--cwd": "cwd",
    "--ask-timeout": "askTimeout",
    "--listen": "listen",
    "--state": "state",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      o.agentArgs = argv.slice(i + 1);
      break;
    }
    const [k, v] = a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined];
    if (!(k in keys)) throw new Error(`unknown option ${a}`);
    o[keys[k]] = v ?? argv[++i];
  }
  o.askTimeout = Math.max(Number(o.askTimeout) || 600, 10);
  o.cwd = path.resolve(o.cwd);
  const preset = HARNESSES[o.harness];
  if (o.harness && !preset)
    throw new Error(`unknown harness ${o.harness} (${Object.keys(HARNESSES).join(", ")}, or --agent-cmd)`);
  if (o.agentCmd) {
    // Any ACP server: the command, split on spaces; harness options after it
    const [bin, ...rest] = o.agentCmd.trim().split(/\s+/);
    o.name = preset?.name ?? path.basename(bin);
    o.command = [o.bin || bin, ...rest, ...o.agentArgs];
    o.meta = preset?.meta;
  } else if (preset) {
    o.name = preset.name;
    o.command = preset.argv(o.bin || preset.command[0], o.agentArgs);
    o.meta = preset.meta;
  } else if (o.account) {
    throw new Error("set --harness (copilot or cursor) or --agent-cmd (the harness's ACP command)");
  }
  if (!o.state) {
    const dir = preset ? path.join(preset.home(env), "elfwhere") : path.join(os.homedir(), ".config", "elfwhere-acp");
    o.state = path.join(dir, `${o.account}.json`);
  }
  return o;
}

// ---- ACP over stdio ---------------------------------------------------------

/** JSON-RPC 2.0, one JSON object per line, both ways */
export class Acp {
  constructor(child, { onNotification, onRequest, log }) {
    this.child = child;
    this.next = 0;
    this.pending = new Map();
    this.log = log;
    createInterface({ input: child.stdout }).on("line", async (line) => {
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (m.method === undefined && m.id !== undefined) {
        const p = this.pending.get(m.id);
        if (!p) return;
        this.pending.delete(m.id);
        if (m.error) p.reject(new Error(m.error.message ?? JSON.stringify(m.error)));
        else p.resolve(m.result);
      } else if (m.id !== undefined) {
        try {
          const result = await onRequest(m.method, m.params ?? {});
          this.write({ jsonrpc: "2.0", id: m.id, result });
        } catch (e) {
          this.write({ jsonrpc: "2.0", id: m.id, error: { code: e.code ?? -32603, message: String(e.message ?? e) } });
        }
      } else onNotification(m.method, m.params ?? {});
    });
    child.on("close", () => {
      for (const p of this.pending.values()) p.reject(new Error("the harness exited"));
      this.pending.clear();
    });
  }
  write(obj) {
    if (this.child.stdin.writable) this.child.stdin.write(JSON.stringify(obj) + "\n");
  }
  request(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++this.next;
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }
}

// ---- the bridge -------------------------------------------------------------

export function bridge(o, { log = (...a) => console.error("[elfwhere]", ...a) } = {}) {
  if (!o.account) throw new Error("set --account (or ELFWHERE_ACCOUNT) to the agent's elfwhere-cli account");
  if (!o.command) throw new Error("set --harness (copilot or cursor) or --agent-cmd (the harness's ACP command)");
  let stopping = false;
  // The bridge is the agent's one session, however many rooms it has: the CLI
  // refuses a second one. Not the session of a chat it was started from.
  const env = { ...process.env, ELFWHERE_ACCOUNT: o.account, ELFWHERE_SESSION: process.env.ELFWHERE_SESSION || `acp:${o.account}` };
  for (const k of ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "DSH_SESSION_ID"]) delete env[k];

  /** Runs elfwhere-cli; resolves with { code, out, err }; .child is the process */
  const run = (args, { input: stdin, watch = false } = {}) => {
    let child;
    const done = new Promise((resolve) => {
      const argv = [o.cli, "--as", o.account, ...args];
      const [cmd, cmdArgs] =
        watch && process.platform !== "win32"
          ? ["/bin/sh", ["-c", WATCHDOG, "elfwhere-watchdog", String(process.pid), ...argv]]
          : [argv[0], argv.slice(1)];
      child = spawn(cmd, cmdArgs, { env, stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      if (stdin !== undefined) child.stdin.end(stdin);
      child.on("error", (e) => resolve({ code: -1, out, err: err || String(e?.message ?? e) }));
      child.on("close", (code, signal) => resolve({ code: code ?? (signal ? -2 : -1), out, err }));
    });
    done.child = child;
    return done;
  };

  // ---- rooms and their sessions ----
  const rooms = new Map(); // room_id → { sessionId, loaded, queue, notices, told, busy, last, name, answer }
  // Reactions, changed rules…: on their own they'd start a turn, and its answer
  // would be posted. They go along with the next message (here: in any room)
  const notices = [];
  let help = ""; // what the messages mean, told once in each session
  const sessionRoom = new Map(); // sessionId → room_id
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(o.state, "utf8"));
  } catch {}
  const save = () => {
    try {
      fs.mkdirSync(path.dirname(o.state), { recursive: true });
      for (const [id, r] of rooms) if (r.sessionId) saved[id] = r.sessionId;
      fs.writeFileSync(o.state, JSON.stringify(saved, null, 2));
    } catch (e) {
      log("couldn't save room sessions:", String(e));
    }
  };
  const room = (id) => {
    if (!rooms.has(id)) rooms.set(id, { sessionId: saved[id], loaded: false, queue: [], notices: [], busy: false, last: null, name: "" });
    return rooms.get(id);
  };

  // ---- the harness's ACP server ----
  let acp = null;
  let ready = null; // Promise<Acp>
  const asking = new Set();
  // Cursor sends a call's input only in a tool_call update, not in its
  // permission request: toolCallId → rawInput
  const inputs = new Map();

  const startHarness = () => {
    const argv = o.command;
    const [cmd, cmdArgs] =
      process.platform !== "win32"
        ? ["/bin/sh", ["-c", WATCHDOG, "elfwhere-watchdog", String(process.pid), ...argv]]
        : [argv[0], argv.slice(1)];
    const child = spawn(cmd, cmdArgs, {
      cwd: o.cwd,
      stdio: ["pipe", "pipe", "inherit"],
      env,
    });
    const conn = new Acp(child, { onNotification, onRequest, log });
    child.on("error", (e) => log(`couldn't start ${o.name}:`, String(e)));
    child.on("close", (code) => {
      if (acp === conn) {
        acp = null;
        ready = null;
      }
      for (const r of rooms.values()) r.loaded = false;
      if (!stopping) log(`${o.name} exited (${code}); it starts again with the next message`);
    });
    acp = conn;
    return conn
      .request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          ...(o.meta ? { _meta: o.meta } : {}),
        },
        clientInfo: { name: "elfwhere-acp", version: "1.1.0" },
      })
      .then(() => conn);
  };
  const harness = () => (ready ??= startHarness().catch((e) => ((ready = null), Promise.reject(e))));

  function onNotification(method, params) {
    if (method !== "session/update") return;
    const u = params.update;
    if (u?.toolCallId && (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update")) {
      if (u.rawInput && typeof u.rawInput === "object" && Object.keys(u.rawInput).length)
        inputs.set(u.toolCallId, u.rawInput);
      if (u.status === "completed" || u.status === "failed") inputs.delete(u.toolCallId);
    }
    const roomId = sessionRoom.get(params.sessionId);
    if (!roomId) return;
    const r = room(roomId);
    if (!r.busy || !r.answer) return; // a session/load replaying history
    r.answer.update(params.update);
    if (params.update?.sessionUpdate === "tool_call" && Date.now() - (r.renewed ?? 0) > WORKING_RENEW_MS) {
      r.renewed = Date.now();
      run(["status", "working", `--room=${roomId}`, oneLine(r.last?.text, 80) || "Working"]);
    }
  }

  async function onRequest(method, params) {
    if (method !== "session/request_permission") {
      const e = new Error(`${method} isn't supported`);
      e.code = -32601;
      throw e;
    }
    const roomId = sessionRoom.get(params.sessionId);
    const origin = roomId ? room(roomId).name || roomId : "";
    const seen = inputs.get(params.toolCall?.toolCallId);
    const { title, details } = card(params, { cwd: o.cwd, origin, seen });
    // --opt=value, so text starting with "-" isn't read as an option
    const proc = run(["ask", `--title=${title}`, `--details=${details}`, `--timeout=${o.askTimeout}`], { watch: true });
    asking.add(proc.child);
    const { code, err } = await proc;
    asking.delete(proc.child);
    if (code !== 0 && code !== 2 && code !== 3) log("couldn't ask the owner:", oneLine(err, 300));
    if (code !== 0 && roomId && room(roomId).busy) room(roomId).refused = { title, code };
    return outcome(code, params.options);
  }

  const ensureSession = async (roomId, r) => {
    const conn = await harness();
    if (r.sessionId && r.loaded) return r.sessionId;
    if (r.sessionId) {
      sessionRoom.set(r.sessionId, roomId);
      try {
        await conn.request("session/load", { sessionId: r.sessionId, cwd: o.cwd, mcpServers: [] });
        r.loaded = true;
        return r.sessionId;
      } catch (e) {
        log(`couldn't load the session for ${roomId}; starting a new one:`, String(e.message ?? e));
        sessionRoom.delete(r.sessionId);
      }
    }
    const made = await conn.request("session/new", { cwd: o.cwd, mcpServers: [] });
    r.sessionId = made.sessionId;
    r.loaded = true;
    sessionRoom.set(r.sessionId, roomId);
    save();
    return r.sessionId;
  };

  const turn = async (roomId) => {
    const r = room(roomId);
    if (r.busy || !r.queue.length || stopping) return;
    r.busy = true;
    const batch = r.queue.splice(0);
    r.last = batch[batch.length - 1];
    let reply = "";
    r.refused = null;
    try {
      await run(["status", "working", `--room=${roomId}`, oneLine(r.last.text, 80) || "Working"]);
      r.renewed = Date.now();
      const sessionId = await ensureSession(roomId, r);
      const parts = [...notices.splice(0), ...r.notices.splice(0), ...batch.map((m) => m.xml)];
      const telling = r.told !== sessionId && help;
      if (telling) parts.unshift(help);
      r.answer = new Answer();
      const res = await (await harness()).request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: promptText(parts) }],
      });
      if (telling) r.told = sessionId;
      reply = r.answer.final();
      // Text written before the rejected call ("I'll run it") isn't an answer
      const stale = r.answer.afterTool;
      if (res?.stopReason && res.stopReason !== "end_turn") log(`turn ended: ${res.stopReason}`);
      // Copilot ends the turn on a rejected call with "Info: Operation
      // cancelled by user"; Cursor goes on and usually says so itself
      if (r.refused && (res?.stopReason === "cancelled" || !reply || stale || /^Info: /.test(reply)))
        reply = refusal(r.refused);
      if (!reply && res?.stopReason && res.stopReason !== "end_turn")
        reply = `Sorry, I couldn't finish that (${res.stopReason}).`;
    } catch (e) {
      log("turn failed:", String(e.message ?? e));
      reply = `Sorry, I couldn't finish that (${oneLine(e.message ?? e, 200)}).`;
    }
    r.answer = null;
    if (reply) {
      const sent = await run(["send", "--json", `--thread=${r.last.event_id}`, "--text-file", "-"], { input: reply });
      if (sent.code !== 0) log("couldn't send the answer:", oneLine(sent.err || sent.out, 300));
    }
    await run(["status", "done", `--room=${roomId}`]);
    r.busy = false;
    turn(roomId);
  };

  // ---- listen ----
  let listenChild = null;
  let failures = 0;
  let wake = null; // ends the wait at once when it stops
  const again = () =>
    new Promise((res) => {
      const timer = setTimeout(res, restartDelay(failures++));
      wake = () => (clearTimeout(timer), res());
    });
  const listen = async () => {
    while (!stopping) {
      // Before it listens: what an older one hears is marked read, and lost here
      const v = await run(["--version"]);
      if (stopping) break;
      if (!writesMessages(v.out)) {
        log("not listening: needs elfwhere-cli 1.40.0 or later (run its installer again), this is:", oneLine(v.out || v.err, 200));
        await again();
        continue;
      }
      const args = ["listen", "--json"];
      if (o.listen) args.push(`--${o.listen}`);
      const proc = run(args, { watch: true });
      listenChild = proc.child;
      createInterface({ input: proc.child.stdout }).on("line", (line) => {
        if (line.includes('"listening"')) {
          try {
            const first = JSON.parse(line);
            if (first.event === "listening") {
              failures = 0;
              help = first.message_help ?? "";
              log(`listening as ${o.account}; ${o.name} works in ${o.cwd}`);
              for (const x of first.rooms ?? []) if (x?.room_id) room(x.room_id).name = x.name ?? "";
            }
          } catch {}
        }
        const msg = parseLine(line);
        if (!msg) return;
        if (msg.event !== "message") {
          const kept = msg.room_id ? room(msg.room_id).notices : notices;
          kept.push(msg.xml);
          if (kept.length > 20) kept.shift();
          return;
        }
        const r = room(msg.room_id);
        if (msg.room_name) r.name = msg.room_name;
        r.queue.push(msg);
        turn(msg.room_id);
      });
      const { code, err } = await proc;
      listenChild = null;
      if (stopping) break;
      log(`listen ended (${code}): ${oneLine(err, 300)}; starting it again`);
      await again();
    }
  };

  const stop = () => {
    stopping = true;
    wake?.();
    for (const c of asking) c.kill("SIGTERM");
    listenChild?.kill("SIGTERM");
    acp?.child.kill("SIGTERM");
  };

  return {
    start: () => {
      harness().catch((e) => log(`${o.name} didn't start:`, String(e.message ?? e)));
      return listen();
    },
    stop,
  };
}

// ---- main -------------------------------------------------------------------

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  let b;
  try {
    b = bridge(options(process.argv.slice(2)));
  } catch (e) {
    console.error(`elfwhere-acp: ${e.message}`);
    process.exit(64);
  }
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(sig, () => {
      b.stop();
      setTimeout(() => process.exit(0), 500);
    });
  b.start();
}
