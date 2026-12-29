// Uses an installed elfwhere-cli the way an agent does, against a pretend
// server on this computer: no account, no network. Made for Windows,
// on a test machine; runs anywhere.
//
//   node smoke.mjs PATH_TO_THE_COMMAND [first|again]
//
// "again" is for after an update made while the background process ran: it
// must still answer, and what was sent before must not be sent twice.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const [command, round = "first"] = process.argv.slice(2);
if (!command) throw new Error("Usage: smoke.mjs PATH_TO_THE_COMMAND");
const windows = process.platform === "win32";
const PORT = Number(process.env.SMOKE_PORT) || 18009;
const ME = "@smoke:stub.test";
const OWNER = "@owner:stub.test";
const ROOM = "!smoke:stub.test";
const dev = path.basename(command).startsWith("elfwhere-cli-dev");
const home =
  process.env.ELFWHERE_CLI_HOME ??
  path.join(os.homedir(), dev ? ".elfwhere-cli-dev" : ".elfwhere-cli");

// ---- The pretend server ----
const sent = [];
let batch = 0;
const waiting = new Set();
const event = (type, content, more = {}) => ({
  type,
  content,
  sender: OWNER,
  event_id: `$${type}${more.state_key ?? ""}${++batch}`,
  origin_server_ts: Date.now(),
  ...more,
});
const member = (id, displayname) =>
  event(
    "m.room.member",
    { membership: "join", displayname },
    { state_key: id, sender: id }
  );
const state = [
  event(
    "m.room.create",
    { room_version: "10", creator: OWNER },
    { state_key: "" }
  ),
  member(OWNER, "Owner"),
  member(ME, "Smoke"),
  event("m.room.power_levels", { users: { [OWNER]: 100 } }, { state_key: "" }),
  event("m.room.name", { name: "Smoke test" }, { state_key: "" }),
  event("m.room.join_rules", { join_rule: "invite" }, { state_key: "" }),
];
const syncWith = (timeline, first) => ({
  next_batch: `s${++batch}`,
  device_one_time_keys_count: { signed_curve25519: 50 },
  device_unused_fallback_key_types: ["signed_curve25519"],
  rooms: {
    join:
      first || timeline.length
        ? {
            [ROOM]: {
              state: { events: first ? state : [] },
              timeline: { events: timeline, limited: false, prev_batch: "p" },
              ephemeral: { events: [] },
              account_data: { events: [] },
              unread_notifications: {},
            },
          }
        : {},
  },
});
function say(body) {
  const said = event("m.room.message", { msgtype: "m.text", body });
  for (const answer of waiting) answer(syncWith([said]));
  waiting.clear();
}
const server = http.createServer((req, res) => {
  let body = "";
  req.setEncoding("utf8").on("data", (d) => (body += d));
  req.on("end", () => {
    const url = new URL(req.url, "http://x");
    const at = decodeURIComponent(url.pathname).replace(
      /^\/_matrix\/(client|media)\/[^/]+\//,
      ""
    );
    const reply = (value, status = 200) => {
      if (res.writableEnded) return;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (url.pathname.endsWith("/versions"))
      return reply({
        versions: ["v1.1", "v1.6", "v1.11"],
        unstable_features: {},
      });
    if (at === "account/whoami")
      return reply({ user_id: ME, device_id: "SMOKE" });
    if (at === "sync") {
      if (!url.searchParams.get("since")) return reply(syncWith([], true));
      const wait = Math.min(
        Number(url.searchParams.get("timeout")) || 0,
        20_000
      );
      if (wait < 1_000) return reply(syncWith([]));
      waiting.add(reply);
      const timer = setTimeout(() => {
        waiting.delete(reply);
        reply(syncWith([]));
      }, wait);
      res.on("close", () => {
        clearTimeout(timer);
        waiting.delete(reply);
      });
      return;
    }
    if (at === "joined_rooms") return reply({ joined_rooms: [ROOM] });
    if (at.includes("/send/m.room.message/")) {
      sent.push(JSON.parse(body).body);
      return reply({ event_id: `$sent${sent.length}` });
    }
    if (at === "keys/upload")
      return reply({ one_time_key_counts: { signed_curve25519: 50 } });
    if (at === "keys/query") return reply({ device_keys: {}, failures: {} });
    if (at.endsWith("/filter")) return reply({ filter_id: "1" });
    if (at.startsWith("pushrules")) return reply({ global: {} });
    if (at === "capabilities") return reply({ capabilities: {} });
    if (at.endsWith(`rooms/${ROOM}/state`)) return reply(state);
    if (at.endsWith("/messages")) return reply({ chunk: [], start: "p" });
    if (req.method === "PUT") return reply({ event_id: `$put${++batch}` });
    return reply({ errcode: "M_NOT_FOUND", error: "Not here" }, 404);
  });
});
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));

// ---- The agent's side ----
const account = path.join(home, "accounts", "smoke");
if (round === "first") {
  fs.mkdirSync(account, { recursive: true });
  fs.writeFileSync(
    path.join(account, "config.json"),
    JSON.stringify({
      homeserver: `http://127.0.0.1:${PORT}`,
      userId: ME,
      deviceId: "SMOKE",
      accessToken: "not-a-real-token",
      owner: OWNER,
    })
  );
}

// Everything started from here, to say what still runs when one doesn't end
async function processes() {
  if (!windows) return "";
  const child = spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'node|cmd|powershell|bash' } | ForEach-Object { \"$($_.ProcessId) (from $($_.ParentProcessId)) $($_.CommandLine)\" }",
    ],
    { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }
  );
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
  await new Promise((r) => child.on("close", r));
  return out.replace(/^(.{300}).*$/gm, "$1…");
}
const endTree = (child) =>
  windows
    ? spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
        stdio: "ignore",
      })
    : child.kill();

// As an agent's shell runs it: Node starts a .cmd only through a shell
function start(args, stdin = "ignore") {
  const all = ["--as", "smoke", ...args];
  const child = windows
    ? spawn(
        process.env.SMOKE_SHELL ?? "powershell.exe",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          `& '${command}' ${all
            .map((a) => `'${a.replace(/'/g, "''")}'`)
            .join(" ")}; exit $LASTEXITCODE`,
        ],
        { windowsHide: true, stdio: [stdin, "pipe", "pipe"] }
      )
    : spawn(command, all, { stdio: [stdin, "pipe", "pipe"] });
  let out = "";
  for (const s of [child.stdout, child.stderr])
    s.setEncoding("utf8").on("data", (d) => (out += d));
  const exited = new Promise((r) => child.on("exit", r));
  const closed = new Promise((r) => child.on("close", r));
  return {
    child,
    text: () => out,
    /** Ended, and nothing it left behind keeps its output open: a shell
     *  tool reading that would wait for ever */
    async done(ms = 45_000) {
      const late = (wait) =>
        new Promise((r) => setTimeout(() => r("late"), wait).unref());
      if ((await Promise.race([exited, late(ms)])) === "late") {
        const running = await processes();
        endTree(child);
        throw new Error(
          `didn't end in ${ms} ms. Said: ${out.slice(-600)}\n${running}`
        );
      }
      if ((await Promise.race([closed, late(5_000)])) === "late")
        throw new Error(
          `ended, but something it started holds its output open. Said: ${out.slice(
            -300
          )}\n${await processes()}`
        );
      return { code: child.exitCode, out };
    },
  };
}
const until = async (what, holds, ms = 60_000) => {
  for (const end = Date.now() + ms; ; ) {
    if (holds()) return;
    if (Date.now() > end) throw new Error(`Never happened: ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};
const pidFile = path.join(account, "daemon.pid");
const pid = () => {
  try {
    return Number(fs.readFileSync(pidFile, "utf8"));
  } catch {
    return 0;
  }
};
const lives = (p) => {
  try {
    process.kill(p, 0);
    return true;
  } catch {
    return false;
  }
};

let failed = 0;
async function check(name, run) {
  const from = Date.now();
  try {
    await run();
    console.log(`ok    ${name} (${Date.now() - from} ms)`);
  } catch (err) {
    failed++;
    console.log(
      `FAIL  ${name}\n      ${err instanceof Error ? err.message : err}`
    );
  }
}
const sends = async (text, args = [text]) => {
  const { code, out } = await start(["send", "--room", ROOM, ...args]).done();
  if (code !== 0) throw new Error(`exit ${code}: ${out.slice(-600)}`);
  if (!sent.includes(text))
    throw new Error(`the server got ${JSON.stringify(sent.at(-1))}`);
};

if (round === "again")
  await check("the process from before the update still answers", async () => {
    const before = pid();
    if (!before || !lives(before)) throw new Error("it isn't running");
    await sends("after the update");
  });

await check("a message goes out, starting the background process", () =>
  sends("hello from the smoke test")
);
await check(
  "the next command reaches the same background process",
  async () => {
    const before = pid();
    await sends("second");
    if (pid() !== before) throw new Error("another one was started");
  }
);
await check("a shell whose input stays open ends too", async () => {
  const { code } = await start(["rooms"], "pipe").done();
  if (code !== 0) throw new Error(`exit ${code}`);
});
await check("Chinese and an emoji arrive as written", () =>
  sends("你好，世界 👋")
);
await check("& | % ! ^ and an apostrophe arrive as written", () =>
  sends("it's 100% a & b | c ^ d !e")
);
await check("quotes and lines arrive from a file", async () => {
  const text = 'she said "hi"\nand & left\n第二行';
  const file = path.join(os.tmpdir(), `smoke ${process.pid}.txt`);
  fs.writeFileSync(file, text);
  await sends(text, ["--text-file", file]);
});
await check("listen hears a message", async () => {
  const listener = start(["listen"]);
  try {
    await until("listening", () => listener.text().includes('"listening"'));
    say("are you there? 在吗");
    await until("the message", () => listener.text().includes("在吗"), 30_000);
  } catch (err) {
    throw new Error(`${err.message}\n${listener.text().slice(-600)}`);
  } finally {
    // The whole tree: the shell alone would leave the command running
    endTree(listener.child);
    await new Promise((r) => setTimeout(r, 1_000));
  }
});
if (windows)
  await check(
    "the pipe hangs up on whoever doesn't know the secret",
    async () => {
      const net = await import("node:net");
      const { pipe } = JSON.parse(
        fs.readFileSync(path.join(account, "daemon.ipc"), "utf8")
      );
      const count = sent.length;
      const socket = net.connect(pipe);
      socket.on("error", () => undefined);
      let heard = "";
      socket.on("data", (d) => (heard += d));
      socket.write(`{"op":"send","room":"${ROOM}","text":"stranger"}\n`);
      await new Promise((r) => socket.once("close", r));
      if (heard || sent.length !== count)
        throw new Error(`it answered: ${heard}`);
    }
  );

if (process.env.SMOKE_LEAVE_RUNNING) {
  console.log(`left running: process ${pid()}`);
} else
  await check("stop ends it by itself, not by force", async () => {
    const before = pid();
    const { out } = await start(["stop"]).done();
    await until("it ended", () => !lives(before), 14_000);
    const log = fs.readFileSync(path.join(account, "daemon.log"), "utf8");
    if (!/stopping: /.test(log))
      throw new Error(`no goodbye in its log. ${out}`);
  });

if (failed) {
  console.log(await processes());
  try {
    const log = fs.readFileSync(path.join(account, "daemon.log"), "utf8");
    console.log(`---- its log, last lines ----\n${log.slice(-3000)}`);
  } catch {
    console.log("it never wrote a log");
  }
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
