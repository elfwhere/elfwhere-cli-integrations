#!/usr/bin/env node
// A stand-in ACP harness: logs what its agent is given and answers "ok".
import fs from "node:fs";
import { createInterface } from "node:readline";
const out = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
let n = 0;
let failed = 0;
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "session/new") return out({ id: m.id, result: { sessionId: `s${++n}` } });
  if (m.method === "session/prompt") {
    if (process.env.FAKE_FAIL_FIRST && !failed++) return out({ id: m.id, error: { code: -32000, message: "not ready" } });
    fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ turn: m.params.prompt[0].text }) + "\n");
    out({ method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
    return out({ id: m.id, result: { stopReason: "end_turn" } });
  }
  out({ id: m.id, result: {} });
});
