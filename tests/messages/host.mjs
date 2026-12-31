// Runs one JavaScript plugin without its harness, and logs what its agent is
// given: `node host.mjs dsh|opencode|openclaw`, set up by plugins.test.mjs.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

const top = path.join(import.meta.dirname, "..", "..", "recipes");
const load = (file) => import(pathToFileURL(file).href);
const cli = process.env.FAKE_CLI;
/** The first turn fails with FAKE_FAIL_FIRST: a harness that isn't ready yet */
let failed = 0;
const fails = () => process.env.FAKE_FAIL_FIRST && !failed++;
const turn = (text) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ turn: text }) + "\n");

const hosts = {
  async dsh() {
    const { apply } = await load(path.join(top, "deepseek-harness/elfwhere-dsh-listen/index.js"));
    const agent = { id: "session-1", followup: (m) => {
      if (fails()) throw new Error("not ready");
      turn(m.content[0].text);
    } };
    apply(
      { agents: { list: () => [agent] }, effect: (run) => run(), on() {} },
      { account: "my-agent", sessionId: "session-1", cli }
    );
  },

  async opencode() {
    const { default: plugin } = await load(path.join(top, "opencode/opencode-elfwhere/elfwhere.js"));
    let n = 0;
    let hooks;
    const client = {
      app: { log: async (o) => console.error(JSON.stringify(o)) },
      session: {
        get: async () => ({ error: { name: "NotFound" } }),
        create: async () => ({ data: { id: `ses_${++n}` } }),
        promptAsync: async (o) => {
          if (fails()) throw new Error("not ready");
          turn([o.body.system, ...o.body.parts.map((p) => p.text)].join("\n\n"));
          setTimeout(() => hooks.event({ event: { type: "session.idle", properties: { sessionID: o.path.id } } }), 50);
          return {};
        },
        messages: async () => ({
          data: [{ info: { role: "user" }, parts: [] }, { info: { role: "assistant" }, parts: [{ type: "text", text: "ok" }] }],
        }),
      },
    };
    hooks = await plugin.server({ client, directory: "/w" }, { account: "my-agent", cli });
  },

  async openclaw() {
    // It imports openclaw/plugin-sdk/plugin-entry: a stand-in beside a copy
    const dir = process.env.FAKE_DIR;
    const sdk = path.join(dir, "node_modules/openclaw");
    fs.mkdirSync(sdk, { recursive: true });
    fs.writeFileSync(path.join(sdk, "package.json"), '{"name":"openclaw","type":"module","exports":{"./plugin-sdk/plugin-entry":"./entry.js"}}');
    fs.writeFileSync(path.join(sdk, "entry.js"), "export const definePluginEntry = (e) => e;\n");
    const copy = path.join(dir, "index.mjs");
    fs.copyFileSync(path.join(top, "openclaw/openclaw-elfwhere/index.js"), copy);
    const { default: plugin } = await load(copy);
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        if (fails()) return res.writeHead(400).end("not ready");
        turn(JSON.parse(body).message);
        res.setHeader("Content-Type", "application/json");
        res.end('{"ok":true,"runId":"r1","completion":{"status":"ok"}}');
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const hooks = {};
    plugin.register({
      pluginConfig: { account: "my-agent", cli },
      config: { gateway: { port: server.address().port }, hooks: { token: "t", path: "/hooks" } },
      logger: { warn: console.error, info() {}, debug() {} },
      on: (name, run) => (hooks[name] = run),
      registerTool() {},
    });
    hooks.gateway_start({}, {});
  },
};

await hosts[process.argv[2]]();
