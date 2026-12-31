// Elfwhere for OpenCode: connects an OpenCode agent to Elfwhere through
// elfwhere-cli, filling the three seams of `elfwhere-cli help integrate`:
//
//   1. Messages: `elfwhere-cli --as NAME listen --json` runs inside the
//      OpenCode server; each message becomes a prompt in that room's OpenCode
//      session (one session per room, kept across restarts), so the agent
//      wakes on every message and keeps the conversation. When the session
//      goes idle, the agent's last answer goes into the message's thread
//      (`send --thread`). Messages that come while a turn runs go into the
//      next turn together.
//   2. Approvals: every `permission.asked` event (whatever the `permission`
//      config sets to "ask": bash, edit, ...) becomes an
//      `elfwhere-cli --as NAME ask` card on the owner's phone. Exit 0 allows
//      the call once; 2 (denied) and 3 (no answer) reject it with a reason
//      the agent sees. If the call is answered elsewhere first (the TUI),
//      the card stops waiting.
//   3. Status: working in the message's room while its turn runs, done when
//      the session is idle again.
//
// Commands run as argument lists, never through a shell. No dependencies.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const RESTART_DELAY_MS = 5_000;
const TITLE_MAX = 180;
const DETAILS_MAX = 1_500;
const REPLY_MAX = 30_000;

// $1 is OpenCode's pid, the rest the command, passed as arguments (never
// put into the script): run it, and end it when OpenCode or this script ends.
export const WATCHDOG = [
  'p=$1; shift; "$@" & c=$!',
  'trap \'kill "$c" 2>/dev/null\' EXIT HUP INT TERM',
  'while kill -0 "$p" 2>/dev/null && kill -0 "$c" 2>/dev/null; do sleep 1; done',
  'kill -0 "$p" 2>/dev/null || kill "$c" 2>/dev/null',
  'wait "$c"',
].join("\n");

const SYSTEM = [
  "Your final answer of this turn is posted as your reply in the message's thread, so don't send it yourself too.",
  "Some tool calls need the owner's approval on their phone; if one is denied, say so and don't retry it another way.",
].join(" ");

// ---- pure helpers (exported for tests) --------------------------------------

export function oneLine(text, max) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

/** The card for a permission request: { title, details } */
export function card(request, { directory, origin } = {}) {
  const meta = request.metadata ?? {};
  const command = typeof meta.command === "string" ? meta.command : "";
  const target =
    command ||
    (typeof meta.filepath === "string" && meta.filepath) ||
    (Array.isArray(request.patterns) ? request.patterns.join(" ") : "");
  const title = `${request.permission}: ${oneLine(target, TITLE_MAX)}`;
  const details = [
    target.length > TITLE_MAX || target.includes("\n") ? target.slice(0, DETAILS_MAX) : "",
    typeof meta.description === "string" ? meta.description : "",
    directory ? `In ${directory}` : "",
    origin ? `Working on a message in ${origin}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  return { title, details };
}

/** What OpenCode is told after `ask` ends: { reply, message? } */
export function decision(code, err = "") {
  if (code === 0) return { reply: "once" };
  if (code === 2) return { reply: "reject", message: "The owner denied this in Elfwhere." };
  if (code === 3) return { reply: "reject", message: "The owner didn't answer in Elfwhere in time." };
  return { reply: "reject", message: `Couldn't ask the owner in Elfwhere: ${oneLine(err, 300)}` };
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

/** The text of the last assistant message after the last user message */
export function lastAnswer(messages) {
  let answer = "";
  let error = "";
  for (const m of messages ?? []) {
    const info = m.info ?? {};
    if (info.role === "user") {
      answer = "";
      error = "";
      continue;
    }
    if (info.role !== "assistant") continue;
    const text = (m.parts ?? [])
      .filter((p) => p.type === "text" && !p.synthetic && !p.ignored)
      .map((p) => p.text)
      .join("\n")
      .trim();
    if (text) answer = text;
    if (info.error) error = info.error.data?.message || info.error.name || "error";
  }
  if (answer) return answer.length > REPLY_MAX ? answer.slice(0, REPLY_MAX) + "…" : answer;
  return error ? `Sorry, I couldn't finish that (${oneLine(error, 200)}).` : "";
}

// ---- the plugin -------------------------------------------------------------

// One listen per account per process, however many projects the server loads
const listeners = (globalThis.__elfwhereListeners ??= new Map());

async function server(input, options = {}) {
  const { client, directory } = input;
  const opt = (key, env, dflt) => options[key] ?? process.env[env] ?? dflt;
  const account = String(opt("account", "ELFWHERE_ACCOUNT", ""));
  const log = (level, message, extra) =>
    client.app
      ?.log?.({ body: { service: "elfwhere", level, message, extra } })
      ?.catch?.(() => {});
  if (!account) {
    log("warn", "set the plugin's account option (or ELFWHERE_ACCOUNT) to the agent's elfwhere-cli account; doing nothing until then");
    return {};
  }
  const cli = String(opt("cli", "ELFWHERE_CLI", "elfwhere-cli"));
  const askTimeout = Math.max(Number(opt("askTimeoutSeconds", "ELFWHERE_ASK_TIMEOUT", 600)), 10);
  const listenMode = String(opt("listen", "ELFWHERE_LISTEN", "")); // timeline (default), mentions, all
  const messages = String(opt("messages", "ELFWHERE_MESSAGES", "true")) !== "false";
  const agent = opt("agent", "ELFWHERE_AGENT", undefined);
  const dataDir = path.join(
    process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"),
    "opencode",
    "elfwhere"
  );
  const roomsFile = path.join(dataDir, `${account}.json`);

  /**
   * Runs elfwhere-cli; resolves with { code, out, err }; .child is the process.
   * watch: for long-running commands (listen, ask). OpenCode doesn't run a
   * plugin's dispose when it's killed, so these run under a small watchdog
   * that ends them once this OpenCode process is gone, instead of leaving a
   * listen that marks messages read with nobody handling them.
   */
  // The server is the agent's one session, however many rooms it has: the CLI
  // refuses a second one. Not the session of a chat it was started from.
  const env = { ...process.env, ELFWHERE_SESSION: process.env.ELFWHERE_SESSION || `opencode:${account}` };
  for (const k of ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "DSH_SESSION_ID"]) delete env[k];
  const run = (args, { input: stdin, watch = false } = {}) => {
    let child;
    const done = new Promise((resolve) => {
      const argv = [cli, "--as", account, ...args];
      const [cmd, cmdArgs] =
        watch && process.platform !== "win32"
          ? ["/bin/sh", ["-c", WATCHDOG, "elfwhere-watchdog", String(process.pid), ...argv]]
          : [argv[0], argv.slice(1)];
      child = spawn(cmd, cmdArgs, {
        env,
        stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });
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

  // HTTP calls to this OpenCode server through the plugin's own client
  const http = client._client ?? client.client;
  const reply = async (request, d) => {
    // The newer route takes a message: the agent sees why and goes on
    if (!http?.post) return replyOld(request, d);
    const res = await http
      .post({
        url: "/permission/{requestID}/reply",
        path: { requestID: request.id },
        query: { directory },
        body: d.message ? { reply: d.reply, message: d.message } : { reply: d.reply },
        headers: { "Content-Type": "application/json" },
      })
      .catch((e) => ({ error: e }));
    if (!res.error && res.response?.ok !== false) return;
    return replyOld(request, d);
  };
  // The older route: no message, so a rejection ends the agent's turn
  const replyOld = async (request, d) => {
    await client
      .postSessionIdPermissionsPermissionId({
        path: { id: request.sessionID, permissionID: request.id },
        query: { directory },
        body: { response: d.reply },
      })
      .catch((e) => log("error", "couldn't answer the permission", { error: String(e) }));
  };

  // ---- 1. Messages -------------------------------------------------------
  const rooms = new Map(); // room_id → { sessionID, queue, notices, busy, last, name }
  // Reactions, changed rules…: on their own they'd start a turn, and its answer
  // would be posted. They go along with the next message (here: in any room)
  const notices = [];
  let help = ""; // what the messages mean
  const sessionRoom = new Map(); // sessionID → room_id
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(roomsFile, "utf8"));
  } catch {}
  const save = () => {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const out = {};
      for (const [id, r] of rooms) if (r.sessionID) out[id] = r.sessionID;
      fs.writeFileSync(roomsFile, JSON.stringify({ ...saved, ...out }, null, 2));
    } catch (e) {
      log("warn", "couldn't save room sessions", { error: String(e) });
    }
  };
  const room = (id) => {
    if (!rooms.has(id)) {
      rooms.set(id, { sessionID: saved[id], queue: [], notices: [], busy: false, last: null, name: "" });
      if (saved[id]) sessionRoom.set(saved[id], id);
    }
    return rooms.get(id);
  };

  const ensureSession = async (roomID, r) => {
    if (r.sessionID) {
      const got = await client.session.get({ path: { id: r.sessionID }, query: { directory } }).catch(() => null);
      if (got?.data?.id) return r.sessionID;
    }
    const made = await client.session.create({
      body: { title: `Elfwhere: ${r.name || roomID}` },
      query: { directory },
    });
    if (!made?.data?.id) throw new Error(`couldn't create a session: ${JSON.stringify(made?.error ?? {})}`);
    if (r.sessionID) sessionRoom.delete(r.sessionID);
    r.sessionID = made.data.id;
    sessionRoom.set(r.sessionID, roomID);
    save();
    return r.sessionID;
  };

  const startTurn = async (roomID) => {
    const r = room(roomID);
    if (r.busy || !r.queue.length) return;
    r.busy = true;
    const batch = r.queue.splice(0);
    r.last = batch[batch.length - 1];
    try {
      const sessionID = await ensureSession(roomID, r);
      await run(["status", "working", `--room=${roomID}`, oneLine(r.last.text, 80) || "Working"]);
      const text = [...notices.splice(0), ...r.notices.splice(0), ...batch.map((m) => m.xml)].join("\n\n");
      const res = await client.session.promptAsync({
        path: { id: sessionID },
        query: { directory },
        body: { parts: [{ type: "text", text }], system: [help, SYSTEM].filter(Boolean).join("\n\n"), ...(agent ? { agent } : {}) },
      });
      if (res?.error) throw new Error(JSON.stringify(res.error));
    } catch (e) {
      log("error", "couldn't start a turn", { error: String(e) });
      r.busy = false;
      await run(["status", "idle", `--room=${roomID}`]);
      startTurn(roomID); // what came meanwhile
    }
  };

  const finishTurn = async (sessionID) => {
    const roomID = sessionRoom.get(sessionID);
    if (!roomID) return; // not an Elfwhere session
    const r = room(roomID);
    // session.idle and session.status both say so; handle it once
    if (!r.busy || r.finishing) return;
    r.finishing = true;
    const res = await client.session.messages({ path: { id: sessionID }, query: { directory } }).catch(() => null);
    const answer = lastAnswer(res?.data);
    if (answer && r.last) {
      const sent = await run(["send", "--json", `--thread=${r.last.event_id}`, "--text-file", "-"], { input: answer });
      if (sent.code !== 0) log("error", "couldn't send the answer", { error: oneLine(sent.err || sent.out, 300) });
    }
    await run(["status", "done", `--room=${roomID}`]);
    r.busy = false;
    r.finishing = false;
    startTurn(roomID);
  };

  let stopping = false;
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
        log("error", "not listening: needs elfwhere-cli 1.40.0 or later (run its installer again)", { version: oneLine(v.out || v.err, 200) });
        await again();
        continue;
      }
      const args = ["listen", "--json"];
      if (listenMode) args.push(`--${listenMode}`);
      const proc = run(args, { watch: true });
      listenChild = proc.child;
      createInterface({ input: proc.child.stdout }).on("line", (line) => {
        if (line.includes('"listening"')) {
          try {
            const first = JSON.parse(line);
            if (first.event === "listening") {
              failures = 0;
              help = first.message_help ?? "";
              log("info", `listening as ${account} for ${directory}`);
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
        startTurn(msg.room_id);
      });
      const { code, err } = await proc;
      listenChild = null;
      if (stopping) break;
      log("warn", "listen ended; starting it again", { code, error: oneLine(err, 300) });
      await again();
    }
  };

  const key = account;
  let owner = false;
  if (messages && !listeners.has(key)) {
    listeners.set(key, directory);
    owner = true;
    listen();
  }

  // ---- 2. Approvals ------------------------------------------------------
  const asking = new Map(); // permission id → ask child

  const onAsked = async (request) => {
    if (!request?.id || asking.has(request.id)) return;
    const roomID = sessionRoom.get(request.sessionID);
    const origin = roomID ? room(roomID).name || roomID : "";
    const { title, details } = card(request, { directory, origin });
    // --opt=value, so text starting with "-" isn't read as an option
    const proc = run(["ask", `--title=${title}`, `--details=${details}`, `--timeout=${askTimeout}`], { watch: true });
    asking.set(request.id, proc.child);
    const { code, err } = await proc;
    if (!asking.has(request.id)) return; // answered elsewhere (the TUI) meanwhile
    asking.delete(request.id);
    await reply(request, decision(code, err));
  };

  return {
    event: async ({ event }) => {
      const p = event?.properties ?? {};
      if (event.type === "permission.asked") onAsked(p);
      else if (event.type === "permission.replied") {
        const child = asking.get(p.requestID ?? p.permissionID);
        if (child) {
          asking.delete(p.requestID ?? p.permissionID);
          child.kill("SIGTERM");
        }
      } else if (event.type === "session.idle") finishTurn(p.sessionID);
      else if (event.type === "session.status" && p.status?.type === "idle") finishTurn(p.sessionID);
    },
    dispose: async () => {
      stopping = true;
      wake?.();
      for (const child of asking.values()) child.kill("SIGTERM");
      asking.clear();
      listenChild?.kill("SIGTERM");
      if (owner) listeners.delete(key);
    },
  };
}

export default { id: "elfwhere", server };
