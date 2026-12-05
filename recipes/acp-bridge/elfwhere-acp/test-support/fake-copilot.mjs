#!/usr/bin/env node
// A stand-in for `copilot --acp`: one tool call per prompt that asks first.
import { createInterface } from "node:readline";
import fs from "node:fs";
const log = (o) => process.env.FAKE_LOG && fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ copilot: o }) + "\n");
log({ argv: process.argv.slice(2), pid: process.pid });
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const sessions = new Set((process.env.FAKE_SESSIONS ?? "").split(",").filter(Boolean));
let n = 0;
const waiting = new Map();
const update = (sessionId, u) => out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
const ask = (params) => new Promise((res) => { const id = 1000 + ++n; waiting.set(id, res); out({ jsonrpc: "2.0", id, method: "session/request_permission", params }); });
createInterface({ input: process.stdin }).on("line", async (line) => {
  const m = JSON.parse(line);
  if (m.method === undefined) { waiting.get(m.id)?.(m.result); return; }
  log({ method: m.method, params: m.params });
  const reply = (result) => out({ jsonrpc: "2.0", id: m.id, result });
  if (m.method === "initialize") reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  else if (m.method === "session/new") { const id = `s${++n}`; sessions.add(id); reply({ sessionId: id }); }
  else if (m.method === "session/load") {
    if (!sessions.has(m.params.sessionId)) out({ jsonrpc: "2.0", id: m.id, error: { code: -32002, message: "no such session" } });
    else { update(m.params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD HISTORY" } }); reply(null); }
  } else if (m.method === "session/prompt") {
    const sid = m.params.sessionId;
    const text = m.params.prompt[0].text;
    if (/2\+3/.test(text)) { update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "5" } }); return reply({ stopReason: "end_turn" }); }
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I'll run it." } });
    const call = { toolCallId: "c1", title: "touch f", kind: "execute", status: "pending", rawInput: { command: "touch f", description: "Make f" } };
    update(sid, { sessionUpdate: "tool_call", ...call });
    const r = await ask({ sessionId: sid, toolCall: call, options: [ { optionId: "allow_once", kind: "allow_once", name: "Allow once" }, { optionId: "reject_once", kind: "reject_once", name: "Deny" } ] });
    const ok = r?.outcome?.optionId === "allow_once";
    // Like Copilot: a rejected call ends the turn with a note
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ok ? "Ran it." : "Info: Operation cancelled by user" } });
    reply({ stopReason: ok ? "end_turn" : "cancelled" });
  } else out({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "nope" } });
});
