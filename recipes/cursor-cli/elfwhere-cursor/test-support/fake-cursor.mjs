#!/usr/bin/env node
// A stand-in for `agent acp` (Cursor CLI), shaped like 2026.12.04: the call's
// input comes in a tool_call_update, the permission request carries only its
// title and an allowlist note, and a rejected call doesn't end the turn.
import { createInterface } from "node:readline";
import fs from "node:fs";
const log = (o) => process.env.FAKE_LOG && fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cursor: o }) + "\n");
log({ argv: process.argv.slice(2), pid: process.pid });
// Like Cursor: closed input doesn't end it (only a signal does)
setInterval(() => {}, 1000);
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const sessions = new Set((process.env.FAKE_SESSIONS ?? "").split(",").filter(Boolean));
let n = 0;
const waiting = new Map();
const update = (sessionId, u) => out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
const say = (sid, text) => update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const ask = (params) => new Promise((res) => { const id = n++; waiting.set(id, res); out({ jsonrpc: "2.0", id, method: "session/request_permission", params }); });
createInterface({ input: process.stdin }).on("line", async (line) => {
  const m = JSON.parse(line);
  if (m.method === undefined) { waiting.get(m.id)?.(m.result); return; }
  log({ method: m.method, params: m.params });
  const reply = (result) => out({ jsonrpc: "2.0", id: m.id, result });
  if (m.method === "initialize") reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  else if (m.method === "session/new") { const id = `s${++n}`; sessions.add(id); reply({ sessionId: id }); }
  else if (m.method === "session/load") {
    if (!sessions.has(m.params.sessionId)) out({ jsonrpc: "2.0", id: m.id, error: { code: -32002, message: "no such session" } });
    else { say(m.params.sessionId, "OLD HISTORY"); reply(null); }
  } else if (m.method === "session/prompt") {
    const sid = m.params.sessionId;
    const text = m.params.prompt[0].text;
    update(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
    if (/2\+3/.test(text)) { say(sid, "5"); return reply({ stopReason: "end_turn" }); }
    say(sid, "I'll run it.");
    const id = "call-1\nfc_1";
    update(sid, { sessionUpdate: "tool_call", toolCallId: id, title: "Terminal", kind: "execute", status: "pending", rawInput: {} });
    update(sid, { sessionUpdate: "tool_call_update", toolCallId: id, title: "`touch f`", rawInput: { command: "touch f" } });
    update(sid, { sessionUpdate: "tool_call_update", toolCallId: id, status: "in_progress" });
    const r = await ask({
      sessionId: sid,
      toolCall: { toolCallId: id, title: "`touch f`", kind: "execute", status: "pending", content: [{ type: "content", content: { type: "text", text: "Not in allowlist: touch" } }] },
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    });
    const ok = r?.outcome?.optionId === "allow-once";
    update(sid, { sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" });
    if (ok) say(sid, "Ran it.");
    else if (!/silent/.test(text)) say(sid, "The command was rejected, so f wasn't created.");
    reply({ stopReason: "end_turn" });
  } else out({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "nope" } });
});
