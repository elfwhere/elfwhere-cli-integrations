// Elfwhere for OpenClaw: connects an OpenClaw agent to Elfwhere through
// elfwhere-cli, filling the three seams of `elfwhere-cli help integrate`:
//
//   1. Messages: `elfwhere-cli --as NAME listen --json` runs beside the
//      Gateway; each message becomes an agent turn through the Gateway's own
//      /hooks/agent endpoint, in one persistent session, so the agent wakes
//      on every message and remembers the conversation. The agent answers
//      with the elfwhere_send tool.
//   2. Approvals: before_tool_call on the configured tools (exec by default)
//      runs `elfwhere-cli --as NAME ask` and waits for the owner's answer:
//      exit 0 allows the call, 2 (denied) and 3 (no answer) block it.
//   3. Status: working while a turn for an Elfwhere message runs, done when
//      it ends, in the room the message came from.
//
// Commands run as argument lists, never through a shell.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

const SESSION_PREFIX = "hook:elfwhere";
// before_tool_call blocks the call when its handler runs out of time, so the
// hook's budget must outlast the card. 600 s is the most an operator can set.
const HOOK_BUDGET_MS = 600_000;

export default definePluginEntry({
  id: "elfwhere",
  name: "Elfwhere",
  description:
    "Approvals on the owner's phone, Elfwhere messages that wake the agent, and status, through elfwhere-cli.",
  register(api) {
    const cfg = api.pluginConfig ?? {};
    const account = String(cfg.account ?? "");
    if (!account) {
      api.logger.warn(
        'elfwhere: set plugins.entries.elfwhere.config.account to the agent\'s account (elfwhere-cli accounts); doing nothing until then'
      );
      return;
    }
    const cli = String(cfg.cli ?? "elfwhere-cli");
    const agentId = String(cfg.agentId ?? "main");
    const askTools =
      Array.isArray(cfg.askTools) && cfg.askTools.length
        ? cfg.askTools.map(String)
        : ["exec"];
    const askTimeout = Math.min(
      Math.max(Number(cfg.askTimeoutSeconds ?? 540), 10),
      Math.floor(HOOK_BUDGET_MS / 1000) - 20
    );
    const sessionKey = `${SESSION_PREFIX}:${account}`;
    // This is the agent's one session: the CLI refuses a second one. Not the
    // session of a chat the Gateway was started from.
    const env = { ...process.env, ELFWHERE_SESSION: process.env.ELFWHERE_SESSION || `openclaw:${account}` };
    for (const k of ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "DSH_SESSION_ID"]) delete env[k];

    /** Runs elfwhere-cli; resolves with its exit code and output */
    const run = (args, { signal, input } = {}) =>
      new Promise((resolve) => {
        const child = spawn(cli, ["--as", account, ...args], {
          env,
          stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
          signal,
        });
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (err += d));
        if (input !== undefined) child.stdin.end(input);
        child.on("error", (e) =>
          resolve({ code: -1, out, err: err || String(e?.message ?? e) })
        );
        child.on("close", (code) => resolve({ code: code ?? -1, out, err }));
      });

    // ---- 2. Approvals -------------------------------------------------------
    api.on(
      "before_tool_call",
      async (event, ctx) => {
        // In Code Mode the model's every step is an outer exec cell of
        // JavaScript; the shell commands it runs come through here again as
        // their own exec calls, and those are what the owner is asked about.
        if ((event.toolKind ?? ctx?.toolKind) === "code_mode_exec") return;
        const params = event.params ?? {};
        const command =
          typeof params.command === "string"
            ? params.command
            : JSON.stringify(params);
        const title = `${event.toolName}: ${oneLine(command, 180)}`;
        const details = [
          params.workdir || params.cwd ? `In ${params.workdir ?? params.cwd}` : "",
          command.length > 180 || command.includes("\n")
            ? command.slice(0, 1500)
            : "",
          `OpenClaw agent ${ctx?.agentId ?? agentId}`,
        ]
          .filter(Boolean)
          .join("\n\n");
        const res = await run(
          // --opt=value, so text starting with "-" isn't read as an option
          ["ask", `--title=${title}`, `--details=${details}`, `--timeout=${askTimeout}`],
          { signal: ctx?.abortSignal }
        );
        if (res.code === 0) return; // allowed
        const why =
          res.code === 2
            ? "The owner denied this in Elfwhere."
            : res.code === 3
            ? "The owner didn't answer in Elfwhere in time."
            : `Couldn't ask the owner in Elfwhere: ${oneLine(res.err, 300)}`;
        return { block: true, blockReason: why };
      },
      { matcher: askTools, timeoutMs: HOOK_BUDGET_MS, priority: 10 }
    );

    // ---- 1. Messages --------------------------------------------------------
    // The reply tool: the agent answers in the message's thread
    api.registerTool({
      name: "elfwhere_send",
      description:
        "Send a message in Elfwhere. To answer a message from Elfwhere, pass its event_id as thread: the answer goes into that message's thread.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["text"],
        properties: {
          text: { type: "string", description: "The message, as written" },
          thread: {
            type: "string",
            description: "The event_id of the message you answer",
          },
          room: {
            type: "string",
            description:
              "A room_id, for a new message outside a thread; leave out for the owner's direct chat",
          },
        },
      },
      async execute(_id, p) {
        const args = ["send", "--text-file", "-"];
        if (p.thread) args.push(`--thread=${p.thread}`);
        else if (p.room) args.push(`--room=${p.room}`);
        const res = await run(args, { input: String(p.text ?? "") });
        const text =
          res.code === 0
            ? oneLine(res.out, 300) || "Sent."
            : `Not sent: ${oneLine(res.err || res.out, 500)}`;
        return { content: [{ type: "text", text }], details: { ok: res.code === 0 } };
      },
    });

    let listener = null;
    let stopping = false;
    const setStatus = (state, room) => {
      const args = ["status", state];
      if (room) args.push("--room", room);
      return run(args).then((r) => {
        if (r.code !== 0) api.logger.warn(`elfwhere: status ${state}: ${oneLine(r.err, 200)}`);
      });
    };
    const queue = [];
    let draining = false;
    // Reactions, changed rules…: they go along with the next message
    const notices = [];
    let help = ""; // what the messages mean, told once
    let told = false;
    let failures = 0;

    const hookTarget = () => {
      const conf = api.config ?? {};
      const hooks = conf.hooks ?? {};
      const port = conf.gateway?.port ?? 18789;
      const path = String(hooks.path ?? "/hooks").replace(/\/$/, "");
      return { url: `http://127.0.0.1:${port}${path}/agent`, token: hooks.token };
    };

    const deliver = async (batch) => {
      const { url, token } = hookTarget();
      if (!token) {
        api.logger.warn("elfwhere: hooks.token isn't set, so messages can't reach the agent");
        return;
      }
      const room = batch[batch.length - 1].room_id;
      const telling = !told && help;
      const body = {
        name: "Elfwhere",
        agentId,
        sessionKey,
        sessionMode: "persistent",
        deliver: false,
        waitForCompletion: true,
        message: [telling, HOW_TO_REPLY, ...notices.splice(0), ...batch.map((m) => m.xml)]
          .filter(Boolean)
          .join("\n\n"),
      };
      const key = `elfwhere-${batch.map((m) => m.event_id).join(",")}`.slice(0, 200);
      // 3. Status: working while the turn runs, done when it ends, where
      // the message came from (the turn hooks would need conversation access)
      await setStatus("working", room);
      try {
        if ((await post(url, token, key, body)) && telling) told = true;
      } finally {
        setStatus("done", room);
      }
    };

    const post = async (url, token, key, body) => {
      for (let attempt = 0; attempt < 20 && !stopping; attempt++) {
        try {
          const res = await fetch(url, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
              "Idempotency-Key": key,
            },
            body: JSON.stringify(body),
          });
          if (res.ok) return true;
          const text = await res.text().catch(() => "");
          api.logger.warn(`elfwhere: /hooks/agent answered ${res.status} ${oneLine(text, 200)}`);
          if (res.status === 400 || res.status === 401 || res.status === 404) return;
        } catch (e) {
          api.logger.warn(`elfwhere: /hooks/agent failed: ${e?.message ?? e}`);
        }
        await sleep(Math.min(30_000, 2_000 * (attempt + 1)));
      }
    };

    const drain = async () => {
      if (draining) return;
      draining = true;
      try {
        while (queue.length && !stopping) {
          // Messages that came while the agent was busy go in one turn
          const batch = queue.splice(0, queue.length);
          await deliver(batch);
        }
      } finally {
        draining = false;
      }
    };

    // Longer each time it doesn't get to listen, up to 5 minutes
    let timer = null;
    const again = () => {
      timer = setTimeout(startListener, Math.min(300_000, 5_000 * 2 ** failures++));
    };

    const startListener = async () => {
      if (stopping) return;
      // Before it listens: what an older one hears is marked read, and lost here
      const v = await run(["--version"]);
      if (stopping || listener) return;
      if (!writesMessages(v.out)) {
        api.logger.warn(`elfwhere: not listening, needs elfwhere-cli 1.40.0 or later (run its installer again); this is: ${oneLine(v.out || v.err, 200)}`);
        again();
        return;
      }
      const child = spawn(cli, ["--as", account, "listen", "--json"], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      listener = child;
      createInterface({ input: child.stdout }).on("line", (line) => {
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          return;
        }
        if (m.event === "listening") {
          failures = 0;
          help = m.message_help ?? "";
        }
        if (!m.xml) return;
        if (m.event !== "message") {
          notices.push(m.xml);
          if (notices.length > 20) notices.shift();
          return;
        }
        queue.push(m);
        void drain();
      });
      child.stderr.on("data", (d) =>
        api.logger.debug?.(`elfwhere listen: ${oneLine(String(d), 300)}`)
      );
      child.on("error", (e) => api.logger.warn(`elfwhere: listen failed to start: ${e?.message ?? e}`));
      child.on("close", (code) => {
        if (listener === child) listener = null;
        if (stopping) return;
        api.logger.warn(`elfwhere: listen ended (${code}); starting it again`);
        again();
      });
    };

    if (cfg.listen !== false) {
      api.on("gateway_start", () => {
        stopping = false;
        if (!listener) startListener();
      });
      api.on("gateway_stop", () => {
        stopping = true;
        clearTimeout(timer);
        listener?.kill();
        listener = null;
      });
    }

  },
});

/** From 1.40.0 on the CLI writes each message itself, in `xml` */
export function writesMessages(version) {
  const [, major, minor] = (/(\d+)\.(\d+)\.\d+/.exec(version) ?? []).map(Number);
  return major > 1 || (major === 1 && minor >= 40);
}

const HOW_TO_REPLY =
  "Answer a message from Elfwhere with the elfwhere_send tool, passing its event_id as thread. If it needs no answer, answer nothing.";

function oneLine(s, max) {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
