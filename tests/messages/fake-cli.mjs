#!/usr/bin/env node
// A stand-in for elfwhere-cli: says its version, plays the samples to `listen`,
// and logs every call with the session it was told.
import fs from "node:fs";
const args = process.argv.slice(2); // --as NAME cmd …
const { ELFWHERE_SESSION, DSH_SESSION_ID, CLAUDE_CODE_SESSION_ID, CODEX_THREAD_ID } = process.env;
// Like the real one: an outer chat's comes first
const session = CLAUDE_CODE_SESSION_ID || CODEX_THREAD_ID || DSH_SESSION_ID || ELFWHERE_SESSION || "";
const text = args.includes("--text-file") ? fs.readFileSync(0, "utf8") : undefined;
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, session, text }) + "\n");
if (args.includes("--version")) console.log(`elfwhere-cli ${process.env.FAKE_VERSION} (build abc123) · elfwhere.com`);
else if (args[2] === "send") console.log('{"event_id":"$sent"}');
else if (args[2] === "listen") {
  process.stdout.write(fs.readFileSync(process.env.FAKE_SAMPLES, "utf8"));
  setInterval(() => {}, 1000);
}
