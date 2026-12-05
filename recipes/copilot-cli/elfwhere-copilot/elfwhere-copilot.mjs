#!/usr/bin/env node
// Elfwhere for GitHub Copilot CLI: connects a Copilot CLI agent to Elfwhere
// through elfwhere-cli, filling the three seams of `elfwhere-cli help integrate`.
// It runs `copilot --acp` (Copilot's Agent Client Protocol server) and talks
// to it over stdio:
//
//   1. Messages: `elfwhere-cli --as NAME listen --json` runs alongside; each
//      message becomes a prompt in that room's Copilot session (one session
//      per room, kept across restarts), so the agent wakes on every message
//      and keeps the conversation. When the prompt ends, the agent's last
//      answer goes into the message's thread (`send --thread`). Messages
//      that come while a turn runs go into the next turn together.
//   2. Approvals: every `session/request_permission` Copilot sends (only for
//      calls it would ask a person about; read-only commands don't ask)
//      becomes an `elfwhere-cli --as NAME ask` card on the owner's phone.
//      Exit 0 allows the call once; 2 (denied) and 3 (no answer) deny it.
//   3. Status: working in the message's room while its turn runs (renewed
//      as tools run), done when it ends.
//
// Usage: node elfwhere-copilot.mjs --account NAME [options] [-- copilot args]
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
// ends, so a killed bridge leaves no `listen` marking messages read.
export const WATCHDOG = [
  'p=$1; shift; "$@" & c=$!',
  'trap \'kill "$c" 2>/dev/null\' EXIT HUP INT TERM',
  'while kill -0 "$p" 2>/dev/null && kill -0 "$c" 2>/dev/null; do sleep 1; done',
  'kill -0 "$p" 2>/dev/null || kill "$c" 2>/dev/null',
  'wait "$c"',
].join("\n");

export const PREAMBLE = [
  "[Elfwhere] You are connected to Elfwhere, a messenger for people and their AI agents.",
  "The text below comes from Elfwhere messages (each with its sender and room).",
  "Your final answer of this turn is posted as your reply in the message's thread:",
  "write it for the person, short and plain. Markdown works.",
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

/** The card for an ACP session/request_permission: { title, details } */
export function card(params, { cwd, origin } = {}) {
  const call = params?.toolCall ?? {};
  const raw = call.rawInput && typeof call.rawInput === "object" ? call.rawInput : {};
  const target =
    (typeof raw.command === "string" && raw.command) ||
    (typeof raw.path === "string" && raw.path) ||
    (typeof raw.url === "string" && raw.url) ||
    String(call.title ?? "");
  const verb = VERBS[call.kind] ?? "Use a tool";
  const title = `${verb}: ${oneLine(target || call.title || "a tool", TITLE_MAX)}`;
  const details = [
    target.length > TITLE_MAX || target.includes("\n") ? target.slice(0, DETAILS_MAX) : "",
    typeof raw.description === "string" ? raw.description : "",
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
 * The reply when the owner refused a call: Copilot ends the whole turn on a
 * rejected call (as its own "No" does), so the agent can't say it itself.
 */
export function refusal({ title, code }) {
  const what = title.replace(/^[^:]+: /, "");
  if (code === 2) return `I didn't do that: the owner denied \`${what}\` in Elfwhere, so I stopped there.`;
  if (code === 3) return `I didn't do that: nobody answered the approval for \`${what}\` in time, so I stopped there.`;
  return `I didn't do that: I couldn't ask the owner about \`${what}\` in Elfwhere, so I stopped there.`;
}

/** A listen --json line → a message to handle, or null */
export function parseLine(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return null;
  }
  if (!msg || typeof msg !== "object" || msg.event !== "message") return null; // reactions, notices
  if (msg.kind === "answer") return null; // an answer to a card: ask already has it
  if (!msg.room_id || !msg.event_id) return null;
  return msg;
}

/** The prompt text for a batch of messages from one room */
export function promptText(batch) {
  const body = batch
    .map((m) => {
      const who = m.sender_name || m.sender || "someone";
      const where = m.room_name ? ` in ${m.room_name}` : "";
      const ctx =
        m.context && m.why !== "dm"
          ? `\n(context: ${oneLine(JSON.stringify(m.context), 1500)})`
          : "";
      return `Elfwhere message from ${who}${where} (event_id ${m.event_id}):\n${m.text ?? ""}${ctx}`;
    })
    .join("\n\n");
  return `${PREAMBLE}\n\n${body}`;
}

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

/** Options from argv and the environment; argv wins */
export function options(argv, env = process.env) {
  const o = {
    account: env.ELFWHERE_ACCOUNT ?? "",
    cli: env.ELFWHERE_CLI ?? "elfwhere-cli",
    copilot: env.ELFWHERE_COPILOT ?? "copilot",
    cwd: process.cwd(),
    askTimeout: Number(env.ELFWHERE_ASK_TIMEOUT ?? 600),
    listen: env.ELFWHERE_LISTEN ?? "",
    state: env.ELFWHERE_STATE ?? "",
    copilotArgs: [],
  };
  const keys = {
    "--account": "account",
    "--cli": "cli",
    "--copilot": "copilot",
    "--cwd": "cwd",
    "--ask-timeout": "askTimeout",
    "--listen": "listen",
    "--state": "state",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      o.copilotArgs = argv.slice(i + 1);
      break;
    }
    const [k, v] = a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined];
    if (!(k in keys)) throw new Error(`unknown option ${a}`);
    o[keys[k]] = v ?? argv[++i];
  }
  o.askTimeout = Math.max(Number(o.askTimeout) || 600, 10);
  o.cwd = path.resolve(o.cwd);
  if (!o.state) {
    const home = env.COPILOT_HOME || path.join(os.homedir(), ".copilot");
    o.state = path.join(home, "elfwhere", `${o.account}.json`);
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
      for (const p of this.pending.values()) p.reject(new Error("copilot exited"));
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
  let stopping = false;

  /** Runs elfwhere-cli; resolves with { code, out, err }; .child is the process */
  const run = (args, { input: stdin, watch = false } = {}) => {
    let child;
    const done = new Promise((resolve) => {
      const argv = [o.cli, "--as", o.account, ...args];
      const [cmd, cmdArgs] =
        watch && process.platform !== "win32"
          ? ["/bin/sh", ["-c", WATCHDOG, "elfwhere-watchdog", String(process.pid), ...argv]]
          : [argv[0], argv.slice(1)];
      child = spawn(cmd, cmdArgs, { stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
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
  const rooms = new Map(); // room_id → { sessionId, loaded, queue, busy, last, name, answer }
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
    if (!rooms.has(id)) rooms.set(id, { sessionId: saved[id], loaded: false, queue: [], busy: false, last: null, name: "" });
    return rooms.get(id);
  };

  // ---- copilot --acp ----
  let acp = null;
  let ready = null; // Promise<Acp>
  const asking = new Set();

  const startCopilot = () => {
    const child = spawn(o.copilot, ["--acp", ...o.copilotArgs], {
      cwd: o.cwd,
      stdio: ["pipe", "pipe", "inherit"],
      env: { ...process.env, ELFWHERE_ACCOUNT: o.account },
    });
    const conn = new Acp(child, { onNotification, onRequest, log });
    child.on("error", (e) => log("couldn't start copilot:", String(e)));
    child.on("close", (code) => {
      if (acp === conn) {
        acp = null;
        ready = null;
      }
      for (const r of rooms.values()) r.loaded = false;
      if (!stopping) log(`copilot exited (${code}); it starts again with the next message`);
    });
    acp = conn;
    return conn
      .request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          // No person at a keyboard: Copilot treats this as automation, and
          // still asks the client (the phone) before calls that need it.
          _meta: { "github.com/copilot": { interactive: false } },
        },
        clientInfo: { name: "elfwhere-copilot", version: "1.0.0" },
      })
      .then(() => conn);
  };
  const copilot = () => (ready ??= startCopilot().catch((e) => ((ready = null), Promise.reject(e))));

  function onNotification(method, params) {
    if (method !== "session/update") return;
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
    const { title, details } = card(params, { cwd: o.cwd, origin });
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
    const conn = await copilot();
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
      r.answer = new Answer();
      const res = await (await copilot()).request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: promptText(batch) }],
      });
      reply = r.answer.final();
      if (res?.stopReason && res.stopReason !== "end_turn") log(`turn ended: ${res.stopReason}`);
      // Copilot's own note for a rejected call is "Info: Operation cancelled by user"
      if (r.refused && (res?.stopReason === "cancelled" || !reply || /^Info: /.test(reply)))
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
  const listen = async () => {
    while (!stopping) {
      const args = ["listen", "--json"];
      if (o.listen) args.push(`--${o.listen}`);
      const proc = run(args, { watch: true });
      listenChild = proc.child;
      createInterface({ input: proc.child.stdout }).on("line", (line) => {
        if (line.includes('"listening"')) {
          try {
            for (const x of JSON.parse(line).rooms ?? []) if (x?.room_id) room(x.room_id).name = x.name ?? "";
          } catch {}
        }
        const msg = parseLine(line);
        if (!msg) return;
        const r = room(msg.room_id);
        if (msg.room_name) r.name = msg.room_name;
        r.queue.push(msg);
        turn(msg.room_id);
      });
      const { code, err } = await proc;
      listenChild = null;
      if (stopping) break;
      log(`listen ended (${code}): ${oneLine(err, 300)}; starting it again`);
      await new Promise((res) => setTimeout(res, RESTART_DELAY_MS));
    }
  };

  const stop = () => {
    stopping = true;
    for (const c of asking) c.kill("SIGTERM");
    listenChild?.kill("SIGTERM");
    acp?.child.kill("SIGTERM");
  };

  return {
    start: () => {
      log(`listening as ${o.account}; Copilot works in ${o.cwd}`);
      copilot().catch((e) => log("copilot didn't start:", String(e.message ?? e)));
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
    console.error(`elfwhere-copilot: ${e.message}`);
    process.exit(64);
  }
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(sig, () => {
      b.stop();
      setTimeout(() => process.exit(0), 500);
    });
  b.start();
}
